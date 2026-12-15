import axios from 'axios';
import http from 'node:http';
import { ALLOWED_HOSTS, config } from './config.js';
import { kv } from './store.js';
import { pickUA } from './uas.js';
import type { PlayMeta, Resolved, Session } from './types.js';

const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

export const client = axios.create({
  httpAgent: agent,
  timeout: 20_000,
  maxRedirects: 3,
  decompress: false,
  validateStatus: () => true,
});

// The site rate-limits per IP and serves an "abuse" page when burst too hard.
// All net*.cc API traffic goes through apiClient, whose requests are spaced
// out on a single serialized queue. CDN fetches (proxy.ts) keep `client`.
const NET_GAP_MS = 400;
let chain: Promise<void> = Promise.resolve();
let lastHit = 0;
let backoffUntil = 0;
let backoffMs = 60_000;
export function throttleNet(): Promise<void> {
  const run = chain.then(async () => {
    const wait = Math.max(
      NET_GAP_MS - (Date.now() - lastHit),
      backoffUntil - Date.now(),
    );
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    lastHit = Date.now();
  });
  chain = run.catch(() => {});
  return run;
}

export const apiClient = axios.create({
  httpAgent: agent,
  timeout: 20_000,
  maxRedirects: 3,
  decompress: false,
  validateStatus: () => true,
});
apiClient.interceptors.request.use(async (cfg) => {
  await throttleNet();
  return cfg;
});
apiClient.interceptors.response.use((r) => {
  const head = typeof r.data === 'string' ? r.data.slice(0, 4000) : '';
  if (r.status === 429 || /too many requests|stop abuse|wait few minutes/i.test(head)) {
    // Adaptive backoff: pause all net*.cc calls, doubling on repeat offences
    // up to 10 min. Resets after a clean response.
    backoffUntil = Date.now() + backoffMs;
    backoffMs = Math.min(backoffMs * 2, 600_000);
    throw new Error(`upstream_rate_limited: backing off ${Math.round(backoffMs / 1000)}s`);
  }
  backoffMs = 60_000;
  return r;
});

async function cached<T>(key: string, ttl: number, fn: () => Promise<T | null>, cacheNull = true): Promise<T | null> {
  const hit = await kv.get(key).catch(() => null);
  if (hit != null) return hit === 'null' ? null : (JSON.parse(hit) as T);
  const v = await fn();
  // Nulls are usually transient upstream failures — don't let one bad minute
  // poison the entry for the whole TTL (search results showed empty
  // year/genre/type for 30min after a single post.php hiccup).
  if (v != null || cacheNull) await kv.set(key, v == null ? 'null' : JSON.stringify(v), ttl).catch(() => {});
  return v;
}

function headers(s: Session, extra: Record<string, string> = {}): Record<string, string> {
  return {
    // Sticky UA: the session owner's real browser UA. Rotating UAs per request
    // looks like a bot to the CDN and gets segment fetches dropped mid-play.
    'User-Agent': s.userAgent || pickUA(),
    'Referer': `${s.origin}/home`,
    'Origin': s.origin,
    'Cookie': s.cookieJar,
    'X-Requested-With': 'XMLHttpRequest',
    // decompress:false on the client means compressed bodies arrive raw;
    // identity keeps JSON/HTML endpoints parseable.
    'Accept-Encoding': 'identity',
    ...extra,
  };
}

export async function search(title: string, s: Session): Promise<{ id: string; t: string }[]> {
  const key = `nm:search:${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 80)}`;
  return (await cached(key, 6 * 3600, async () => {
    const r = await apiClient.get(`${s.origin}/search.php`, {
      headers: headers(s),
      params: { s: title, t: s.epoch },
    });
    if (r.status !== 200) return null;
    return (r.data?.searchResult ?? []) as { id: string; t: string }[];
  })) ?? [];
}

export async function postMeta(id: string, s: Session): Promise<PlayMeta | null> {
  return cached(`nm:post:${id}`, 1800, async () => {
    // The frontend moved to /pv/* — try it first, then the legacy root path.
    for (const base of ['/pv/post.php', '/post.php']) {
      const r = await apiClient.get(`${s.origin}${base}`, {
        headers: headers(s),
        params: { id, t: s.epoch },
      });
      if (r.status === 200 && r.data?.status === 'y' && !r.data.error) {
        return r.data as PlayMeta;
      }
    }
    return null;
  }, false);
}

export async function mintInToken(s: Session, id: string, type: 'm' | 't'): Promise<string | null> {
  const body = new URLSearchParams({ id, t_hash: s.tHash, type }).toString();
  const r = await apiClient.post(`${s.origin}/play.php`, body, {
    headers: headers(s, { 'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8' }),
  });
  if (r.status !== 200) return null;
  const h = String(r.data?.h ?? '');
  return h.startsWith('in=') ? h.slice(3) : null;
}

// /home HTML is needed by both browseHome and discoverGateway — cache it so
// gateway discovery doesn't re-scrape the page on every play.
async function homeHtml(s: Session): Promise<string> {
  return (await cached(`nm:home:${s.origin}`, 300, async () => {
    const r = await apiClient.get(`${s.origin}/home`, { headers: headers(s) });
    return r.status === 200 ? String(r.data ?? '') : '';
  })) ?? '';
}

// Mirror gateways verified to serve the same app. net77.cc was removed — it
// now resolves but returns empty bodies for every endpoint, and its DNS
// flaps were killing whole scans before per-gateway isolation existed.
export const KNOWN_GATEWAYS: string[] = [];

export async function discoverGateway(s: Session, episodeId: string, inToken: string): Promise<string> {
  const html = await homeHtml(s);
  const hits = [...html.matchAll(/https:\/\/(net\d+\.cc)\/play\.php/gi)].map((m) => `https://${m[1]}`);
  const candidates = [...new Set([
    ...hits,
    ...KNOWN_GATEWAYS,
    ...(await import('./store.js').then((m) => m.gatewayCandidates())),
  ])];

  for (const gw of [...new Set(candidates)]) {
    if (await gatewayHealthy(s, gw, episodeId, inToken)) return gw;
  }
  return s.gateway;
}

async function gatewayHealthy(s: Session, gw: string, id: string, token: string): Promise<boolean> {
  if (!ALLOWED_HOSTS.test(new URL(gw).hostname)) return false;
  try {
    const r = await apiClient.get(`${gw}/play.php`, {
      headers: { ...headers(s), 'Referer': `${s.origin}/home` },
      params: { id, in: token },
    });
    if (r.status !== 200) return false;
    const html = String(r.data ?? '');
    return /jwplayer|\.m3u8/i.test(html) && !/just a moment/i.test(html);
  } catch {
    return false;
  }
}

export async function resolveManifestUrl(
  s: Session, gateway: string, episodeId: string, inToken: string,
): Promise<string | null> {
  const r = await apiClient.get(`${gateway}/play.php`, {
    headers: { ...headers(s), 'Referer': `${s.origin}/home` },
    params: { id: episodeId, in: inToken },
  });
  if (r.status !== 200) return null;
  const html = String(r.data ?? '');

  // The player builds: /playlist.php?id=<VideoID>&t=<data-title>&tm=<data-time>&h=<data-h>
  const attr = (n: string) =>
    html.match(new RegExp(`<body[^>]*\\b${n}="([^"]*)"`, 'i'))?.[1] ?? null;
  const time = attr('data-time');
  const h = attr('data-h');
  // data-title is empty on some titles — the site's own player passes it
  // through as `t=` regardless, so only time/h are required.
  const title = attr('data-title') ?? '';
  if (!time || !h) return null;

  const u = new URL('/playlist.php', gateway);
  u.searchParams.set('id', episodeId);
  u.searchParams.set('t', title);
  u.searchParams.set('tm', time);
  u.searchParams.set('h', h);
  return u.href;
}

// Debug: raw GET against the origin with session headers — shows real status/body.
export async function rawGet(path: string, s: Session) {
  const r = await apiClient.get(`${s.origin}${path}`, {
    headers: { ...headers(s), 'Accept-Encoding': 'identity' },
  });
  const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2);
  return { status: r.status, body: body.slice(0, 500_000) };
}

// Scrape the Netflix-style rows on /home: each card is
// <div class="slider-item ... open-modal" data-post="ID"> … data-src="poster">
// Cards carry no title (the site lazy-loads it via post.php on click), so
// callers enrich via postMeta.
export async function browseHome(s: Session) {
  const html = await homeHtml(s);
  if (!html) return [];
  const items = new Map<string, { id: string; poster: string | null }>();
  const cardRe = /<div class="slider-item[^"]*" data-post="(\d+)"([\s\S]{0,3000}?)(?=<div class="slider-item|$)/g;
  for (const m of html.matchAll(cardRe)) {
    const [, id, block] = m;
    if (items.has(id)) continue;
    const poster = block.match(/data-src="(https:[^"]+)"/)?.[1] ?? null;
    items.set(id, { id, poster });
  }
  return [...items.values()];
}

export interface HomeSection {
  name: string;
  ids: string[];
}

// /pv/homepage.php?ott=<pv|nf|lg|dp> returns the storefront's own rows:
// { slider: [...], post: [{ ids: "csv", cate: "Section name" }] }.
export async function browseSections(s: Session, ott = 'pv'): Promise<HomeSection[]> {
  const key = `nm:sections:${s.origin}:${ott}`;
  const hit = await kv.get(key).catch(() => null);
  if (hit) {
    const v = JSON.parse(hit) as HomeSection[] | null;
    if (v?.length) return v;
  }
  const r = await apiClient.get(`${s.origin}/pv/homepage.php`, {
    headers: headers(s),
    params: { ott },
  });
  if (r.status !== 200) return [];
  const rows = (r.data?.post ?? []) as { ids?: string; cate?: string }[];
  const out: HomeSection[] = [];
  for (const row of rows) {
    const ids = String(row.ids ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    if (ids.length) out.push({ name: row.cate?.trim() || 'More to watch', ids });
  }
  // Only cache non-empty results — a transient upstream failure must not
  // poison the row for the whole TTL.
  if (out.length) await kv.set(key, JSON.stringify(out), 600).catch(() => {});
  return out;
}

export interface RailItem {
  id: string; title: string; year: string;
  type: 'movie' | 'tv'; poster: string; genre?: string;
}
export interface Rails { movies: RailItem[]; series: RailItem[]; kids: RailItem[]; anime: RailItem[] }

const isAnimeG = (g: string) => /anime/i.test(g);
const isKidsG = (g: string) => /kids?|children|family|animation|cartoon/i.test(g);

// Aggregate the storefront sections into four browse rails. Enrichment is
// postMeta-per-id (cached 30min upstream-side), capped so one cold lambda
// stays inside the function timeout.
async function buildRails(s: Session): Promise<Rails> {
  const sections = await browseSections(s, 'pv');
  const ids = [...new Set(sections.flatMap((sec) => sec.ids))].slice(0, 160);
  const items: RailItem[] = [];
  const CONC = 3;
  for (let i = 0; i < ids.length; i += CONC) {
    const batch = await Promise.all(ids.slice(i, i + CONC).map(async (id): Promise<RailItem | null> => {
      const d = await postMeta(id, s).catch(() => null);
      if (!d || d.status !== 'y' || !d.title) return null;
      return {
        id, title: d.title, year: d.year ?? '',
        type: (d.type === 't' ? 'tv' : 'movie') as 'movie' | 'tv',
        poster: `https://imgcdn.kim/pv/341/${id}.jpg`,
        genre: d.genre ?? '',
      };
    }));
    items.push(...batch.filter((x): x is RailItem => !!x));
  }

  const rails: Rails = { movies: [], series: [], kids: [], anime: [] };
  for (const it of items) {
    const g = it.genre ?? '';
    if (isAnimeG(g) || (it.type === 'tv' && /animation|cartoon/i.test(g))) rails.anime.push(it);
    else if (isKidsG(g)) rails.kids.push(it);
    else if (it.type === 'movie') rails.movies.push(it);
    else rails.series.push(it);
  }
  for (const k of Object.keys(rails) as (keyof Rails)[]) rails[k] = rails[k].slice(0, 80);
  return items.length ? rails : { movies: [], series: [], kids: [], anime: [] };
}

const RAILS_TTL = 6 * 3600;
const RAILS_STALE_MS = 30 * 60_000;
let railsRefreshing = false;

// Stale-while-revalidate: the cold build scans ~160 post.php calls through a
// 400ms-serialized upstream queue (~1-2min). Serving any cached copy instantly
// and refreshing in the background is the only way the catalog stays usable —
// a 10min TTL meant users regularly ate the full cold build.
export async function catalogueRails(s: Session): Promise<Rails> {
  const key = `nm:rails:${s.origin}`;
  const hit = await kv.get(key).catch(() => null);
  if (hit) {
    try {
      const env = JSON.parse(hit) as { at?: number; rails?: Rails } | Rails;
      const rails = ('rails' in env && env.rails ? env.rails : env) as Rails;
      const at = (env as { at?: number }).at ?? 0;
      if (rails.movies?.length && Date.now() - at > RAILS_STALE_MS && !railsRefreshing) {
        railsRefreshing = true;
        void buildRails(s)
          .then((r) => { if (r.movies.length) return kv.set(key, JSON.stringify({ at: Date.now(), rails: r }), RAILS_TTL); })
          .catch(() => {})
          .finally(() => { railsRefreshing = false; });
      }
      if (rails.movies?.length) return rails;
    } catch { /* fall through to cold build */ }
  }
  const rails = await buildRails(s);
  if (rails.movies.length) await kv.set(key, JSON.stringify({ at: Date.now(), rails }), RAILS_TTL).catch(() => {});
  return rails;
}

// NetMirror-native search: search.php ids -> postMeta cards. No TMDB.
export async function catalogueSearch(q: string, s: Session): Promise<RailItem[]> {
  const key = `nm:nmsearch:${q.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 80)}`;
  const hit = await kv.get(key).catch(() => null);
  if (hit) return JSON.parse(hit) as RailItem[];
  const found = await search(q, s);
  const items = await Promise.all(found.slice(0, 18).map(async (f): Promise<RailItem | null> => {
    // post.php can come back with title:null for some ids — search.php's `t`
    // is a reliable fallback so the result isn't dropped.
    const d = await postMeta(f.id, s).catch(() => null);
    const title = d?.title ?? f.t;
    if (!title) return null;
    return {
      id: f.id, title, year: d?.year ?? '',
      type: (d?.type === 't' ? 'tv' : 'movie') as 'movie' | 'tv',
      poster: `https://imgcdn.kim/pv/341/${f.id}.jpg`,
      genre: d?.genre ?? '',
    };
  }));
  const out = items.filter((x): x is RailItem => !!x);
  // 6h like rails — search results are stable, and the cold path costs ~18
  // serialized post.php calls (~7-12s) per unique query.
  if (out.length) await kv.set(key, JSON.stringify(out), 6 * 3600).catch(() => {});
  return out;
}

// episodes.php?s=<seasonPostId>&series=<seriesId>&t=<epoch>&page=<n> returns one
// page of a season's episodes; page while nextPageShow=="1".
export async function seasonEpisodes(
  s: Session, seriesId: string, seasonId: string,
): Promise<{ id: string; t: string; s: string; ep: string }[]> {
  const key = `nm:epsx:${seriesId}:${seasonId}`;
  return (await cached(key, 3600, async () => {
    const out: { id: string; t: string; s: string; ep: string }[] = [];
    // PV-era ids live under /pv/episodes.php; legacy ids under /episodes.php.
    for (const base of ['/pv/episodes.php', '/episodes.php']) {
      out.length = 0;
      for (let page = 1; page <= 10; page++) {
        const r = await apiClient.get(`${s.origin}${base}`, {
          headers: headers(s),
          params: { s: seasonId, series: seriesId, t: s.epoch, page },
        });
        if (r.status !== 200) break;
        const eps = (r.data?.episodes ?? []) as typeof out;
        out.push(...eps.filter((e) => e?.id));
        if (String(r.data?.nextPageShow) !== '1' || !r.data?.nextPage) break;
      }
      if (out.length) break;
    }
    return out;
  })) ?? [];
}

// Diagnostic: raw fetch of the modal metadata endpoint seen in the page's inline JS.
export async function modalInfo(id: string, s: Session) {
  const r = await apiClient.get(`${s.origin}/mini-modal-info.php`, {
    headers: { ...headers(s), 'Accept-Encoding': 'identity' },
    params: { id },
  });
  const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data, null, 2);
  return { status: r.status, body };
}

export interface PlaylistTrack {
  kind?: string;
  file?: string;
  label?: string;
  language?: string;
}

export interface ResolvedPlaylist {
  url: string;
  tracks: PlaylistTrack[];
  label?: string;
  def?: boolean;
}

// playlist.php returns a JW player playlist JSON whose sources[].file are the
// real m3u8 URLs (relative to the gateway, carrying the `in` token) and whose
// tracks[] carries captions (srt) + thumbnail vtt. Each source is one quality
// (Full HD / Mid HD / Low HD) — its m3u8 is itself a master playlist.
function parsePlaylistJson(text: string, base: string): ResolvedPlaylist[] {
  if (text.includes('#EXTM3U')) return [{ url: base, tracks: [] }];

  let arr: unknown;
  try { arr = JSON.parse(text); } catch { return []; }
  const list = (Array.isArray(arr) ? arr : [arr]) as {
    sources?: { file?: string; default?: string | boolean; label?: string }[];
    tracks?: PlaylistTrack[];
  }[];

  const out: ResolvedPlaylist[] = [];
  const seen = new Set<string>();
  for (const item of list) {
    for (const src of item.sources ?? []) {
      if (!src.file) continue;
      const abs = new URL(src.file, base).href;
      if (seen.has(abs)) continue;
      seen.add(abs);
      out.push({
        url: abs,
        tracks: item.tracks ?? [],
        label: src.label,
        def: src.default === 'true' || src.default === true,
      });
    }
  }
  return out;
}

// Legacy play.php → playlist.php → /hls/<id>.m3u8 flow. The /pv/ endpoint
// can return sources whose m3u8 bodies come back empty upstream; callers
// use this as a fallback when the pv playlists prove unusable.
export async function resolveLegacyPlaylists(
  s: Session, gateway: string, episodeId: string, inToken: string,
): Promise<ResolvedPlaylist[]> {
  const plUrl = await resolveManifestUrl(s, gateway, episodeId, inToken);
  if (!plUrl) return [];

  const r = await apiClient.get(plUrl, {
    headers: { ...headers(s), 'Referer': `${s.origin}/home`, 'Accept-Encoding': 'identity' },
    responseType: 'text',
  });
  if (r.status !== 200) return [];

  return parsePlaylistJson(String(r.data ?? ''), gateway);
}

export async function resolvePlaylists(
  s: Session, gateway: string, episodeId: string, inToken: string,
): Promise<ResolvedPlaylist[]> {
  // PV-era catalogue ids are served directly by /pv/playlist.php — no play.php
  // handshake or `in` token needed. Try gateway then origin before the legacy flow.
  for (const base of [gateway, s.origin]) {
    try {
      const r = await apiClient.get(`${base}/pv/playlist.php`, {
        headers: { ...headers(s), 'Referer': `${s.origin}/home`, 'Accept-Encoding': 'identity' },
        params: { id: episodeId },
        responseType: 'text',
      });
      if (r.status === 200) {
        const out = parsePlaylistJson(String(r.data ?? ''), base);
        if (out.length) return out;
      }
    } catch { /* try next base */ }
  }

  return resolveLegacyPlaylists(s, gateway, episodeId, inToken);
}

export async function resolvePlaylist(
  s: Session, gateway: string, episodeId: string, inToken: string,
): Promise<ResolvedPlaylist | null> {
  const all = await resolvePlaylists(s, gateway, episodeId, inToken);
  return all.find((p) => p.def) ?? all[0] ?? null;
}

export async function resolveStreamManifest(
  s: Session, gateway: string, episodeId: string, inToken: string,
): Promise<string | null> {
  return (await resolvePlaylist(s, gateway, episodeId, inToken))?.url ?? null;
}

// Debug: fetch the gateway play.php page and return status + body snippet.
export async function gatewayPlayPage(
  s: Session, gateway: string, episodeId: string, inToken: string,
) {
  const r = await apiClient.get(`${gateway}/play.php`, {
    headers: { ...headers(s), 'Referer': `${s.origin}/home`, 'Accept-Encoding': 'identity' },
    params: { id: episodeId, in: inToken },
  });
  const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
  const m3u8 = [...body.matchAll(/https?:\/\/[^"'\s\\]+\.m3u8[^"'\s\\]*/gi)].map((m) => m[0]);
  const phpRefs = [...new Set([...body.matchAll(/[\w./-]+\.php[^"'\s\\]*/gi)].map((m) => m[0]))].slice(0, 30);
  const si = body.indexOf('.setup(');
  const setupCtx = si >= 0 ? body.slice(si, si + 3000) : null;
  const ctxFor = (name: string) => {
    const i = body.indexOf(name);
    return i >= 0 ? body.slice(Math.max(0, i - 120), i + 300).replace(/\s+/g, ' ') : null;
  };
  const vars = {
    VideoID: ctxFor('VideoID'), gettitle: ctxFor('gettitle'),
    t: ctxFor('var t'), hh: ctxFor('hh'),
  };
  return { status: r.status, m3u8, phpRefs, vars, setupCtx, body: body.slice(0, 120000) };
}

export async function resolveContent(
  title: string, year: number, type: 'movie' | 'tv', s: Session,
): Promise<Resolved | null> {
  const results = await search(title, s);
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  let best: { id: string; t: string } | null = null;
  let score = 0;
  for (const r of results) {
    const a = norm(r.t);
    const b = norm(title);
    const d = levenshtein(a, b) / Math.max(a.length, b.length, 1);
    if (1 - d > score) { score = 1 - d; best = r; }
  }
  if (!best || score < 0.85) return null;

  const meta = await postMeta(best.id, s);
  if (!meta || meta.type !== (type === 'movie' ? 'm' : 't')) return null;
  if (meta.year && Math.abs(Number(meta.year) - year) > 1) return null;

  return { internalId: best.id, type: meta.type };
}

export function levenshtein(a: string, b: string): number {
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

export function proxyBase(): string {
  return `${config.publicBase}/v1/proxy/netmirror`;
}
