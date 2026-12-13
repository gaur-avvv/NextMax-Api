import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { Readable } from 'node:stream';
import {
  cookieValue,
  decodeTarget,
  encodeTarget,
  fetchUpstream,
  isManifest,
  resolveGateway,
  rewriteManifest,
} from './upstream.mjs';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = Number(process.env.PORT || 3000);
const PROVIDER_ORIGIN = process.env.NETMIRROR_ORIGIN || 'https://net11.cc';
const SESSION_TTL_MS = 30 * 60 * 1000;
const sessions = new Map();

setInterval(() => {
  const now = Date.now();
  for (const [token, session] of sessions) {
    if (now - session.createdAt > SESSION_TTL_MS) sessions.delete(token);
  }
}, 10 * 60 * 1000).unref();
const fixtureSegment = Buffer.from('OMSS LOCAL FIXTURE SEGMENT — not playable media', 'utf8');
const fixtureKey = Buffer.from('0123456789abcdef', 'utf8');

function sendJson(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function sendText(response, status, type, value) {
  response.writeHead(status, { 'Content-Type': type });
  response.end(value);
}

function readJsonBody(request, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    let raw = '';
    request.setEncoding('utf8');
    request.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > limit) reject(new Error('BODY_TOO_LARGE'));
    });
    request.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    request.on('error', reject);
  });
}

const MIME_BY_EXT = new Map([
  ['.ts', 'video/mp2t'],
  ['.m4s', 'video/iso.segment'],
  ['.aac', 'audio/aac'],
  ['.vtt', 'text/vtt'],
]);

function segmentType(target, declared) {
  // ponytail: extension wins; native HLS (Safari/iOS) rejects octet-stream segments
  const ext = new URL(target).pathname.match(/\.[a-z0-9]+$/i)?.[0]?.toLowerCase();
  return MIME_BY_EXT.get(ext) || declared || 'application/octet-stream';
}

async function proxyUpstream(request, response, url) {
  const token = url.searchParams.get('session');
  const session = sessions.get(token);
  if (!session) {
    sendJson(response, 401, { error: 'UNKNOWN_SESSION' });
    return;
  }

  let target;
  try {
    target = decodeTarget(url.searchParams.get('url'));
  } catch (error) {
    sendJson(response, 400, { error: error.message });
    return;
  }

  const upstream = await fetchUpstream(target, session);
  if (!upstream.ok) {
    sendJson(response, upstream.status, { error: 'UPSTREAM_ERROR', status: upstream.status, url: target });
    upstream.body?.cancel();
    return;
  }

  const contentType = upstream.headers.get('content-type');
  if (isManifest(target, contentType || '')) {
    const body = await upstream.text();
    const proxyPrefix = `/v1/proxy?session=${encodeURIComponent(url.searchParams.get('session') || '')}`;
    sendText(response, 200, 'application/vnd.apple.mpegurl; charset=utf-8', rewriteManifest(body, upstream.url || target, proxyPrefix));
    return;
  }

  response.writeHead(200, { 'Content-Type': segmentType(target, contentType) });
  if (!upstream.body) {
    response.end();
    return;
  }
  Readable.fromWeb(upstream.body).pipe(response);
}

function makeSource(request, internalId, platform = 'web') {
  const origin = `http://${request.headers.host}`;
  return {
    id: randomUUID(),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    sources: [{
      id: randomUUID(),
      url: `${origin}/v1/proxy/netmirror/${internalId}/master.m3u8`,
      type: 'hls',
      streamable: true,
      quality: 'FHD',
      audioTracks: [],
      provider: { id: 'netmirror', name: 'NetMirror (fixture)' },
      ...(platform === 'native' ? { headers: {} } : {}),
    }],
    diagnostics: [{ code: 'FIXTURE_MODE', message: 'Response uses local demo fixtures only.' }],
  };
}

function isPositiveInteger(value) {
  return /^\d+$/.test(value) && Number(value) > 0;
}

const server = createServer(async (request, response) => {
  response.setHeader('Access-Control-Allow-Origin', '*');
  response.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  response.setHeader('Access-Control-Allow-Headers', 'Accept, Content-Type');

  if (request.method === 'OPTIONS') {
    response.writeHead(204);
    response.end();
    return;
  }

  const url = new URL(request.url || '/', `http://${request.headers.host || '127.0.0.1'}`);
  const parts = url.pathname.split('/').filter(Boolean);

  if (request.method === 'GET' && url.pathname === '/') {
    sendJson(response, 200, {
      service: 'omss-adapter-demo',
      mode: 'fixtures-only',
      status: 'ok',
    });
    return;
  }

  if (request.method === 'GET' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'movies') {
    if (!isPositiveInteger(parts[2])) {
      sendJson(response, 400, { error: 'INVALID_TMDB_ID' });
      return;
    }
    const platform = url.searchParams.get('platform') || 'web';
    if (!['web', 'native'].includes(platform)) {
      sendJson(response, 400, { error: 'INVALID_PLATFORM' });
      return;
    }
    const requestedAlias = url.searchParams.get('provider_id');
    const internalId = requestedAlias && isPositiveInteger(requestedAlias) ? requestedAlias : '83072510';
    sendJson(response, 200, makeSource(request, internalId, platform));
    return;
  }

  if (request.method === 'GET' && parts.length === 7 && parts[0] === 'v1' && parts[1] === 'tv' && parts[3] === 'seasons' && parts[5] === 'episodes') {
    const [, , tmdbId, , season, , episode] = parts;
    if (![tmdbId, season, episode].every(isPositiveInteger)) {
      sendJson(response, 400, { error: 'INVALID_TV_REQUEST' });
      return;
    }
    const platform = url.searchParams.get('platform') || 'web';
    if (!['web', 'native'].includes(platform)) {
      sendJson(response, 400, { error: 'INVALID_PLATFORM' });
      return;
    }
    sendJson(response, 200, makeSource(request, '83072510', platform));
    return;
  }

  if (request.method === 'POST' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'refresh') {
    if (!isPositiveInteger(parts[2])) {
      sendJson(response, 400, { error: 'INVALID_ID' });
      return;
    }
    sendJson(response, 200, { id: parts[2], refreshed: true, mode: 'fixtures-only' });
    return;
  }

  if (request.method === 'GET' && parts.length >= 5 && parts[0] === 'v1' && parts[1] === 'proxy' && parts[2] === 'netmirror') {
    const internalId = parts[3];
    const resource = parts.slice(4).join('/');
    if (!isPositiveInteger(internalId)) {
      sendJson(response, 400, { error: 'INVALID_PROVIDER_ID' });
      return;
    }

    if (resource === 'master.m3u8' || resource === 'playlist.m3u8') {
      const playlist = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-TARGETDURATION:10',
        '#EXT-X-MEDIA-SEQUENCE:0',
        `#EXT-X-KEY:METHOD=AES-128,URI="/v1/proxy/netmirror/${internalId}/keys/key.bin"`,
        '#EXTINF:10.0,',
        `/v1/proxy/netmirror/${internalId}/segments/seg1.ts`,
        '#EXTINF:10.0,',
        `/v1/proxy/netmirror/${internalId}/segments/seg2.ts`,
        '#EXT-X-ENDLIST',
        '',
      ].join('\n');
      sendText(response, 200, 'application/vnd.apple.mpegurl; charset=utf-8', playlist);
      return;
    }

    if (resource === 'segments/seg1.ts' || resource === 'segments/seg2.ts') {
      sendText(response, 200, 'video/mp2t', fixtureSegment);
      return;
    }

    if (resource === 'keys/key.bin') {
      sendText(response, 200, 'application/octet-stream', fixtureKey);
      return;
    }
  }

  if (request.method === 'POST' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'session') {
    let body;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      sendJson(response, 400, { error: error.message });
      return;
    }
    if (!body.cookies || typeof body.cookies !== 'string') {
      sendJson(response, 400, { error: 'MISSING_COOKIES' });
      return;
    }
    const token = randomUUID();
    sessions.set(token, {
      cookies: body.cookies,
      userAgent: typeof body.userAgent === 'string' ? body.userAgent : undefined,
      origin: PROVIDER_ORIGIN,
      createdAt: Date.now(),
    });
    sendJson(response, 201, { token, expiresAt: new Date(Date.now() + 30 * 60 * 1000).toISOString() });
    return;
  }

  if (request.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'gateway') {
    const session = sessions.get(url.searchParams.get('session')) || {};
    sendJson(response, 200, { origin: PROVIDER_ORIGIN, gateway: await resolveGateway(PROVIDER_ORIGIN, session) });
    return;
  }

  if (request.method === 'POST' && parts.length === 3 && parts[0] === 'v1' && parts[1] === 'play') {
    const internalId = parts[2];
    const session = sessions.get(url.searchParams.get('session'));
    if (!isPositiveInteger(internalId)) {
      sendJson(response, 400, { error: 'INVALID_PROVIDER_ID' });
      return;
    }
    if (!session) {
      sendJson(response, 400, { error: 'UNKNOWN_SESSION' });
      return;
    }
    const tHash = cookieValue(session.cookies, 't_hash');
    if (!tHash) {
      sendJson(response, 400, { error: 'MISSING_T_HASH' });
      return;
    }
    const form = new URLSearchParams({ id: internalId, t_hash: tHash, type: url.searchParams.get('type') || 't' });
    const upstream = await fetchUpstream(`${PROVIDER_ORIGIN}/play.php`, session, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
        'x-requested-with': 'XMLHttpRequest',
      },
      body: form,
    });
    if (!upstream.ok) {
      sendJson(response, upstream.status, { error: 'UPSTREAM_ERROR', status: upstream.status });
      return;
    }
    const payload = await upstream.json().catch(() => ({}));
    const token = String(payload.h || '').replace(/^in=/, '');
    if (!token) {
      sendJson(response, 502, { error: 'NO_SESSION_TOKEN', payload });
      return;
    }
    const gateway = await resolveGateway(PROVIDER_ORIGIN, session);
    sendJson(response, 200, {
      url: `https://${gateway}/play.php?id=${internalId}&in=${encodeURIComponent(token)}`,
      gateway,
    });
    return;
  }

  if (request.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'proxy') {
    try {
      await proxyUpstream(request, response, url);
    } catch (error) {
      sendJson(response, 502, { error: 'PROXY_FAILED', message: error.message });
    }
    return;
  }

  if (request.method === 'GET' && parts.length === 2 && parts[0] === 'v1' && parts[1] === 'targets') {
    const target = url.searchParams.get('url');
    try {
      sendJson(response, 200, { url: encodeTarget(decodeTarget(encodeTarget(target || ''))) });
    } catch {
      sendJson(response, 400, { error: 'INVALID_URL' });
    }
    return;
  }

  sendJson(response, 404, { error: 'NOT_FOUND' });
});

server.listen(PORT, HOST, () => {
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : PORT;
  console.log(`Listening on http://${HOST}:${port} (fixtures only)`);
});
