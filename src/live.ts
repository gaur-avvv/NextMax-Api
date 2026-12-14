import type { Session } from './types.js';
import { store } from './store.js';
import { throttleNet } from './netmirror.js';
import { pickUA } from './uas.js';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// Per-process primary store. data/sessions.json is a local fallback and Redis a
// write-through backup, so sessions survive dev-server restarts; the jar still
// rotates in place on the live object.
const live = new Map<string, Session>();
const RKEY = (id: string) => `nm:live:${id}`;
const DATA_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'data');
const SESSION_FILE = join(DATA_DIR, 'sessions.json');

function persist() {
  try {
    mkdirSync(DATA_DIR, { recursive: true });
    writeFileSync(SESSION_FILE, JSON.stringify([...live.values()]));
  } catch {}
}

export const put = (s: Session) => {
  live.set(s.id, s);
  persist();
  void store.set(RKEY(s.id), JSON.stringify(s), 12 * 3600).catch(() => {});
};
export const get = (id: string) => {
  const s = live.get(id);
  if (s) s.mintedAt = Date.now(); // last-seen; keeps active sessions alive
  return s;
};
export const drop = (id: string) => {
  live.delete(id);
  persist();
  void store.del(RKEY(id)).catch(() => {});
};

// Restore persisted sessions on boot: local file first, then the Redis backup
// (best-effort; both may be absent).
try {
  if (existsSync(SESSION_FILE)) {
    for (const s of JSON.parse(readFileSync(SESSION_FILE, 'utf8')) as Session[]) {
      if (s?.id && s.cookieJar) live.set(s.id, s);
    }
  }
} catch {}
void (async () => {
  try {
    const keys = await store.keys('nm:live:*');
    for (const k of keys) {
      const raw = await store.get(k);
      if (!raw) continue;
      const s = JSON.parse(raw) as Session;
      if (s?.id && s.cookieJar) live.set(s.id, s);
    }
  } catch {}
})();

// Resolve the session for a verified token: prefer the live (possibly rotated)
// instance, fall back to the snapshot embedded in the token for serverless.
export function forClaims(c: { sid: string; s?: Session }): Session | undefined {
  return get(c.sid) ?? c.s;
}

export const latest = (): Session | undefined => {
  let best: Session | undefined;
  for (const s of live.values()) if (!best || s.mintedAt > best.mintedAt) best = s;
  return best;
};

function mergeCookies(jar: string, patch: Record<string, string>): string {
  const map = new Map<string, string>();
  for (const part of jar.split(';')) {
    const [k, ...rest] = part.trim().split('=');
    if (k) map.set(k, rest.join('='));
  }
  for (const [k, v] of Object.entries(patch)) map.set(k, v);
  return [...map].map(([k, v]) => `${k}=${v}`).join('; ');
}

// Rotates t_hash/t_hash_p via p.php from the server's own egress IP, then swaps
// the jar in place. Older tokens still resolve because they only carry the sid.
export async function refreshSession(s: Session): Promise<Session> {
  await throttleNet();
  const r = await fetch(`${s.origin}/p.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': `${s.origin}/home`,
      'User-Agent': s.userAgent || pickUA(),
      'Cookie': s.cookieJar,
    },
    // Site JS posts {hash: t_hash} to rotate; r=n kept as fallback param.
    body: `r=n&hash=${encodeURIComponent(s.tHash)}`,
  });

  const patch: Record<string, string> = {};
  for (const c of r.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i < 0) continue;
    const name = pair.slice(0, i).trim();
    const value = pair.slice(i + 1).trim();
    if (name === 't_hash') { s.tHash = value; patch.t_hash = value; }
    if (name === 't_hash_p') { s.tHashP = value; patch.t_hash_p = value; }
  }
  if (Object.keys(patch).length) s.cookieJar = mergeCookies(s.cookieJar, patch);
  s.mintedAt = Date.now();
  put(s);
  return s;
}

setInterval(() => {
  const cutoff = Date.now() - 12 * 60 * 60_000;
  for (const [id, s] of live) if (s.mintedAt < cutoff) drop(id);
}, 5 * 60_000).unref();
