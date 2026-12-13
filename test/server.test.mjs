import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { after, before, test } from 'node:test';

let child;
let baseUrl;

before(async () => {
  child = spawn(process.execPath, ['server.mjs'], {
    cwd: process.cwd(),
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let output = '';
  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Server did not start. Output: ${output}`)), 5000);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      const match = output.match(/Listening on (http:\/\/127\.0\.0\.1:\d+)/);
      if (match) {
        clearTimeout(timeout);
        baseUrl = match[1];
        resolve();
      }
    });
    child.stderr.on('data', (chunk) => { output += chunk; });
    child.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', (code) => {
      if (!baseUrl) {
        clearTimeout(timeout);
        reject(new Error(`Server exited with ${code}. Output: ${output}`));
      }
    });
  });
});

after(() => {
  child?.kill();
});

test('root reports a local demo service health check', async () => {
  const response = await fetch(`${baseUrl}/`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.deepEqual(await response.json(), {
    service: 'omss-adapter-demo',
    mode: 'fixtures-only',
    status: 'ok',
  });
});

test('movie endpoint returns an OMSS-shaped fixture source', async () => {
  const response = await fetch(`${baseUrl}/v1/movies/80237957?platform=web`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.match(body.id, /^[0-9a-f-]{36}$/i);
  assert.ok(Date.parse(body.expiresAt) > Date.now());
  assert.equal(body.sources.length, 1);
  assert.equal(body.sources[0].type, 'hls');
  assert.equal(body.sources[0].quality, 'FHD');
  assert.equal(body.sources[0].streamable, true);
  assert.match(body.sources[0].url, /\/v1\/proxy\/netmirror\/83072510\/master\.m3u8$/);
});

test('TV episode endpoint accepts positive season and episode numbers', async () => {
  const response = await fetch(`${baseUrl}/v1/tv/1399/seasons/1/episodes/2?platform=native`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.sources[0].type, 'hls');
});

test('refresh endpoint confirms fixture cache invalidation', async () => {
  const response = await fetch(`${baseUrl}/v1/refresh/80237957`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { id: '80237957', refreshed: true, mode: 'fixtures-only' });
});

test('mock HLS manifest references only local fixture resources', async () => {
  const response = await fetch(`${baseUrl}/v1/proxy/netmirror/83072510/master.m3u8`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.match(response.headers.get('content-type'), /application\/vnd\.apple\.mpegurl/);
  assert.match(body, /URI="\/v1\/proxy\/netmirror\/83072510\/keys\/key\.bin"/);
  assert.match(body, /\/v1\/proxy\/netmirror\/83072510\/segments\/seg1\.ts/);
  assert.doesNotMatch(body, /https?:\/\//);
});

test('segment and key fixture routes return binary responses', async () => {
  for (const resource of ['segments/seg1.ts', 'keys/key.bin']) {
    const response = await fetch(`${baseUrl}/v1/proxy/netmirror/83072510/${resource}`);
    assert.equal(response.status, 200);
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
});

test('unknown upstream-style resource paths are rejected', async () => {
  const response = await fetch(`${baseUrl}/v1/proxy/netmirror/83072510/https://example.com/file.ts`);
  assert.equal(response.status, 404);
});
