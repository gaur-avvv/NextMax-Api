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
  const lines = manifest.split(/\r?\n/);

  // Upstream sometimes emits media URIs with an empty host —
  // URI="https:///files/<id>/a/0/0.m3u8" parses as host "files" and can never
  // resolve. hls.js then stalls forever retrying the audio playlist. Drop the
  // media tag and strip the matching group reference from STREAM-INF so the
  // video plays (the TS segments carry the primary audio anyway).
  const deadGroups = new Set<string>();
  for (const line of lines) {
    const t = line.trim();
    if (!t.startsWith('#EXT-X-MEDIA:')) continue;
    const uri = /URI="([^"]*)"/i.exec(t)?.[1] ?? '';
    // Empty authority (https:///x) or single-label host (//files/x, https://files/x)
    // can never resolve — the upstream emits these for missing audio tracks.
    const auth = /^https?:\/\/([^/]*)/i.exec(uri)?.[1]
      ?? (/^\/\//.test(uri) ? uri.slice(2).split('/')[0] : '');
    const badHost = !auth || (!auth.includes('.') && !/^(localhost|\d+\.\d+\.\d+\.\d+|\[[0-9a-f:]+\])$/i.test(auth));
    if (badHost && /^(https?:)?\/\//i.test(uri)) {
      const g = /GROUP-ID="([^"]*)"/i.exec(t)?.[1];
      if (g) deadGroups.add(g);
    }
  }

  const out: string[] = [];
  for (const line of lines) {
    const t = line.trim();
    if (t === '') { out.push(''); continue; }

    if (t.startsWith('#')) {
      const tag = t.slice(0, Math.max(0, t.indexOf(':'))).toUpperCase();
      if (tag === '#EXT-X-MEDIA' && deadGroups.size) {
        const g = /GROUP-ID="([^"]*)"/i.exec(t)?.[1];
        if (g && deadGroups.has(g)) continue; // drop dead media tag
      }
      if (tag === '#EXT-X-STREAM-INF' && deadGroups.size) {
        // Strip references to dropped groups, e.g. ,AUDIO="aac"
        let fixed = line;
        for (const g of deadGroups) {
          fixed = fixed.replace(new RegExp(`,(AUDIO|SUBTITLES|VIDEO)="${g.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}"`, 'g'), '');
        }
        out.push(fixed);
        continue;
      }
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
