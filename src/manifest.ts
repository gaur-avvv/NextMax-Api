import type { ResourceKind } from './types.js';

const URI_TAGS = new Set([
  '#EXT-X-KEY', '#EXT-X-SESSION-KEY', '#EXT-X-MAP', '#EXT-X-MEDIA',
  '#EXT-X-I-FRAME-STREAM-INF', '#EXT-X-PART', '#EXT-X-PRELOAD-HINT',
]);

const kindOf = (uri: string, tag?: string, line?: string): ResourceKind =>
  tag === '#EXT-X-KEY' || tag === '#EXT-X-SESSION-KEY' ? 'key'
  : tag === '#EXT-X-PRELOAD-HINT' ? (/TYPE=KEY/i.test(line ?? uri) ? 'key' : 'segment')
  : tag === '#EXT-X-MAP' ? 'segment'
  : tag === '#EXT-X-MEDIA' || tag === '#EXT-X-I-FRAME-STREAM-INF' ? 'manifest'
  : /\.m3u8(\?|$)/i.test(uri) ? 'manifest' : 'segment';

function abs(uri: string, base: string): string {
  try { return new URL(uri, base).href; } catch { return uri; }
}

function build(base: string, absolute: string, token: string, kind: ResourceKind): string {
  return `${base}/${kind}/${Buffer.from(absolute, 'utf8').toString('base64url')}?token=${token}`;
}

export function rewriteManifest(
  manifest: string, playlistUrl: string, base: string, token: string,
): string {
  const out: string[] = [];

  for (const line of manifest.split(/\r?\n/)) {
    const t = line.trim();
    if (t === '') { out.push(''); continue; }

    if (t.startsWith('#')) {
      const tag = t.slice(0, Math.max(0, t.indexOf(':'))).toUpperCase();
      out.push(
        URI_TAGS.has(tag) && /URI="/i.test(t)
          ? t.replace(/URI="([^"]*)"/i, (_m, u: string) =>
              `URI="${build(base, abs(u, playlistUrl), token, kindOf(u, tag, t))}"`)
          : line,
      );
      continue;
    }

    out.push(build(base, abs(t, playlistUrl), token, kindOf(t)));
  }

  return out.join('\n');
}
