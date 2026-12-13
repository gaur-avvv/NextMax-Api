import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { after, before, test } from 'node:test';
import { clearGatewayCache, resolveGateway, rewriteManifest } from '../upstream.mjs';

const b64 = (value) => Buffer.from(value, 'utf8').toString('base64url');
const PREFIX = '/v1/proxy?session=s1';

let upstream;
let upstreamUrl;
let adapter;
let adapterUrl;
const seen = [];

function listen(handler) {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function spawnAdapter(env) {
  const child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  const url = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start. Output: ${output}`)), 5000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout);
        resolve(match[1]);
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', reject);
  });
  return { child, url };
}

before(async () => {
  upstream = await listen((request, response) => {
    seen.push({ url: request.url, cookie: request.headers.cookie, agent: request.headers['user-agent'] });
    if (request.url === '/hls/master.m3u8') {
      response.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      response.end([
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:10',
        `#EXT-X-KEY:METHOD=AES-128,URI="key.bin"`,
        '#EXTINF:10.0,',
        'seg1.ts',
        '#EXT-X-STREAM-INF:BANDWIDTH=800000',
        '/hls/variant.m3u8?x=1',
        '#EXT-X-ENDLIST',
        '',
      ].join('\n'));
      return;
    }
    if (request.url === '/hls/seg1.ts') {
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.end('SEGMENT');
      return;
    }
    response.writeHead(404);
    response.end();
  });
  upstreamUrl = `http://127.0.0.1:${upstream.address().port}`;
  ({ child: adapter, url: adapterUrl } = await spawnAdapter({ NETMIRROR_ORIGIN: upstreamUrl }));
});

after(() => {
  adapter?.kill();
  upstream?.close();
});

test('rewriteManifest absolutizes relative and absolute URIs, leaves tags alone', () => {
  const output = rewriteManifest(
    ['#EXTM3U', '#EXT-X-KEY:METHOD=AES-128,URI="../keys/k.bin"', '#EXTINF:4.0,', 'seg1.ts', 'https://cdn.example.com/abs.ts?a=1'].join('\n'),
    'https://net89.cc/hls/sub/master.m3u8',
    PREFIX,
  );
  const lines = output.split('\n');
  assert.equal(lines[0], '#EXTM3U');
  assert.match(lines[2], /^#EXTINF:4\.0,$/);
  assert.equal(lines[1], `#EXT-X-KEY:METHOD=AES-128,URI="${PREFIX}&url=${b64('https://net89.cc/hls/keys/k.bin')}"`);
  assert.equal(lines[3], `${PREFIX}&url=${b64('https://net89.cc/hls/sub/seg1.ts')}`);
  assert.equal(lines[4], `${PREFIX}&url=${b64('https://cdn.example.com/abs.ts?a=1')}`);
});

test('manifest through the proxy is rewritten to proxy URLs and forwards session headers', async () => {
  const session = await (await fetch(`${adapterUrl}/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: 'user_token=abc; t_hash=def', userAgent: 'UA-TEST' }),
  })).json();
  assert.match(session.token, /^[0-9a-f-]{36}$/);

  const target = `${upstreamUrl}/hls/master.m3u8`;
  const response = await fetch(`${adapterUrl}/v1/proxy?session=${session.token}&url=${b64(target)}`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/vnd\.apple\.mpegurl/);
  assert.match(body, /^#EXTM3U/);
  assert.doesNotMatch(body, /^seg1\.ts$/m);
  assert.ok(body.includes(`${b64(`${upstreamUrl}/hls/seg1.ts`)}`));
  assert.ok(body.includes(`${b64(`${upstreamUrl}/hls/variant.m3u8?x=1`)}`));
  assert.ok(body.includes(`${b64(`${upstreamUrl}/hls/key.bin`)}`));

  const forwarded = seen.find((entry) => entry.url === '/hls/master.m3u8');
  assert.equal(forwarded.cookie, 'user_token=abc; t_hash=def');
  assert.equal(forwarded.agent, 'UA-TEST');
});

test('binary segments stream through untouched', async () => {
  const session = await (await fetch(`${adapterUrl}/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: 'user_token=abc' }),
  })).json();
  const target = `${upstreamUrl}/hls/seg1.ts`;
  const response = await fetch(`${adapterUrl}/v1/proxy?session=${session.token}&url=${b64(target)}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'video/mp2t');
  assert.equal(await response.text(), 'SEGMENT');
});

test('invalid or missing target is rejected', async () => {
  const session = await (await fetch(`${adapterUrl}/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: 'user_token=abc' }),
  })).json();
  const auth = `session=${session.token}`;
  assert.equal((await fetch(`${adapterUrl}/v1/proxy?${auth}`)).status, 400);
  const bad = await fetch(`${adapterUrl}/v1/proxy?${auth}&url=${b64('ftp://x/y.ts')}`);
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'UNSUPPORTED_PROTOCOL');
});

test('proxy rejects unknown or missing sessions with 401', async () => {
  const target = `${upstreamUrl}/hls/seg1.ts`;
  for (const query of ['', 'session=nope&']) {
    const response = await fetch(`${adapterUrl}/v1/proxy?${query}url=${b64(target)}`);
    assert.equal(response.status, 401);
    assert.equal((await response.json()).error, 'UNKNOWN_SESSION');
  }
});

test('upstream failure status is surfaced', async () => {
  const session = await (await fetch(`${adapterUrl}/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: 'user_token=abc' }),
  })).json();
  const response = await fetch(`${adapterUrl}/v1/proxy?session=${session.token}&url=${b64(`${upstreamUrl}/nope.m3u8`)}`);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).error, 'UPSTREAM_ERROR');
});

test('gateway honours the env override and falls back to a known default', async () => {
  clearGatewayCache();
  process.env.NETMIRROR_GATEWAY = 'net42.cc';
  assert.equal(await resolveGateway(upstreamUrl), 'net42.cc');

  delete process.env.NETMIRROR_GATEWAY;
  clearGatewayCache();
  assert.equal(await resolveGateway(upstreamUrl), 'net89.cc');
});

test('missing t_hash fails the play handshake before any upstream call', async () => {
  const session = await (await fetch(`${adapterUrl}/v1/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ cookies: 'user_token=abc' }),
  })).json();
  const response = await fetch(`${adapterUrl}/v1/play/81943183?session=${session.token}`, { method: 'POST' });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error, 'MISSING_T_HASH');
});
