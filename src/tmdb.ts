import axios from 'axios';
import { config } from './config.js';

const api = axios.create({ baseURL: 'https://api.themoviedb.org/3', timeout: 10_000 });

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
  const path = type === 'movie' ? `/movie/${id}` : `/tv/${id}`;
  const r = await api.get(path, { params: { api_key: config.tmdbKey } });
  if (r.status !== 200) return null;

  const title = type === 'movie' ? r.data.title : r.data.name;
  const date = type === 'movie' ? r.data.release_date : r.data.first_air_date;
  if (!title || !date) return null;

  return { title, year: Number(String(date).slice(0, 4)) };
}

export interface SearchHit {
  type: 'movie' | 'tv';
  tmdbId: number;
  title: string;
  year: number | null;
  poster: string | null;
}

export async function tmdbSearch(q: string): Promise<SearchHit[]> {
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

export async function tmdbTrending(kind: 'all' | 'movie' | 'tv' = 'all'): Promise<SearchHit[]> {  const r = await api.get(`/trending/${kind}/week`, { params: { api_key: config.tmdbKey } });
  if (r.status !== 200) return [];
  const out: SearchHit[] = [];
  for (const x of r.data.results ?? []) {
    const h = mapHit(x as Parameters<typeof mapHit>[0]);
    if (h) out.push(h);
    if (out.length >= 40) break;
  }
  return out;
}

// Netflix catalog via TMDB: movies use watch-provider 8 (Netflix, US region),
// series use network 213 (Netflix originals).
export async function tmdbNetflix(kind: 'movie' | 'tv', page = 1): Promise<{ results: SearchHit[]; total: number }> {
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
