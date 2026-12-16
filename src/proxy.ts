import { Router } from 'express';
import { appendFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config, SEG_CACHE_DIR, PREFETCH_MODE, PREFETCH_WINDOW, PREFETCH_CONCURRENCY, CACHE_MAX_BYTES, PREFETCH_IDLE_MS } from './config.js';
import { isSpritePlaylist, repairManifestBody, rewriteManifest } from './manifest.js';
import { client, discoverGateway, KNOWN_GATEWAYS, mintInToken, resolveLegacyPlaylists, resolvePlaylists, type PlaylistTrack } from './netmirror.js';
import { gatewayCandidates, getGateway, saveGateway } from './store.js';
import { mintToken, verifyToken } from './token.js';
import { pickUA } from './uas.js';
import { get as liveGet, forClaims, refreshSession } from './live.js';
import type { ResourceKind, Session } from './types.js';
import { srtToVtt } from './text.js';

// Inject EXT-X-MEDIA:TYPE=SUBTITLES (proxied) and tag stream variants with
// SUBTITLES="subs" so hls.js exposes them as subtitleTracks.
function injectSubtitles(
  manifest: string, tracks: PlaylistTrack[], gateway: string, base: string, token: string,
): string {
  const caps = tracks.filter((t) => t.kind === 'captions' && t.file && t.language);
  if (!caps.length) return manifest;

  const media = caps.map((t, i) => {
    const abs = new URL(t.file!.startsWith('//') ? `https:${t.file}` : t.file!, gateway).href;
    const uri = `${base}/sub/${Buffer.from(abs, 'utf8').toString('base64url')}?token=${token}`;
    const name = String(t.label ?? t.language).replace(/"/g, '');
    return `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${name}",DEFAULT=${i === 0 ? 'YES' : 'NO'},AUTOSELECT=YES,LANGUAGE="${t.language}",URI="${uri}"`;
  });

  const lines = manifest.split('\n');
  const extIdx = lines.findIndex((l) => l.startsWith('#EXTM3U'));
  const out = [...lines.slice(0, extIdx + 1), ...media];
  for (const l of lines.slice(extIdx + 1)) {
    out.push(l.startsWith('#EXT-X-STREAM-INF') && !/SUBTITLES=/i.test(l)
      ? `${l.trimEnd()},SUBTITLES="subs"` : l);
  }
  return out.join('\n');
}

// Merge several rewritten master playlists (one per quality) into a single
// master: dedupe EXT-X-MEDIA groups and variants (qualities overlap — the
// "Full HD" source already carries the whole ladder), NAME each variant by
// its resolution.
function mergeMasters(masters: { rewritten: string }[]): string {
  const media = new Map<string, string>();
  const variants = new Map<string, [string, string]>();

  for (const m of masters) {
    const lines = m.rewritten.split('\n');
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (l.startsWith('#EXT-X-MEDIA:')) {
        const key = [
          /TYPE=([A-Z]+)/.exec(l)?.[1], /GROUP-ID="([^"]*)"/.exec(l)?.[1],
          /LANGUAGE="([^"]*)"/.exec(l)?.[1], /NAME="([^"]*)"/.exec(l)?.[1],
        ].join('|');
        if (!media.has(key)) media.set(key, l);
      } else if (l.startsWith('#EXT-X-STREAM-INF')) {
        let j = i + 1;
        while (j < lines.length && lines[j].trim().startsWith('#')) j++;
        if (j >= lines.length || !lines[j].trim()) continue;
        const res = /RESOLUTION=(\d+)x(\d+)/.exec(l);
        const key = res ? `${res[1]}x${res[2]}` : (/BANDWIDTH=(\d+)/.exec(l)?.[1] ?? lines[j].trim());
        if (variants.has(key)) { i = j; continue; }
        const name = res && !/NAME=/i.test(l)
          ? `${l},NAME="${res[2]}p"` : l;
        variants.set(key, [name, lines[j].trim()]);
        i = j;
      }
    }
  }

  const out = ['#EXTM3U', '#EXT-X-VERSION:3', ...media.values()];
  for (const [inf, uri] of variants.values()) out.push(inf, uri);
  return out.join('\n') + '\n';
}

export const proxy = Router();

// Latest `in=` playback token per (session, file). Playlist URLs embed this
// token and it dies when refreshSession() rotates t_hash_p — so the proxy
// swaps in a freshly minted one instead of serving the stale URL upstream.
const inTokens = new Map<string, { token: string; episodeId: string; type: 'm' | 't'; at: number }>();
export function noteInToken(sessionId: string, fileId: string, episodeId: string, type: 'm' | 't', token: string) {
  inTokens.set(`${sessionId}:${fileId}`, { token, episodeId, type, at: Date.now() });
}

// Verified-alive variant playlist URLs per (session, episodeId, res).
// Segments on a dead copy can be fetched from an alternate gateway's copy —
// same encode means same segment order, so a dead segment maps by index.
export const liveVariants = new Map<string, { urls: string[]; at: number }>();
export const fileToEpisode = new Map<string, { episodeId: string; type: 'm' | 't' }>();
function noteLiveVariants(
  sessionId: string, episodeId: string, type: 'm' | 't',
  vars: { fileId: string; res: string; url: string }[],
) {
  for (const v of vars) {
    fileToEpisode.set(`${sessionId}:${v.fileId}`, { episodeId, type });
    const key = `${sessionId}:${episodeId}:${v.res}`;
    const e = liveVariants.get(key) ?? { urls: [], at: 0 };
    if (!e.urls.includes(v.url)) e.urls.push(v.url);
    e.urls = e.urls.slice(-8);
    e.at = Date.now();
    liveVariants.set(key, e);
  }
}

// Raw media-playlist bodies, keyed by upstream URL. Playlists are ~1.3MB of
// mostly-identical segment URLs; re-fetching them upstream on every hls.js
// load was timing out at the 20s axios limit while prefetch saturated the
// per-IP pipe. Cached bodies are re-rewritten per serve so `?token=` stays
// fresh; `in=` tokens inside live far longer than the TTL.
const plBodyCache = new Map<string, { body: string; at: number }>();
const PL_BODY_TTL = 5 * 60_000;

// Media-playlist cache: segment URL -> {playlist URL, index}. Lets a failed
// segment find its position so an alternate copy's playlist can serve the
// same-position segment (copies share segment order, not filenames).
const plCache = new Map<string, { segs: string[]; at: number }>();
const segToPl = new Map<string, { pl: string; idx: number }>();
function cacheMediaPlaylist(plUrl: string, body: string, s?: Session) {
  if (body.includes('#EXT-X-STREAM-INF')) return; // master, not media
  body = repairManifestBody(body); // fix collapsed-authority URIs before resolving
  const segs: string[] = [];
  for (const l of body.split('\n')) {
    const t = l.trim();
    if (t && !t.startsWith('#')) segs.push(new URL(t, plUrl).href);
  }
  if (!segs.length) return;
  if (plCache.size > 40) plCache.delete(plCache.keys().next().value!);
  plCache.set(plUrl, { segs, at: Date.now() });
  for (let i = 0; i < segs.length; i++) {
    if (segToPl.size > 20000) segToPl.delete(segToPl.keys().next().value!);
    segToPl.set(segs[i], { pl: plUrl, idx: i });
  }
  if (s) kickInitial(s, plUrl);
}

// ---- segment disk cache + background prefetch ----
// Upstream purges segments in ~90s windows several times per movie. Instead of
// reacting when they die, prefetch segments to local disk (SEG_CACHE_DIR —
// point it at a big HDD) ahead of playback. 'window' mode stays ~150 segments
// ahead; 'whole' mode downloads the entire title in the background so a cached
// film is permanently immune to upstream purges and outages.
const LOG_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const SEG_DIR = SEG_CACHE_DIR;
const segKey = (url: string) => createHash('sha1').update(url).digest('hex');

function segCacheGet(url: string): { file: string; ct: string; size: number } | null {
  try {
    const h = segKey(url);
    const bin = join(SEG_DIR, `${h}.bin`);
    const meta = join(SEG_DIR, `${h}.json`);
    if (!existsSync(bin) || !existsSync(meta)) return null;
    const m = JSON.parse(readFileSync(meta, 'utf8')) as { ct?: string };
    return { file: bin, ct: m.ct ?? 'video/mp2t', size: statSync(bin).size };
  } catch { return null; }
}

const cacheWriting = new Set<string>();
function segDrop(h: string) {
  try { unlinkSync(join(SEG_DIR, `${h}.bin`)); unlinkSync(join(SEG_DIR, `${h}.json`)); } catch {}
}

// Byte-ceiling LRU eviction: only runs on sweep (rare), evicts oldest .bin
// files until under 80% of CACHE_MAX_BYTES. Age-based drop for >72h entries.
function segCacheSweep() {
  try {
    const bins = readdirSync(SEG_DIR).filter((f) => f.endsWith('.bin'));
    if (!bins.length) return;
    const items = bins.map((f) => {
      const p = join(SEG_DIR, f);
      try { const st = statSync(p); return { f, p, s: st.size, m: st.mtimeMs }; } catch { return null; }
    }).filter((x): x is NonNullable<typeof x> => !!x);
    const now = Date.now();
    let total = 0;
    for (const it of items) {
      total += it.s;
      if (now - it.m > 72 * 3600_000) { segDrop(it.f.replace(/\.bin$/, '')); total -= it.s; }
    }
    if (total <= CACHE_MAX_BYTES) return;
    items.sort((a, b) => a.m - b.m);
    for (const it of items) {
      if (total <= CACHE_MAX_BYTES * 0.8) break;
      segDrop(it.f.replace(/\.bin$/, ''));
      total -= it.s;
    }
  } catch {}
}

function segCachePut(url: string, stream: NodeJS.ReadableStream, ct: string): void {
  try {
    mkdirSync(SEG_DIR, { recursive: true });
    const h = segKey(url);
    if (cacheWriting.has(h) || existsSync(join(SEG_DIR, `${h}.bin`))) return;
    cacheWriting.add(h);
    const part = join(SEG_DIR, `${h}.part`);
    const ws = createWriteStream(part);
    stream.pipe(ws);
    ws.on('finish', () => {
      cacheWriting.delete(h);
      try {
        writeFileSync(join(SEG_DIR, `${h}.json`), JSON.stringify({ ct, at: Date.now() }));
        renameSync(part, join(SEG_DIR, `${h}.bin`));
        if (Math.random() < 0.02) segCacheSweep();
      } catch {}
    });
    ws.on('error', () => { cacheWriting.delete(h); try { unlinkSync(part); } catch {} });
  } catch {}
}

// Per-playlist prefetch state: playhead progress decides both the window
// position and whether the viewer abandoned the title (idle -> abort).
const prefetchBusy = new Set<string>();
const plState = new Map<string, { s: Session; lastAt: number; lastIdx: number; wholeDone: boolean; gen: number; kickedBucket: number }>();
const idle = (plUrl: string) => {
  const st = plState.get(plUrl);
  return !!st && Date.now() - st.lastAt > PREFETCH_IDLE_MS;
};

async function fetchToCache(s: Session, u: string): Promise<boolean> {
  try {
    const r = await client.get(u, {
      headers: upstreamHeaders(s, 'segment', undefined, new URL(u)),
      responseType: 'stream',
      timeout: 15000,
    });
    if (r.status === 200) {
      segCachePut(u, r.data as NodeJS.ReadableStream, String(r.headers['content-type'] ?? 'video/mp2t'));
      return true;
    }
    (r.data as { destroy?: () => void })?.destroy?.();
  } catch { /* skip — demand fetch will retry */ }
  return false;
}

// 'whole' mode: download every uncached segment, ahead-of-playhead first so
// demand fetches and prefetch almost never collide. Aborts if the playhead
// stops advancing (viewer left / switched title).
function kickWhole(s: Session, plUrl: string) {
  const st = plState.get(plUrl);
  const entry = plCache.get(plUrl);
  if (!st || !entry || st.wholeDone) return;
  // Generation-keyed runner: a stale runner (from before a seek/resume
  // reordered the queue) exits on its next loop check via gen mismatch.
  const gen = ++st.gen;
  const busyKey = `whole:${plUrl}:${gen}`;
  prefetchBusy.add(busyKey);
  void (async () => {
    const order = entry.segs.map((_, i) => i)
      .sort((a, b) => {
        const da = a > st.lastIdx ? a - st.lastIdx : 1e6 + (st.lastIdx - a);
        const db = b > st.lastIdx ? b - st.lastIdx : 1e6 + (st.lastIdx - b);
        return da - db;
      });
    const todo = order.map((i) => entry.segs[i]).filter((u) => !segCacheGet(u));
    const failed: string[] = [];
    let cursor = 0;
    const worker = async () => {
      while (cursor < todo.length) {
        if (st.gen !== gen || idle(plUrl)) return;
        const u = todo[cursor++];
        if (segCacheGet(u) || prefetchBusy.has(u)) continue;
        prefetchBusy.add(u);
        const ok = await fetchToCache(s, u);
        prefetchBusy.delete(u);
        if (!ok) failed.push(u);
        // Pace the prefetch pool: the CDN throttles per-connection (~1.4MB/s)
        // but scales with parallel connections, so concurrency IS bandwidth.
        await new Promise((res) => setTimeout(res, 250));
      }
    };
    await Promise.all(Array.from({ length: PREFETCH_CONCURRENCY }, worker));
    // One retry pass over failures (covers short purge windows mid-prefetch).
    for (const u of failed) {
      if (st.gen !== gen || idle(plUrl)) break;
      if (!segCacheGet(u) && !prefetchBusy.has(u)) await fetchToCache(s, u);
    }
    if (st.gen === gen) {
      st.wholeDone = true;
      prefetchBusy.delete(busyKey);
      segCacheSweep();
    }
  })();
}

// 'window' mode: keep ~PREFETCH_WINDOW segments ahead of the playhead.
function prefetchWindow(s: Session, plUrl: string, startIdx: number) {
  const key = `${plUrl}:${startIdx >> 4}`;
  if (prefetchBusy.has(key)) return;
  const entry = plCache.get(plUrl);
  if (!entry) return;
  prefetchBusy.add(key);
  void (async () => {
    const todo = entry.segs.slice(startIdx, startIdx + PREFETCH_WINDOW).filter((u) => !segCacheGet(u));
    for (const u of todo) {
      if (idle(plUrl)) break;
      if (segCacheGet(u) || prefetchBusy.has(u)) continue;
      prefetchBusy.add(u);
      await fetchToCache(s, u);
      prefetchBusy.delete(u);
      await new Promise((res) => setTimeout(res, 100));
    }
    prefetchBusy.delete(key);
  })();
}

// Called when a media playlist is first served: seed playhead state and kick
// prefetch (whole-title in 'whole' mode, opening window otherwise).
function kickInitial(s: Session, plUrl: string) {
  const st = plState.get(plUrl) ?? { s, lastAt: Date.now(), lastIdx: -1, wholeDone: false, gen: 0, kickedBucket: -1 };
  st.s = s;
  plState.set(plUrl, st);
  if (PREFETCH_MODE === 'whole') kickWhole(s, plUrl);
  else prefetchWindow(s, plUrl, 0);
}

// Called on every served segment (cache hit or upstream): tracks playhead
// progress and kicks the appropriate prefetch mode.
function noteDemand(s: Session, plUrl: string, idx: number) {
  const st = plState.get(plUrl) ?? { s, lastAt: 0, lastIdx: -1, wholeDone: false, gen: 0, kickedBucket: -1 };
  st.s = s; st.lastAt = Date.now(); st.lastIdx = Math.max(st.lastIdx, idx);
  plState.set(plUrl, st);
  if (PREFETCH_MODE === 'whole') {
    // Re-kick when the playhead jumps ~100 segments (resume/seek): the whole
    // prefetcher must re-order ahead-of-playhead instead of grinding from 0.
    const bucket = st.lastIdx >> 7;
    if (bucket !== st.kickedBucket) {
      st.kickedBucket = bucket;
      if (!st.wholeDone) kickWhole(s, plUrl);
    }
  } else prefetchWindow(s, plUrl, idx + 1);
}

// Upstream failure log — segment/manifest proxy errors are otherwise silent,
// which makes mid-playback stalls impossible to diagnose after the fact.
function upstreamLog(kind: string, target: string, status: number, note = '') {
  try {
    mkdirSync(LOG_DIR, { recursive: true });
    const u = new URL(target);
    appendFileSync(join(LOG_DIR, 'upstream.log'),
      `${new Date().toISOString()} ${kind} ${status} ${u.hostname}${u.pathname}${u.search.slice(0, 120)}${note ? ` ${note}` : ''}\n`);
  } catch {}
}

const h = (fn: (req: import('express').Request, res: import('express').Response) => Promise<unknown>) =>
  (req: import('express').Request, res: import('express').Response) => {
    fn(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.status(502).json({ error: 'upstream', detail: String(e?.message ?? e) });
    });
  };

const NET_HOST = /(^|\.)net\d+\.cc$/i;
const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1)/i;

function upstreamHeaders(s: Session, kind: ResourceKind, range?: string, target?: URL) {
  const host = target?.hostname ?? '';
  const onNet = host ? NET_HOST.test(host) : true;
  // /pv/hls/* requires Referer of the pv player page and rejects Origin.
  const isPv = !!target && target.pathname.startsWith('/pv/');
  return {
    'User-Agent': s.userAgent || pickUA(),
    'Referer': isPv ? `${target!.origin}/pv/player.php` : `${s.gateway}/`,
    ...(isPv ? {} : { 'Origin': s.gateway }),
    // Cookie jar only ever goes to net*.cc — CDN hosts get the `in` token in the URL.
    ...(onNet ? { 'Cookie': s.cookieJar } : {}),
    'Accept': kind === 'manifest' ? 'application/vnd.apple.mpegurl,*/*' : '*/*',
    ...(kind === 'manifest' ? { 'Accept-Encoding': 'identity' } : {}),
    ...(range ? { Range: range } : {}),
  };
}

// Subtitle playlists: the upstream .srt is a complete file, not an HLS
// playlist. hls.js parses TYPE=SUBTITLES URIs as m3u8, so wrap the (proxied,
// SRT->VTT transcoded) file in a single-fragment VOD playlist. Cue timings
// live inside the VTT, so the fragment duration is nominal.
proxy.get('/v1/proxy/netmirror/sub/:payload', h(async (req, res) => {
  const claims = verifyToken(String(req.query.token));
  if (!claims || !forClaims(claims)) {
    res.setHeader('X-Adapter-Error', 'TokenExpired');
    return res.status(401).json({ error: 'token_expired' });
  }
  const target = Buffer.from(req.params.payload, 'base64url').toString('utf8');
  try {
    const u = new URL(target);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || PRIVATE_HOST.test(u.hostname)) {
      return res.status(400).json({ error: 'bad_url' });
    }
  } catch { return res.status(400).json({ error: 'bad_url' }); }

  const base = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  const seg = `${base}/segment/${req.params.payload}?token=${encodeURIComponent(String(req.query.token))}`;
  const dur = 86400;
  const body = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${dur}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:${dur},\n${seg}\n#EXT-X-ENDLIST\n`;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}));

proxy.get('/v1/proxy/netmirror/:kind/:payload', h(async (req, res) => {
  const claims = verifyToken(String(req.query.token));
  if (!claims) {
    res.setHeader('X-Adapter-Error', 'TokenExpired');
    return res.status(401).json({ error: 'token_expired' });
  }

  let session = forClaims(claims);
  if (!session) {
    res.setHeader('X-Adapter-Error', 'SessionLost');
    return res.status(409).json({ error: 'session_lost' });
  }

  const kind = req.params.kind as ResourceKind;
  let target = Buffer.from(req.params.payload, 'base64url').toString('utf8');

  let parsed: URL;
  try { parsed = new URL(target); } catch { return res.status(400).json({ error: 'bad_url' }); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return res.status(400).json({ error: 'bad_scheme' });
  }
  if (PRIVATE_HOST.test(parsed.hostname)) {
    return res.status(400).json({ error: 'host_not_allowed', host: parsed.hostname });
  }

  // .srt subtitle files are transcoded to WebVTT for hls.js; request them
  // uncompressed since we re-encode the body ourselves.
  const isSrt = /\.srt$/i.test(parsed.pathname);
  const srtHeaders = isSrt ? { 'Accept-Encoding': 'identity' } : {};
  const wantsText = kind === 'manifest' || isSrt;

  // NOTE: no `in=` token rewriting here. playlist.php issues correctly
  // formatted tokens; mintInToken's output lacks the `::p::` suffix and
  // upstream rejects it as "File Has been Removed." Dead files are handled
  // by failoverManifest() re-scanning live sources instead.

  // Serve from the local segment cache when the prefetcher already grabbed
  // this file — instant, and immune to upstream purge windows.
  if ((kind === 'segment' || kind === 'key') && !req.headers.range) {
    const hit = segCacheGet(target);
    if (hit) {
      res.status(200);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', hit.ct);
      res.setHeader('Content-Length', hit.size);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      // Advance the prefetch window even on cache hits, or it stalls while
      // playback runs entirely from disk.
      const info = segToPl.get(target);
      if (info && session) noteDemand(session, info.pl, info.idx);
      createReadStream(hit.file).pipe(res);
      return;
    }
  }

  // Cached media playlist: skip the upstream fetch entirely and re-rewrite
  // the stored body (fresh proxy tokens, zero upstream traffic).
  if (kind === 'manifest') {
    const c = plBodyCache.get(target);
    if (c && Date.now() - c.at < PL_BODY_TTL && c.body.includes('#EXTM3U')) {
      cacheMediaPlaylist(target, c.body, session);
      const out = rewriteManifest(
        c.body, target,
        `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`,
        mintToken(session.id, session),
      );
      res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
      res.setHeader('Content-Length', Buffer.byteLength(out));
      res.setHeader('Cache-Control', 'no-store');
      return res.end(out);
    }
  }

  const range = req.headers.range;
  const fetchUpstream = () => client.get(target, {
    headers: { ...upstreamHeaders(session!, kind, range, parsed), ...srtHeaders },
    responseType: wantsText ? 'text' : 'stream',
    // Manifests are ~1.3MB; under prefetch load a single connection can need
    // >20s. Give them room instead of bouncing into hls.js's retry loop.
    timeout: kind === 'manifest' ? 60_000 : 20_000,
  });
  // The CDN edge nodes flap: identical requests randomly 404/5xx. Retry a few
  // times before surfacing the failure to hls.js (which would burn its own
  // frag retries and eventually go fatal).
  let r;
  try {
    r = await fetchUpstream();
    const maxAttempts = kind === 'manifest' ? 3 : 6;
    for (let attempt = 0; attempt < maxAttempts && (r.status === 404 || r.status >= 500); attempt++) {
      (r.data as { destroy?: () => void })?.destroy?.();
      await new Promise((res) => setTimeout(res, 400 * (attempt + 1)));
      r = await fetchUpstream();
    }

    if (r.status === 403) {
      (r.data as { destroy?: () => void })?.destroy?.();
      session = await refreshSession(session);
      r = await client.get(target, {
        headers: { ...upstreamHeaders(session, kind, range, parsed), ...srtHeaders },
        responseType: wantsText ? 'text' : 'stream',
      });

      if (r.status === 403) {
        (r.data as { destroy?: () => void })?.destroy?.();
        upstreamLog(kind, target, 403, 'after-refresh');
        res.setHeader('X-Adapter-Error', 'SessionExpired');
        return res.status(403).json({ error: 'session_expired' });
      }
    }
  } catch (e) {
    // Network-level failures (ENOTFOUND on upstream's broken https:///files
    // URLs, timeouts, resets) never produce an HTTP status — they used to
    // bypass failover entirely and surface as a bare 502.
    if (kind === 'manifest' && await failoverManifest(req, res, session, parsed)) return;
    if ((kind === 'segment' || kind === 'key') && await failoverSegment(req, res, session, parsed)) return;
    upstreamLog(kind, target, 0, `net:${String((e as Error)?.message ?? e).slice(0, 80)}`);
    return res.status(502).json({ error: 'upstream_net', detail: String((e as { code?: string })?.code ?? (e as Error)?.message ?? e).slice(0, 120) });
  }

  if (r.status >= 400) {
    (r.data as { destroy?: () => void })?.destroy?.();
    if (kind === 'manifest' && await failoverManifest(req, res, session, parsed)) return;
    if ((kind === 'segment' || kind === 'key') && await failoverSegment(req, res, session, parsed)) return;
    upstreamLog(kind, target, r.status);
    return res.status(r.status).json({ error: 'upstream', status: r.status });
  }

  res.status(r.status);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, X-Adapter-Error');

  for (const hdr of ['content-range', 'accept-ranges', 'last-modified']) {
    const v = r.headers[hdr];
    if (v) res.setHeader(hdr, String(v));
  }

  if (kind === 'manifest') {
    let body = String(r.data ?? '');
    if (!body.includes('#EXTM3U')) {
      // 200-but-not-a-manifest: stale `in` token or upstream error page.
      // Rotate the session hash and retry once before giving up.
      session = await refreshSession(session);
      const rr = await client.get(target, {
        headers: { ...upstreamHeaders(session, kind, range, parsed), 'Accept-Encoding': 'identity' },
        responseType: 'text',
      });
      body = rr.status === 200 ? String(rr.data ?? '') : '';
      if (rr.status >= 400 || !body.includes('#EXTM3U')) {
        if (await failoverManifest(req, res, session, parsed)) return;
        upstreamLog(kind, target, rr.status || 200, 'bad_manifest');
        return res.status(502).json({ error: 'bad_manifest', head: body.slice(0, 200) });
      }
    }

    // Sprite playlists (image-only segments) pass the EXTM3U check but are
    // not playable video — masters built before the preflight fix can still
    // reference them. 404 so hls.js drops the level instead of playing JPEGs.
    if (!body.includes('#EXT-X-STREAM-INF') && isSpritePlaylist(body)) {
      if (await failoverManifest(req, res, session, parsed)) return;
      upstreamLog(kind, target, 200, 'sprite_playlist');
      return res.status(404).json({ error: 'sprite_playlist' });
    }

    cacheMediaPlaylist(target, body, session);
    if (plBodyCache.size > 60) plBodyCache.delete(plBodyCache.keys().next().value!);
    plBodyCache.set(target, { body, at: Date.now() });
    const out = rewriteManifest(
      body, target,
      `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`,
      mintToken(session.id, session),
    );

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Length', Buffer.byteLength(out));
    res.setHeader('Cache-Control', 'no-store');
    return res.end(out);
  }

  if (isSrt) {
    const vtt = srtToVtt(String(r.data ?? ''));
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(vtt));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.end(vtt);
  }

  const ct = String(r.headers['content-type'] ?? 'application/octet-stream');
  res.setHeader('Content-Type', ct);
  if (r.headers['content-length']) res.setHeader('Content-Length', String(r.headers['content-length']));
  if (r.headers['content-encoding']) res.setHeader('Content-Encoding', String(r.headers['content-encoding']));
  res.setHeader('Cache-Control', kind === 'key' ? 'public, max-age=600' : 'public, max-age=86400');

  // Tee full segment responses into the disk cache so prefetcher hits and
  // replays are instant.
  if ((kind === 'segment' || kind === 'key') && !range && r.status === 200) {
    segCachePut(target, r.data as NodeJS.ReadableStream, ct);
    // Keep the prefetch window ahead of the playhead.
    const info = segToPl.get(target);
    if (info && session) noteDemand(session, info.pl, info.idx);
  }
  r.data.pipe(res);
  r.data.on('error', (e: Error) => {
    upstreamLog(kind, target, 0, `stream:${String(e?.message ?? e).slice(0, 80)}`);
    res.destroy();
  });
}));

// Dead-DNS memory: a hostname that fails lookup won't recover in seconds —
// cache the verdict so one stale gateway can't stall every scan.
const dnsDead = new Map<string, number>();
const DNS_TTL = 45 * 60_000;
const hostResolves = async (host: string): Promise<boolean> => {
  const until = dnsDead.get(host);
  if (until && until > Date.now()) return false;
  try {
    const { lookup } = await import('node:dns/promises');
    await lookup(host);
    return true;
  } catch {
    dnsDead.set(host, Date.now() + DNS_TTL);
    upstreamLog('stream', host, 0, 'dns-dead');
    return false;
  }
};
const isDnsErr = (e: unknown) =>
  ['ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH'].includes(String((e as { code?: string })?.code ?? ''));

// Upstream's /hls/ generator flips between two master flavors per request:
// bound tokens get variants for the requested file; unbound/ unlucky draws
// get the DEFAULT master — audio still points at the real file but every
// variant points at an unrelated file id (files/220884) serving sprite
// playlists. Detect that shape so fetchPls can retry for the good flavor.
const isDefaultMaster = (body: string, episodeId: string): boolean => {
  if (!body.includes('#EXT-X-STREAM-INF')) return false;
  if (!new RegExp(`/files/${episodeId}/a/`).test(body)) return false;
  const varIds = [...body.matchAll(/\/files\/(\d+)\/\d+p\//g)].map((m) => m[1]);
  return varIds.length > 0 && varIds.every((id) => id !== episodeId);
};

// Scan every known gateway for a title's file copies, preflight each variant
// playlist, and return the surviving masters. Upstream purges media files but
// leaves master playlists behind, and each gateway serves its own copy —
// copies die independently, so we fall through until renditions that actually
// exist right now are found.
async function scanLiveSources(s: Session, episodeId: string, type: 'm' | 't', exhaustive = false) {
  const empty = { masters: [] as { url: string; body: string; label?: string }[], tracks: [] as PlaylistTrack[], sawMasters: false };
  const token = await mintInToken(s, episodeId, type).catch(() => null);
  if (!token) return empty;
  noteInToken(s.id, episodeId, episodeId, type, token);

  const gateway = await discoverGateway(s, episodeId, token).catch(() => null);
  const gateways = [...new Set([
    gateway,
    await getGateway(s),
    s.gateway,
    ...KNOWN_GATEWAYS,
    ...(await gatewayCandidates()),
  ])].filter((g): g is string => !!g && g !== s.origin);

  const alive = new Map<string, Promise<boolean>>();
  const variantAlive = (raw: string, base: string): Promise<boolean> => {
    let abs: string;
    try {
      abs = new URL(raw, base).href;
      if (!/^https?:\/\//.test(abs) || !abs.includes('.')) return Promise.resolve(false);
    } catch { return Promise.resolve(false); }
    let p = alive.get(abs);
    if (!p) {
      const probe = () => client.get(abs, {
        headers: upstreamHeaders(s, 'manifest', undefined, new URL(abs)),
        responseType: 'text',
        timeout: 8000,
      }).then((r) => {
        const body = String(r.data ?? '');
        // Edge nodes disagree on dead files — one 200 isn't proof. Require a
        // real media playlist and retry once before believing it.
        const ok = r.status === 200 && body.includes('#EXTM3U')
          && (body.includes('#EXTINF') || body.includes('#EXT-X-TARGETDURATION'))
          && !isSpritePlaylist(body);
        upstreamLog('preflight', abs, r.status, ok ? '' : `dead:${body.slice(0, 60).replace(/\n/g, ' ')}`);
        return ok;
      }).catch((e) => { upstreamLog('preflight', abs, 0, `err:${String(e?.message ?? e).slice(0, 60)}`); return false; });
      p = probe().then(async (ok) => ok ? true : probe());
      alive.set(abs, p);
    }
    return p;
  };

  // Drop dead variants from one gateway's masters; returns surviving masters
  // plus the absolute URLs of variants verified alive (used for segment
  // failover — alternate copies serve identical segment paths).
  const liveVars: { fileId: string; res: string; url: string }[] = [];
  const filterDead = async (list: { url: string; body: string; label?: string }[]) => {
    const kept: typeof list = [];
    let keptVariants = 0;
    for (const m of await Promise.all(list.map(async (m) => {
      const lines = m.body.split('\n');
      // Collect every variant slot first, then probe ALL of them in parallel —
      // sequential probes were adding seconds to every stream handshake.
      const probes: { i: number; uri: string }[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
        let j = i + 1;
        while (j < lines.length && lines[j].trimStart().startsWith('#')) j++;
        const uri = lines[j]?.trim();
        if (uri && !uri.startsWith('#')) probes.push({ i, uri });
      }
      const alive = await Promise.all(probes.map((p) => variantAlive(p.uri, m.url)));
      // Upstream sometimes serves its DEFAULT master (in=unknown) whose
      // variants point at an unrelated file id (e.g. files/220884 for any
      // title). A variant whose /files/<id>/ doesn't match the requested
      // episode is foreign content — never keep it.
      const foreign = probes.map((p) => {
        try {
          const fid = /\/files\/([^/?#]+)\//.exec(new URL(p.uri, m.url).pathname)?.[1];
          return !!fid && fid !== episodeId;
        } catch { return false; }
      });
      const dead = new Set(probes.filter((_, k) => !alive[k] || foreign[k]).map((p) => p.i));
      const out: string[] = [];
      let n = 0;
      for (let i = 0; i < lines.length; i++) {
        if (dead.has(i)) {
          let j = i + 1;
          while (j < lines.length && lines[j].trimStart().startsWith('#')) j++;
          i = j; // drop STREAM-INF + tags + URI line
          continue;
        }
        if (lines[i].startsWith('#EXT-X-STREAM-INF')) n++;
        out.push(lines[i]);
      }
      for (const p of probes.filter((_, k) => alive[k] && !foreign[k])) {
        try {
          const abs = new URL(p.uri, m.url).href;
          const fm = /\/files\/([^/]+)\/([^/]+)\//.exec(new URL(abs).pathname);
          if (fm) liveVars.push({ fileId: fm[1], res: fm[2], url: abs });
        } catch { /* ignore malformed */ }
      }
      return { ...m, body: out.join('\n'), n };
    }))) {
      keptVariants += m.n;
      if (m.n) kept.push({ url: m.url, body: m.body, label: m.label });
    }
    return { kept, keptVariants };
  };

  const masters: { url: string; body: string; label?: string }[] = [];
  let playlistTracks: PlaylistTrack[] = [];
  let sawMasters = false, totalKept = 0, goodGw = '';
  const fetchPls = async (pls: { url: string; body?: string; label?: string; tracks?: PlaylistTrack[]; def?: boolean }[]) => {
    const fetched = await Promise.all(pls.map(async (pl) => {
      if (!/^https?:\/\//.test(pl.url)) return null;
      // /hls/ masters flip between the bound flavor (correct file id) and the
      // default flavor (foreign file id + sprite playlists) per request.
      // Refetch a few times with jitter and keep the first bound body.
      for (let attempt = 0; attempt < 4; attempt++) {
        const rr = await client.get(pl.url, {
          headers: upstreamHeaders(s, 'manifest', undefined, new URL(pl.url)),
          timeout: 20_000,
        });
        if (rr.status !== 200) { rr.data?.destroy?.(); return null; }
        const body = repairManifestBody(String(rr.data ?? ''));
        if (!body.includes('#EXTM3U')) return null;
        const dflt = isDefaultMaster(body, episodeId);
        if (!dflt || attempt === 3) {
          if (dflt) upstreamLog('flavor', `${episodeId} ${pl.url.slice(0, 90)}`, 0, 'default-master');
          return { url: pl.url, body, label: pl.label };
        }
        await new Promise((r) => setTimeout(r, 400 + Math.random() * 500));
      }
      return null;
    }));
    return fetched.filter((x): x is NonNullable<typeof x> => !!x);
  };

  for (const gw of gateways) {
    // One dead gateway (DNS gone, connection reset) must never take down the
    // whole scan — isolate failures per gateway and keep walking the list.
    try {
      if (!(await hostResolves(new URL(gw).hostname))) continue;
      s.gateway = gw;
      let pls = await resolvePlaylists(s, gw, episodeId, token);
      if (!pls.length) continue;
      let ok = await fetchPls(pls);
      let triedLegacy = false;
      // /pv/hls/* is flaky upstream: it returns 200-empty bodies, or masters
      // whose variant URIs have a collapsed authority ("https:///files/...").
      // The legacy play.php → playlist.php → /hls/ flow still serves real
      // masters, so fall back to it whenever the pv playlists prove unusable.
      const tryLegacy = async () => {
        if (triedLegacy) return false;
        triedLegacy = true;
        const legacy = await resolveLegacyPlaylists(s, gw, episodeId, token);
        if (!legacy.length) return false;
        pls = legacy;
        ok = await fetchPls(legacy);
        return ok.length > 0;
      };
      if (!ok.length && !(await tryLegacy())) continue;
      if (!ok.length) continue;
      sawMasters = true;
      let { kept, keptVariants } = await filterDead(ok);
      if (!kept.length && (await tryLegacy())) {
        ({ kept, keptVariants } = await filterDead(ok));
      }
      if (!kept.length) {
        upstreamLog('stream', `${gw}/${episodeId}`, 0, 'all-variants-dead');
        continue; // this gateway's file copy is gone — try the next one
      }
      masters.push(...kept);
      totalKept += keptVariants;
      goodGw = gw;
      if (!playlistTracks.length) playlistTracks = pls[0].tracks;
      // A full ladder (3+ renditions) from one gateway is enough for playback —
      // but exhaustive scans (background warm-up / failover) keep going so
      // alternate copies land in liveVariants for segment failover.
      if (!exhaustive && totalKept >= 3) break;
    } catch (e) {
      if (isDnsErr(e)) dnsDead.set(new URL(gw).hostname, Date.now() + DNS_TTL);
      upstreamLog('stream', gw, 0, `scan-err:${String((e as Error)?.message ?? e).slice(0, 90)}`);
      continue;
    }
  }
  if (goodGw) s.gateway = goodGw;
  noteLiveVariants(s.id, episodeId, type, liveVars);
  return { masters, tracks: playlistTracks, sawMasters };
}

// Request-time failover: a variant playlist can die minutes after the master
// was built (files are purged constantly upstream). When a manifest fetch
// fails, re-scan all sources and 302 to a rendition verified alive right now.
async function failoverManifest(
  req: import('express').Request, res: import('express').Response,
  s: Session, parsed: URL,
): Promise<boolean> {
  if (req.query.ff) return false; // already failed over once
  const fileId = /\/files\/([^/]+)\//.exec(parsed.pathname)?.[1];
  const e = fileId ? inTokens.get(`${s.id}:${fileId}`) : undefined;
  if (!e) return false;

  const live = await scanLiveSources(s, e.episodeId, e.type);
  if (!live.masters.length) return false;

  // Prefer the same resolution the player asked for (path carries /720p/ etc).
  const want = /\/(\d+)p\//.exec(parsed.pathname)?.[1];
  if (!want) {
    // Audio/subtitle playlists (/files/<id>/a/6/6.m3u8) are NOT quality
    // renditions — redirecting them to a video variant breaks the player.
    // Map the identical path onto alternate file copies instead.
    return failoverSamePath(req, res, s, parsed, e.episodeId, e.type);
  }
  let pick: string | null = null;
  for (const m of live.masters) {
    const lines = m.body.split('\n');
    for (let i = 0; i < lines.length && !pick; i++) {
      if (!lines[i].startsWith('#EXT-X-STREAM-INF')) continue;
      let j = i + 1;
      while (j < lines.length && lines[j].trimStart().startsWith('#')) j++;
      const uri = lines[j]?.trim();
      if (!uri || uri.startsWith('#')) continue;
      const u = new URL(uri, m.url);
      if (!want || u.pathname.includes(`/${want}p/`)) pick = u.href;
    }
    if (pick) break;
  }
  if (!pick) return false;

  const np = new URL(pick);
  upstreamLog('failover', parsed.href, 0, `-> ${np.hostname}${np.pathname.slice(0, 60)}`);
  const base = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  res.redirect(302, `${base}/manifest/${Buffer.from(pick, 'utf8').toString('base64url')}?token=${encodeURIComponent(mintToken(s.id, s))}&ff=1`);
  return true;
}

// Failover for non-rendition media playlists (audio, subtitles): rebuild the
// same path under each alternate file copy's id and probe for a live one.
async function failoverSamePath(
  req: import('express').Request, res: import('express').Response,
  s: Session, parsed: URL, episodeId: string, type: 'm' | 't',
): Promise<boolean> {
  const fm = /\/files\/([^/]+)(\/[^?]*)/.exec(parsed.pathname);
  if (!fm) return false;
  const suffix = fm[2];

  // Alternate file copies known from liveVariants (keyed per quality).
  const alts = new Map<string, { origin: string; search: string }>();
  const gather = () => {
    for (const [k, ent] of liveVariants) {
      if (!k.startsWith(`${s.id}:${episodeId}:`)) continue;
      for (const u of ent.urls) {
        try {
          const v = new URL(u);
          const f = /\/files\/([^/]+)\//.exec(v.pathname)?.[1];
          if (f && f !== fm[1] && !alts.has(f)) alts.set(f, { origin: v.origin, search: v.search });
        } catch { /* skip */ }
      }
    }
  };
  gather();
  if (!alts.size) {
    await scanLiveSources({ ...s }, episodeId, type, true).catch(() => null);
    gather();
  }
  if (!alts.size) return false;

  const candidates = [...alts.entries()].slice(0, 8).map(([fid, a]) => {
    const u = new URL(`/files/${fid}${suffix}`, a.origin);
    u.search = a.search;
    return u.href;
  });
  const probes = await Promise.all(candidates.map(async (u) => {
    try {
      const pr = await client.get(u, {
        headers: upstreamHeaders(s, 'manifest', undefined, new URL(u)),
        responseType: 'text',
        timeout: 8000,
      });
      const body = String(pr.data ?? '');
      const ok = pr.status === 200 && body.includes('#EXTM3U') && !body.includes('#EXT-X-STREAM-INF')
        && !isSpritePlaylist(body);
      (pr.data as { destroy?: () => void })?.destroy?.();
      return ok ? u : null;
    } catch { return null; }
  }));
  const pick = probes.find(Boolean);
  if (!pick) return false;

  upstreamLog('failover', parsed.href, 0, `samepath -> ${new URL(pick).hostname}${new URL(pick).pathname.slice(0, 60)}`);
  const base = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  res.redirect(302, `${base}/manifest/${Buffer.from(pick, 'utf8').toString('base64url')}?token=${encodeURIComponent(mintToken(s.id, s))}&ff=1`);
  return true;
}

// Segment/key failover: individual files get purged mid-playback while other
// gateways' copies stay alive. Alternate copies share segment order but not
// filenames, so we locate the failed segment's index in its media playlist
// and fetch the same index from an alternate copy's playlist.
async function failoverSegment(
  req: import('express').Request, res: import('express').Response,
  s: Session, parsed: URL,
): Promise<boolean> {
  const fm = /\/files\/([^/]+)\/([^/]+)\//.exec(parsed.pathname);
  if (!fm) return false;
  const ref = segToPl.get(parsed.href);
  const ep = fileToEpisode.get(`${s.id}:${fm[1]}`);
  if (!ref || !ep) {
    upstreamLog('segfail', parsed.href, 0, `skip:ref=${!!ref},ep=${!!ep}`);
    return false;
  }

  const key = `${s.id}:${ep.episodeId}:${fm[2]}`;
  let ent = liveVariants.get(key);
  if ((!ent || Date.now() - ent.at > 15 * 60_000) && ep) {
    // No warm alternates yet — scan once now (slow path, only on failure).
    await scanLiveSources({ ...s }, ep.episodeId, ep.type, true).catch(() => null);
    ent = liveVariants.get(key);
  }
  if (!ent || Date.now() - ent.at > 15 * 60_000) {
    upstreamLog('segfail', parsed.href, 0, 'skip:no-alternates');
    return false;
  }

  const plName = new URL(ref.pl).pathname.split('/').pop() ?? '';
  const idx = ref.idx;
  for (const vurl of ent.urls) {
    const v = new URL(vurl);
    if (v.hostname === parsed.hostname && v.pathname === new URL(ref.pl).pathname) continue;
    const altPl = new URL(plName, v.href);
    altPl.search = v.search; // carry the variant's in= token
    try {
      const pr = await client.get(altPl.href, {
        headers: upstreamHeaders(s, 'manifest', undefined, altPl),
        responseType: 'text',
        timeout: 10000,
      });
      if (pr.status !== 200) { pr.data?.destroy?.(); continue; }
      const body = String(pr.data ?? '');
      if (!body.includes('#EXTM3U') || body.includes('#EXT-X-STREAM-INF') || isSpritePlaylist(body)) continue;
      const segs = body.split('\n').map((l) => l.trim())
        .filter((l) => l && !l.startsWith('#'))
        .map((l) => new URL(l, altPl.href).href);
      const altSeg = segs[idx];
      if (!altSeg) continue;
      const r = await client.get(altSeg, {
        headers: { ...upstreamHeaders(s, 'segment', req.headers.range as string | undefined, new URL(altSeg)), 'Accept-Encoding': 'identity' },
        responseType: 'stream',
        timeout: 15000,
      });
      if (r.status !== 200 && r.status !== 206) { (r.data as { destroy?: () => void })?.destroy?.(); continue; }
      upstreamLog('segfailover', parsed.href, 0, `-> ${new URL(altSeg).hostname} idx=${idx}`);
      res.status(r.status);
      res.setHeader('Access-Control-Allow-Origin', '*');
      res.setHeader('Content-Type', String(r.headers['content-type'] ?? 'application/octet-stream'));
      for (const hdr of ['content-length', 'content-range', 'accept-ranges']) {
        const val = r.headers[hdr];
        if (val) res.setHeader(hdr, String(val));
      }
      res.setHeader('Cache-Control', 'public, max-age=86400');
      r.data.pipe(res);
      r.data.on('error', () => res.destroy());
      return true;
    } catch { /* try next source */ }
  }
  upstreamLog('segfail', parsed.href, 0, `all-alts-failed:${ent.urls.length}`);
  return false;
}

// Merged master manifests are expensive to build (gateway scan + preflight
// probes ≈ seconds). Cache per episode for 90s — embedded proxy tokens are
// valid 24h and dead renditions are still handled by request-time failover.
const streamCache = new Map<string, { body: string; at: number }>();

// Upstream's playlist.php flips between bound tokens (::dp → correct file
// ids) and degraded ones (::FKp → default master with foreign/sprite
// variants) in windows lasting minutes. A failed scan therefore schedules
// background retries; when a bound window opens, the merged master is built
// and cached so the viewer's next attempt succeeds without waiting.
const streamRetries = new Map<string, NodeJS.Timeout>();
const RETRY_DELAYS = [45_000, 90_000, 180_000];

function scheduleStreamRetry(
  ck: string, session: Session, episodeId: string, type: 'm' | 't',
  proxyBase: string,
) {
  if (streamRetries.has(ck)) return;
  const attempt = (i: number) => {
    if (i >= RETRY_DELAYS.length) { streamRetries.delete(ck); return; }
    streamRetries.set(ck, setTimeout(() => {
      void (async () => {
        try {
          const { masters, tracks } = await scanLiveSources({ ...session }, episodeId, type);
          if (masters.length) {
            const sessToken = mintToken(session.id, session);
            const merged = mergeMasters(masters.map((m) => ({
              ...m,
              rewritten: rewriteManifest(m.body, m.url, proxyBase, sessToken),
            })));
            const out = injectSubtitles(merged, tracks, session.gateway, proxyBase, sessToken);
            if (streamCache.size > 100) streamCache.delete(streamCache.keys().next().value!);
            streamCache.set(ck, { body: out, at: Date.now() });
            upstreamLog('stream', `${episodeId}`, 200, `retry-${i}-ok`);
            streamRetries.delete(ck);
            return;
          }
        } catch { /* keep retrying */ }
        attempt(i + 1);
      })();
    }, RETRY_DELAYS[i]));
  };
  attempt(0);
}

// Lazy master-manifest route: performs the play handshake, then serves the rewritten manifest.
proxy.get('/v1/stream/:token/:episodeId', h(async (req, res) => {
  const claims = verifyToken(req.params.token);
  const session = claims ? forClaims(claims) : undefined;
  if (!session) return res.status(401).json({ error: 'session_expired' });

  // Accept optional .m3u8 suffix (strict players require the extension).
  const episodeId = req.params.episodeId.replace(/\.m3u8$/i, '');
  const type: 'm' | 't' = req.query.type === 'm' ? 'm' : 't';

  const ck = `${session.id}:${episodeId}:${type}`;
  const cached = streamCache.get(ck);
  if (cached && Date.now() - cached.at < 300_000) {
    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Length', Buffer.byteLength(cached.body));
    res.setHeader('Cache-Control', 'no-store');
    return res.end(cached.body);
  }

  const { masters, tracks: playlistTracks, sawMasters } = await scanLiveSources(session, episodeId, type);
  if (!masters.length) {
    scheduleStreamRetry(
      ck, session, episodeId, type,
      `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`,
    );
    return res.status(502).json({ error: sawMasters ? 'content_removed' : 'manifest_not_found' });
  }

  const proxyBase = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  const sessToken = mintToken(session.id, session);
  const merged = mergeMasters(masters.map((m) => ({
    ...m,
    rewritten: rewriteManifest(m.body, m.url, proxyBase, sessToken),
  })));
  let out = injectSubtitles(merged, playlistTracks, session.gateway, proxyBase, sessToken);

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Content-Length', Buffer.byteLength(out));
  res.setHeader('Cache-Control', 'no-store');
  res.end(out);

  if (streamCache.size > 100) streamCache.delete(streamCache.keys().next().value!);
  streamCache.set(ck, { body: out, at: Date.now() });

  // Warm alternate copies in the background: the fast scan stops at the first
  // healthy gateway, but segment failover needs every gateway's live variants
  // cached. Fire-and-forget — playback never waits on this.
  void scanLiveSources({ ...session }, episodeId, type, true).catch(() => {});
}));




