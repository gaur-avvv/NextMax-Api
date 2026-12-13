import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Session } from './types.js';

const KEY = Buffer.from(process.env.PROXY_TOKEN_KEY!, 'hex'); // 32 bytes: openssl rand -hex 32
// Segment/manifest URLs embed this token for the whole playback, so it must
// outlive any feature-length stream — 15min used to kill playback mid-film.
const TTL_MS = 24 * 60 * 60_000;

// `s` carries a session snapshot so tokens stay valid on serverless deploys
// where the in-memory session map isn't shared between instances.
export interface Claims { sid: string; exp: number; s?: Session }

const hmac = (s: string) => createHmac('sha256', KEY).update(s).digest('base64url');

export function mintToken(sid: string, session?: Session): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ sid, exp: Date.now() + TTL_MS, ...(session ? { s: session } : {}) })),
    cipher.final(),
  ]);
  const payload = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url');
  return `${payload}.${hmac(payload)}`;
}

export function verifyToken(token: string): Claims | null {
  const [payload, sig] = token.split('.');
  if (!payload || !sig) return null;

  const a = Buffer.from(hmac(payload));
  const b = Buffer.from(sig);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;

  const raw = Buffer.from(payload, 'base64url');
  try {
    const d = createDecipheriv('aes-256-gcm', KEY, raw.subarray(0, 12));
    d.setAuthTag(raw.subarray(12, 28));
    const claims = JSON.parse(
      Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString(),
    ) as Claims;
    return claims.exp > Date.now() ? claims : null;
  } catch {
    return null;
  }
}
