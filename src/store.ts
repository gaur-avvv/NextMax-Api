import { Redis } from 'ioredis';
import { config } from './config.js';
import type { Session } from './types.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Redis is an optional cache. Every op falls back to a per-process memory store
// when Redis is absent or unreachable, and auto-recovers on 'ready'.
// The memory store is mirrored to data/kv/ on disk so catalogue caches
// (rails, sections, postMeta) survive dev-server restarts instead of forcing
// a full upstream re-enrichment on every boot.
const mem = new Map<string, { v: string; exp: number }>();
const memSets = new Map<string, Set<string>>();

const KV_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data', 'kv');
const keyFile = (k: string) => join(KV_DIR, encodeURIComponent(k) + '.json');

function diskSet(k: string, e: { v: string; exp: number }) {
  try {
    mkdirSync(KV_DIR, { recursive: true });
    writeFileSync(keyFile(k), JSON.stringify(e));
  } catch {}
}
function diskDel(k: string) {
  try { rmSync(keyFile(k), { force: true }); } catch {}
}
// Restore non-expired entries on boot.
try {
  if (existsSync(KV_DIR)) {
    const now = Date.now();
    for (const f of readdirSync(KV_DIR)) {
      if (!f.endsWith('.json')) continue;
      try {
        const e = JSON.parse(readFileSync(join(KV_DIR, f), 'utf8')) as { v: string; exp: number };
        const k = decodeURIComponent(f.slice(0, -5));
        if (e?.v != null && (!e.exp || e.exp > now)) mem.set(k, e);
      } catch {}
    }
  }
} catch {}

const memGet = (k: string) => {
  const e = mem.get(k);
  if (!e) return undefined;
  if (e.exp && e.exp < Date.now()) { mem.delete(k); return undefined; }
  return e.v;
};
const memSet = (k: string, v: string, ttlSec = 0) => {
  const e = { v, exp: ttlSec ? Date.now() + ttlSec * 1000 : 0 };
  mem.set(k, e);
  diskSet(k, e);
};
const memSadd = (set: string, k: string) => {
  let s = memSets.get(set);
  if (!s) { s = new Set(); memSets.set(set, s); }
  s.add(k);
};

let redis: Redis | null = null;
let down = false;
let fails = 0;
const ok = () => { fails = 0; down = false; };
const bad = () => {
  if (++fails >= 5 && !down) {
    down = true;
    console.warn('[store] Redis unreachable — using in-memory fallback (will retry in background)');
  }
};

if (config.redisUrl) {
  const r = new Redis(config.redisUrl, {
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false, // fail fast so the memory fallback engages quickly
    lazyConnect: false,
  });
  r.on('ready', ok);
  r.on('error', bad);
  redis = r;
} else {
  down = true;
}

export const store = {
  async get(k: string): Promise<string | null> {
    if (!down && redis) {
      try { const v = await redis.get(k); ok(); return v ?? memGet(k) ?? null; } catch { bad(); }
    }
    return memGet(k) ?? null;
  },
  async set(k: string, v: string, ttlSec = 0): Promise<void> {
    memSet(k, v, ttlSec);
    if (!down && redis) {
      try { if (ttlSec) await redis.set(k, v, 'EX', ttlSec); else await redis.set(k, v); ok(); }
      catch { bad(); }
    }
  },
  async del(k: string): Promise<void> {
    mem.delete(k);
    diskDel(k);
    if (!down && redis) {
      try { await redis.del(k); ok(); } catch { bad(); }
    }
  },
  async sadd(set: string, k: string): Promise<void> {
    memSadd(set, k);
    if (!down && redis) {
      try { await redis.sadd(set, k); ok(); } catch { bad(); }
    }
  },
  async smembers(set: string): Promise<string[]> {
    if (!down && redis) {
      try { const v = await redis.smembers(set); ok(); return v; } catch { bad(); }
    }
    return [...(memSets.get(set) ?? [])];
  },
  async keys(pattern: string): Promise<string[]> {
    if (!down && redis) {
      try { const v = await redis.keys(pattern); ok(); return v; } catch { bad(); }
    }
    const prefix = pattern.replace(/\*+$/, '');
    return [...mem.keys()].filter((k) => k.startsWith(prefix)).map(([k]) => k);
  },
};

// ---- domain helpers ----

export async function getGateway(s: Session): Promise<string> {
  const cached = await store.get(`nm:gw:${s.id}`);
  if (cached) return cached;
  return s.gateway;
}

export async function saveGateway(s: Session, gw: string): Promise<void> {
  await store.set(`nm:gw:${s.id}`, gw, 600);
  await store.sadd('nm:gateways', gw);
}

export async function gatewayCandidates(): Promise<string[]> {
  return store.smembers('nm:gateways');
}

export const kv = {
  get: (k: string) => store.get(k),
  set: (k: string, v: string, ttl: number) => store.set(k, v, ttl),
};
