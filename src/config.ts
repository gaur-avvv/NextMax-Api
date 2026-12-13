import 'dotenv/config';

function req(name: string): string {
  const v = process.env[name];
  if (!v) throw new Error(`missing env ${name}`);
  return v;
}

export const config = {
  port: Number(process.env.PORT ?? 3000),
  publicBase: (process.env.PUBLIC_BASE ?? 'http://localhost:3000').replace(/\/$/, ''),
  redisUrl: process.env.REDIS_URL ?? 'redis://127.0.0.1:6379',
  tmdbKey: process.env.TMDB_API_KEY ?? '',
  origin: (process.env.NM_ORIGIN ?? 'https://net11.cc').replace(/\/$/, ''),
  userAgent: req('NM_USER_AGENT'),
  heartbeatMs: Number(process.env.HEARTBEAT_MS ?? 60_000),
};

export const TTL = {
  session: 60 * 30,
  gateway: 60 * 10,
  mapHit: 30 * 86_400,
  mapMiss: 6 * 3600,
};

export const ALLOWED_HOSTS = /(^|\.)(net\d+\.cc|cloudfront\.net|imgcdn\.kim|freecdn\d*\.top|subscdn\.top|nfmirrorcdn\.top)$/i;
