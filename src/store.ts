import { Redis } from 'ioredis';
import { config } from './config.js';
import type { Session } from './types.js';

export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });

// Sessions live in src/live.ts (per-process, must survive in-place jar rotation).
// Redis keeps only the TMDB->internalId map and the gateway candidate pool.

export async function getGateway(s: Session): Promise<string> {
  const cached = await redis.get(`nm:gw:${s.id}`);
  if (cached) return cached;
  return s.gateway;
}

export async function saveGateway(s: Session, gw: string): Promise<void> {
  await redis.set(`nm:gw:${s.id}`, gw, 'EX', 600);
  await redis.sadd('nm:gateways', gw);
}

export async function gatewayCandidates(): Promise<string[]> {
  return redis.smembers('nm:gateways');
}

export const kv = {
  get: (k: string) => redis.get(k),
  set: (k: string, v: string, ttl: number) => redis.set(k, v, 'EX', ttl),
};
