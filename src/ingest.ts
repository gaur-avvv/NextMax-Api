import { Router } from 'express';
import { randomBytes } from 'node:crypto';
import { mintToken } from './token.js';
import { get as liveGet, put } from './live.js';
import { throttleNet } from './netmirror.js';
import type { Session } from './types.js';

export const ingest = Router();

const ALLOW = /^(https:\/\/net\d+\.cc|https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?)$/;
const REQUIRED = ['user_token', 't_hash', 't_hash_p'];

ingest.use((req, res, next) => {
  const origin = req.headers.origin ?? '';
  if (ALLOW.test(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

function parseJar(raw: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    if (k) out[k] = part.slice(i + 1).trim();
  }
  return out;
}

// Re-mint from the adapter's own egress so the hash binds to the proxy, not the browser.
async function rebind(origin: string, jar: string, ua: string) {
  await throttleNet();
  const r = await fetch(`${origin}/p.php`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      'Referer': `${origin}/home`,
      'User-Agent': ua,
      'Cookie': jar,
    },
    body: `r=n&hash=${encodeURIComponent(parseJar(jar).t_hash ?? '')}`,
  });
  if (r.status !== 200) return null;

  const patch: Record<string, string> = {};
  for (const c of r.headers.getSetCookie()) {
    const [pair] = c.split(';');
    const i = pair.indexOf('=');
    if (i > 0) patch[pair.slice(0, i).trim()] = pair.slice(i + 1).trim();
  }
  return patch;
}

ingest.post('/v1/session/ingest', async (req, res) => {
  const { jar: rawJar, ua, origin, gateway, probeId, epoch, sid } = req.body ?? {};
  if (typeof rawJar !== 'string' || !rawJar) {
    return res.status(400).json({ error: 'jar_required' });
  }
  if (typeof ua !== 'string' || !ua) {
    return res.status(400).json({ error: 'ua_required' });
  }

  const parsed = parseJar(rawJar);
  const missing = REQUIRED.filter((k) => !parsed[k]);
  if (missing.length) {
    return res.status(422).json({ error: 'cookies_missing', missing });
  }

  const siteOrigin = typeof origin === 'string' && /^https:\/\/net\d+\.cc$/.test(origin)
    ? origin
    : 'https://net11.cc';

  let jar = rawJar;
  let boundTo: 'server' | 'client' = 'client';

  const patch = await rebind(siteOrigin, jar, ua).catch(() => null);
  if (patch && Object.keys(patch).length) {
    const merged = new Map(Object.entries(parsed));
    for (const [k, v] of Object.entries(patch)) merged.set(k, v);
    jar = [...merged].map(([k, v]) => `${k}=${v}`).join('; ');
    boundTo = 'server';
  }

  const merged = parseJar(jar);

  // Continuous capture: if the caller sends back a sid we minted earlier, rotate
  // the jar in place. Tokens already held by the player carry only the sid, so
  // they keep resolving against the fresh cookies.
  const existing = typeof sid === 'string' && /^[a-z0-9]+$/i.test(sid) ? liveGet(sid) : undefined;
  let session: Session;
  if (existing) {
    existing.origin = siteOrigin;
    existing.gateway = typeof gateway === 'string' && /^https:\/\/net\d+\.cc$/.test(gateway)
      ? gateway
      : existing.gateway || siteOrigin;
    existing.cookieJar = jar;
    existing.userAgent = ua;
    existing.tHash = merged.t_hash ?? '';
    existing.tHashP = merged.t_hash_p ?? '';
    existing.epoch = typeof epoch === 'string' && /^\d{10}$/.test(epoch)
      ? epoch
      : existing.epoch;
    existing.mintedAt = Date.now();
    session = existing;
  } else {
    session = {
      id: randomBytes(8).toString('hex'),
      origin: siteOrigin,
      gateway: typeof gateway === 'string' && /^https:\/\/net\d+\.cc$/.test(gateway)
        ? gateway
        : siteOrigin,
      cookieJar: jar,
      userAgent: ua,
      tHash: merged.t_hash ?? '',
      tHashP: merged.t_hash_p ?? '',
      epoch: typeof epoch === 'string' && /^\d{10}$/.test(epoch)
        ? epoch
        : String(Math.floor(Date.now() / 1000)),
      probeId: typeof probeId === 'string' && /^\d+$/.test(probeId) ? probeId : '81696435',
      mintedAt: Date.now(),
    };
  }

  put(session);

  res.json({
    id: session.id,
    token: mintToken(session.id, session),
    boundTo,
    gateway: session.gateway,
    probeId: session.probeId,
    note: boundTo === 'client'
      ? 'rebind failed — session is still bound to your browser IP'
      : undefined,
  });
});
