import axios from 'axios';
import { config } from './config.js';
import { kv } from './store.js';

const api = axios.create({ baseURL: 'https://api.themoviedb.org/3', timeout: 10_000 });

// TMDB metadata/catalog data is effectively static — cache aggressively so
// rails, search, and title resolution don't re-hit the API per request.
async function cached<T>(key: string, ttl: number, fn: () => Promise<T>): Promise<T> {
  const hit = await kv.get(key).catch(() => null);
  if (hit != null) {
    try { return JSON.parse(hit) as T; } catch { /* fall through to refetch */ }
  }
  const v = await fn();
  await kv.set(key, JSON.stringify(v), ttl).catch(() => {});
  return v;
}

// Node's global agent reuses keep-alive sockets; when the peer closes an idle
// connection first, the reused socket fails with ECONNRESET. Retry safe
// methods once on transient socket errors.
const RETRYABLE = new Set(['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'ERR_SOCKET_CLOSED']);
api.interceptors.response.use(undefined, async (err) => {
  const cfg = err.config as (typeof err.config & { __retried?: boolean }) | undefined;
  if (!cfg || cfg.__retried || !RETRYABLE.has(String(err.code)) ||
      (cfg.method ?? 'get').toLowerCase() !== 'get') throw err;
  cfg.__retried = true;
  await new Promise((r) => setTimeout(r, 200 + Math.random() * 300));
  return api.request(cfg);
});

export async function tmdbMeta(
  type: 'movie' | 'tv', id: number,
): Promise<{ title: string; year: number } | null> {
  return cached(`tmdb:meta:${type}:${id}`, 86400, async () => {
    const path = type === 'movie' ? `/movie/${id}` : `/tv/${id}`;
    const r = await api.get(path, { params: { api_key: config.tmdbKey } });
    if (r.status !== 200) return null;

    const title = type === 'movie' ? r.data.title : r.data.name;
    const date = type === 'movie' ? r.data.release_date : r.data.first_air_date;
    if (!title || !date) return null;

    return { title, year: Number(String(date).slice(0, 4)) };
  });
}

export interface SearchHit {
  type: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  year: number | null;
  poster: string | null;
}

export async function tmdbSearch(q: string): Promise<SearchHit[]> {
  const key = `tmdb:search:${q.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 80)}`;
  return cached(key, 600, async () => {
    const r = await api.get('/search/multi', {
      params: { api_key: config.tmdbKey, query: q, include_adult: 'false' },
    });
    if (r.status !== 200) return [];
    return (r.data.results ?? [])
    .filter((x: { media_type?: string }) => x.media_type === 'movie' || x.media_type === 'tv')
    .slice(0, 20)
    .map((x: {
      id: number; media_type: string; title?: string; name?: string;
      release_date?: string; first_air_date?: string; poster_path?: string | null;
    }) => ({
      type: x.media_type as 'movie' | 'tv',
      tmdbId: x.id,
      title: x.title ?? x.name ?? '',
      year: Number(String(x.release_date ?? x.first_air_date ?? '').slice(0, 4)) || null,
      poster: x.poster_path ? `https://image.tmdb.org/t/p/w185${x.poster_path}` : null,
    }));
  });
}

function mapHit(x: {
  id: number; media_type?: string; title?: string; name?: string;
  release_date?: string; first_air_date?: string; poster_path?: string | null;
}): SearchHit | null {
  if (x.media_type !== 'movie' && x.media_type !== 'tv') return null;
  return {
    type: x.media_type,
    tmdbId: x.id,
    title: x.title ?? x.name ?? '',
    year: Number(String(x.release_date ?? x.first_air_date ?? '').slice(0, 4)) || null,
    poster: x.poster_path ? `https://image.tmdb.org/t/p/w185${x.poster_path}` : null,
  };
}

export async function tmdbTrending(kind: 'all' | 'movie' | 'tv' = 'all', page = 1): Promise<SearchHit[]> {
  return cached(`tmdb:trend:${kind}:${page}`, 1800, async () => {
    const r = await api.get(`/trending/${kind}/week`, { params: { api_key: config.tmdbKey, page } });
    if (r.status !== 200) return [];
    const out: SearchHit[] = [];
    for (const x of r.data.results ?? []) {
      const h = mapHit(x as Parameters<typeof mapHit>[0]);
      if (h) out.push(h);
    }
    return out;
  });
}

// Catalog rails via TMDB discover. Each spec is one region-filtered query;
// 'both regions' providers list one spec per region and results are merged.
interface CatalogSpec {
  providers?: string;  // with_watch_providers ids
  region?: string;     // watch_region (US / IN)
  networks?: string;   // with_networks ids
  companies?: string;  // with_companies ids
}

const CATALOGS: Record<string, { movie: CatalogSpec[]; tv: CatalogSpec[] }> = {
  netflix: {
    movie: [{ providers: '8', region: 'US' }],
    tv: [{ networks: '213' }],
  },
  prime: {
    movie: [
      { providers: '9|10', region: 'US' },
      { providers: '119', region: 'IN' },
    ],
    tv: [
      { providers: '9|10', region: 'US' },
      { providers: '119', region: 'IN' },
    ],
  },
  hotstar: {
    movie: [{ providers: '2336', region: 'IN' }],
    tv: [{ providers: '2336', region: 'IN' }],
  },
  lionsgate: {
    movie: [{ companies: '1632|216653|28523' }],
    tv: [{ companies: '1632|216653|28523' }],
  },
};

// Match a catalogue title to TMDB for canonical metadata/poster. Returns null
// when nothing is close enough — callers fall back to direct catalogue data.
export async function tmdbMatch(
  title: string, year: string | number | null, type: 'movie' | 'tv',
): Promise<SearchHit | null> {
  const mkey = `tmdb:match:${type}:${title.toLowerCase().replace(/[^a-z0-9]+/g, '_').slice(0, 80)}:${Number(year) || 0}`;
  return cached(mkey, 604800, async () => {
  const params: Record<string, string | number> = {
    api_key: config.tmdbKey,
    query: title,
    language: 'en-US',
    include_adult: 'false',
    page: 1,
  };
  const y = Number(year);
  if (y) params[type === 'movie' ? 'year' : 'first_air_date_year'] = y;
  const r = await api.get(type === 'movie' ? '/search/movie' : '/search/tv', { params });
  if (r.status !== 200) return null;

  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
  const a = norm(title);
  let best: SearchHit | null = null;
  let bs = 0;
  for (const x of (r.data.results ?? []).slice(0, 5) as Parameters<typeof mapHit>[0][]) {
    const h = mapHit({ ...x, media_type: type });
    if (!h?.title) continue;
    if (y && h.year && Math.abs(h.year - y) > 1) continue;
    const b = norm(h.title);
    let sim = a === b ? 1 : a.includes(b) || b.includes(a) ? 0.9 : 0;
    if (!sim) {
      let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
      for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        for (let j = 1; j <= b.length; j++) {
          cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        }
        prev = cur;
      }
      sim = 1 - prev[b.length] / Math.max(a.length, b.length, 1);
    }
    if (sim > bs) { bs = sim; best = h; }
  }
  return bs >= 0.8 ? best : null;
  });
}

export async function tmdbCatalog(
  provider: string, kind: 'movie' | 'tv', page = 1,
): Promise<{ results: SearchHit[]; total: number }> {
  return cached(`tmdb:cat:${provider}:${kind}:${page}`, 3600, () => tmdbCatalogInner(provider, kind, page));
}

async function tmdbCatalogInner(
  provider: string, kind: 'movie' | 'tv', page: number,
): Promise<{ results: SearchHit[]; total: number }> {
  const specs = CATALOGS[provider]?.[kind] ?? [];
  const merged = new Map<string, SearchHit>();
  let total = 0;
  await Promise.all(specs.map(async (s) => {
    const params: Record<string, string | number> = {
      api_key: config.tmdbKey,
      sort_by: 'popularity.desc',
      language: 'en-US',
      page,
    };
    if (s.providers) { params.with_watch_providers = s.providers; params.watch_region = s.region ?? 'US'; }
    if (s.networks) params.with_networks = s.networks;
    if (s.companies) params.with_companies = s.companies;
    const r = await api.get(kind === 'movie' ? '/discover/movie' : '/discover/tv', { params });
    if (r.status !== 200) return;
    total += r.data.total_results ?? 0;
    for (const x of r.data.results ?? []) {
      const h = mapHit({ ...(x as object), media_type: kind } as Parameters<typeof mapHit>[0]);
      if (h) merged.set(`${h.type}:${h.tmdbId}`, h);
    }
  }));
  return { results: [...merged.values()].slice(0, 20), total };
}

// Netflix catalog via TMDB: movies use watch-provider 8 (Netflix, US region),
// series use network 213 (Netflix originals).
export async function tmdbNetflix(kind: 'movie' | 'tv', page = 1): Promise<{ results: SearchHit[]; total: number }> {
  return cached(`tmdb:netflix:${kind}:${page}`, 3600, () => tmdbNetflixInner(kind, page));
}

async function tmdbNetflixInner(kind: 'movie' | 'tv', page: number): Promise<{ results: SearchHit[]; total: number }> {
  const params: Record<string, string | number> = {
    api_key: config.tmdbKey,
    sort_by: 'popularity.desc',
    language: 'en-US',
    page,
  };
  if (kind === 'movie') {
    params.with_watch_providers = 8;
    params.watch_region = 'US';
  } else {
    params.with_networks = 213;
  }
  const r = await api.get(kind === 'movie' ? '/discover/movie' : '/discover/tv', { params });
  if (r.status !== 200) return { results: [], total: 0 };
  const results: SearchHit[] = [];
  for (const x of r.data.results ?? []) {
    const h = mapHit({ ...(x as object), media_type: kind } as Parameters<typeof mapHit>[0]);
    if (h) results.push(h);
  }
  return { results, total: r.data.total_results ?? 0 };
}
