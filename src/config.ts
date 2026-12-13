import 'dotenv/config';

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

export const TTL = {
  session: 60 * 30,
  gateway: 60 * 10,
  mapHit: 30 * 86_400,
  mapMiss: 6 * 3600,
};

export const ALLOWED_HOSTS = /(^|\.)(net\d+\.cc|cloudfront\.net|imgcdn\.kim|freecdn\d*\.top|subscdn\.top|nfmirrorcdn\.top)$/i;
