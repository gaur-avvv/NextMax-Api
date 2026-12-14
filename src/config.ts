import 'dotenv/config';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  publicBase: (process.env.PUBLIC_BASE
    ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000')
  ).replace(/\/$/, ''),
  // No Redis on serverless unless explicitly configured — the memory fallback
  // plus session snapshots embedded in stream tokens keep playback working.
  redisUrl: process.env.REDIS_URL ?? (process.env.VERCEL ? '' : 'redis://127.0.0.1:6379'),
  tmdbKey: process.env.TMDB_API_KEY ?? '',
  origin: (process.env.NM_ORIGIN ?? 'https://net11.cc').replace(/\/$/, ''),
  userAgent: process.env.NM_USER_AGENT
    ?? 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 60_000),
};

// Segment disk cache — point SEG_CACHE_DIR at a big HDD (e.g. H:\NextMaxCache)
// so whole films can be cached; the system drive only has ~12GB free.
export const SEG_CACHE_DIR = resolve(process.env.SEG_CACHE_DIR ?? './data/segcache');
mkdirSync(SEG_CACHE_DIR, { recursive: true });

// 'window' = stay ~PREFETCH_WINDOW segments ahead of the playhead;
// 'whole'  = download the entire title in the background once playback starts.
export const PREFETCH_MODE = (process.env.PREFETCH_MODE ?? 'window') as 'window' | 'whole';
export const PREFETCH_WINDOW = Number(process.env.PREFETCH_WINDOW ?? 150);
export const PREFETCH_CONCURRENCY = Number(process.env.PREFETCH_CONCURRENCY ?? 3);
export const CACHE_MAX_BYTES = Number(process.env.CACHE_MAX_BYTES ?? 200 * 1024 ** 3);
export const PREFETCH_IDLE_MS = Number(process.env.PREFETCH_IDLE_MS ?? 90_000);

export const TTL = {
  session: 60 * 30,
  gateway: 60 * 10,
  mapHit: 30 * 86_400,
  mapMiss: 6 * 3600,
};

export const ALLOWED_HOSTS = /(^|\.)(net\d+\.cc|cloudfront\.net|imgcdn\.kim|freecdn\d*\.top|subscdn\.top|nfmirrorcdn\.top)$/i;
