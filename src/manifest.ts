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

// Upstream sometimes emits URIs whose authority collapsed to nothing or a
// single label — "https:///files/x", "//files/x", "https://files/x" — when
// its CDN host template variable is blank. They parse as host "files" and
// can never resolve (ENOTFOUND). Rebuild them on the playlist's dominant
// CDN host, keeping the label as the first path segment.
export function donorHost(body: string): string | null {
  const counts = new Map<string, number>();
  for (const m of body.matchAll(/https?:\/\/([a-z0-9][a-z0-9-]*(?:\.[a-z0-9-]+)+)/gi)) {
    const h = m[1].toLowerCase();
    counts.set(h, (counts.get(h) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

export function repairUri(uri: string, donor: string | null): string {
  if (!donor) return uri;
  const empty = /^https?:\/\/(\/\S*)/i.exec(uri); // scheme:///path
  if (empty) return `https://${donor}${empty[1]}`;
  const rel = /^(?:https?:)?\/\/([a-z0-9-]+)(?=\/|\?|#|$)(\/\S*)?/i.exec(uri); // //label/path
  if (rel && !rel[1].includes('.')) return `https://${donor}/${rel[1]}${rel[2] ?? ''}`;
  return uri;
}

// Rewrite every URI in a playlist body (bare lines + URI="..." attributes).
export function repairManifestBody(body: string): string {
  const donor = donorHost(body);
  if (!donor) return body;
  return body.split('\n').map((line) => {
    const t = line.trim();
    if (!t) return line;
    if (t.startsWith('#')) {
      return /URI="/i.test(t)
        ? t.replace(/URI="([^"]*)"/gi, (_m, u: string) => `URI="${repairUri(u, donor)}"`)
        : line;
    }
    return repairUri(t, donor);
  }).join('\n');
}

// Sprite/thumbnail playlists carry #EXT-X-IMAGES-ONLY or list only image
// segments (.jpg/.webp/...). They return 200 + EXTINF, so naive liveness
// checks pass them — but they are not playable video.
export function isSpritePlaylist(body: string): boolean {
  if (/#EXT-X-IMAGES-ONLY/i.test(body)) return true;
  const segs = body.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (!segs.length) return false;
  return segs.every((l) => /\.(jpe?g|webp|png|avif)(\?|#|$)/i.test(l));
}

function build(base: string, absolute: string, token: string, kind: ResourceKind): string {
  return `${base}/${kind}/${Buffer.from(absolute, 'utf8').toString('base64url')}?token=${token}`;
}

export function rewriteManifest(
  manifest: string, playlistUrl: string, base: string, token: string,
): string {
  const lines = manifest.split(/\r?\n/);
  const donor = donorHost(manifest);
  const fix = (u: string) => abs(repairUri(u, donor), playlistUrl);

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
              `URI="${build(base, fix(u), token, kindOf(u, tag, t))}"`)
          : line,
      );
      continue;
    }

    out.push(build(base, fix(t), token, kindOf(t)));
  }

  return out.join('\n');
}
