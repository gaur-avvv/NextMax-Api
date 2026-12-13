const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36';
const GATEWAY_TTL_MS = 5 * 60 * 1000;
const DEFAULT_GATEWAY = 'net89.cc';

const gatewayCache = new Map();

export function encodeTarget(target) {
  return Buffer.from(target, 'utf8').toString('base64url');
}

export function decodeTarget(encoded) {
  if (!encoded) throw new Error('MISSING_URL');
  const target = Buffer.from(encoded, 'base64url').toString('utf8');
  const url = new URL(target);
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('UNSUPPORTED_PROTOCOL');
  return url.href;
}

function proxify(raw, base, proxyPrefix) {
  let absolute;
  try {
    absolute = new URL(raw, base);
  } catch {
    return raw;
  }
  if (!['http:', 'https:'].includes(absolute.protocol)) return raw;
  return `${proxyPrefix}&url=${encodeTarget(absolute.href)}`;
}

function rewriteLine(line, base, proxyPrefix) {
  if (line.startsWith('#')) {
    return line.replace(/URI="([^"]*)"/g, (_, uri) => `URI="${proxify(uri, base, proxyPrefix)}"`);
  }
  const trimmed = line.trim();
  return trimmed ? proxify(trimmed, base, proxyPrefix) : line;
}

/**
 * Rewrites every sub-resource URI in an HLS manifest to absolute proxy URLs.
 * URI attributes (`#EXT-X-KEY`, `#EXT-X-MAP`, ...) and bare URI lines are both handled.
 */
export function rewriteManifest(manifest, manifestUrl, proxyPrefix) {
  return manifest
    .split(/\r?\n/)
    .map((line) => rewriteLine(line, manifestUrl, proxyPrefix))
    .join('\n');
}

export function isManifest(target, contentType = '') {
  return /\.m3u8$/i.test(new URL(target).pathname) || contentType.includes('mpegurl');
}

export function sessionHeaders(session) {
  const headers = { 'user-agent': session?.userAgent || DEFAULT_UA };
  if (session?.cookies) headers.cookie = session.cookies;
  if (session?.origin) {
    headers.origin = session.origin;
    headers.referer = `${session.origin}/`;
  }
  return headers;
}

export function cookieValue(cookies = '', name) {
  const entry = cookies.split(';').map((part) => part.trim()).find((part) => part.startsWith(`${name}=`));
  return entry ? entry.slice(name.length + 1) : '';
}

export async function fetchUpstream(target, session, init = {}) {
  return fetch(target, {
    ...init,
    headers: { ...sessionHeaders(session), ...(init.headers || {}) },
    redirect: 'follow',
  });
}

/** Resolves the current player gateway. The gateway domain is injected client-side by the
 *  provider page, so a same-origin scrape only helps once the page is not Cloudflare-gated;
 *  NETMIRROR_GATEWAY is the authoritative override and net89.cc the last-resort default. */
export async function resolveGateway(origin, session) {
  const override = process.env.NETMIRROR_GATEWAY;
  if (override) return override;

  const cacheKey = origin;
  const cached = gatewayCache.get(cacheKey);
  if (cached && Date.now() - cached.at < GATEWAY_TTL_MS) return cached.value;

  const originHost = new URL(origin).host;
  let value = DEFAULT_GATEWAY;
  try {
    const html = await (await fetchUpstream(`${origin}/home`, session)).text();
    const found = [...html.matchAll(/https:\/\/(net\d+\.cc)/gi)].map((match) => match[1]).find((host) => host !== originHost);
    if (found) value = found;
  } catch {
    // keep default
  }
  gatewayCache.set(cacheKey, { value, at: Date.now() });
  return value;
}

export function clearGatewayCache() {
  gatewayCache.clear();
}
