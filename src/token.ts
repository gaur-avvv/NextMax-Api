import { createCipheriv, createDecipheriv, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const KEY = Buffer.from(process.env.PROXY_TOKEN_KEY!, 'hex'); // 32 bytes: openssl rand -hex 32
const TTL_MS = 15 * 60_000;

export interface Claims { sid: string; exp: number }

const hmac = (s: string) => createHmac('sha256', KEY).update(s).digest('base64url');

export function mintToken(sid: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', KEY, iv);
  const body = Buffer.concat([
    cipher.update(JSON.stringify({ sid, exp: Date.now() + TTL_MS })),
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
