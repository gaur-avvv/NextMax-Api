import { latest, put } from './src/live.js';
import { throttleNet } from './src/netmirror.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const jar = s.cookieJar;
const getC = (name: string) => jar.split(';').map((p) => p.trim()).find((p) => p.startsWith(name + '='))?.split('=').slice(1).join('=') ?? '';

// rebind -> fresh t_hash
await throttleNet();
const r = await fetch(`${s.origin}/p.php`, {
  method: 'POST',
  headers: {
    'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'X-Requested-With': 'XMLHttpRequest',
    'Referer': `${s.origin}/home`,
    'User-Agent': s.userAgent || 'Mozilla/5.0',
    'Cookie': jar,
    'Accept-Encoding': 'identity',
  },
  body: `r=n&hash=${encodeURIComponent(decodeURIComponent(getC('t_hash')))}`,
});
const patch = new Map<string, string>();
for (const c of r.headers.getSetCookie()) {
  const [pair] = c.split(';');
  const i = pair.indexOf('=');
  if (i > 0) patch.set(pair.slice(0, i).trim(), pair.slice(i + 1).trim());
}
// merge into jar
const merged = new Map<string, string>();
for (const part of jar.split(';')) {
  const i = part.indexOf('=');
  if (i > 0) merged.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
}
for (const [k, v] of patch) merged.set(k, v);
const newJar = [...merged].map(([k, v]) => `${k}=${v}`).join('; ');
s.cookieJar = newJar;
s.tHash = merged.get('t_hash') ?? s.tHash;
s.tHashP = merged.get('t_hash_p') ?? s.tHashP;
put(s);
console.log('new t_hash:', decodeURIComponent(s.tHash));

// retry chain for 81602836
const H = { 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': 'https://net89.cc/', 'Origin': 'https://net89.cc', 'Cookie': newJar, 'Accept-Encoding': 'identity' };
const token = await mintInToken(s, '81602836', 'm');
console.log('minted:', token?.slice(-40));
const pg = await client.get('https://net89.cc/play.php', { headers: { ...H, Referer: `${s.origin}/home` }, params: { id: '81602836', in: token }, responseType: 'text', timeout: 25000 });
const pb = String(pg.data ?? '');
const attr = (n: string) => pb.match(new RegExp(`data-${n}="([^"]*)"`, 'i'))?.[1] ?? '';
const pl = await client.get('https://net89.cc/playlist.php', { headers: H, params: { id: '81602836', t: attr('title'), tm: attr('time'), h: attr('h') }, responseType: 'text', timeout: 25000 });
const plBody = String(pl.data ?? '');
const tails = [...new Set([...plBody.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-30)))];
console.log('playlist in-tails:', tails);
const src = [...plBody.matchAll(/"file"\s*:\s*"([^"]+)"/g)][0]?.[1]?.replace(/\\\//g, '/');
if (src) {
  const u = new URL(src, 'https://net89.cc/playlist.php').href;
  const mr = await client.get(u, { headers: H, responseType: 'text', timeout: 25000 });
  const files = [...new Set([...String(mr.data ?? '').matchAll(/files\/(\d+)\//g)].map((m) => m[1]))];
  console.log(`/hls/ -> ${mr.status} files=[${files}]`);
}
process.exit(0);
