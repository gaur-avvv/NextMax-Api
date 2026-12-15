import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const H = { 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': 'https://net89.cc/', 'Origin': 'https://net89.cc', 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' };
const ep = process.argv[2] ?? '81199139';
const token = await mintInToken(s, ep, 'm');
console.log('minted:', token);

// A: playlist.php with minted token as h, tm=now — no play.php GET needed
for (const [name, params] of [
  ['minted-h+now', { id: ep, t: '', tm: String(Math.floor(Date.now() / 1000)), h: token! }],
  ['minted-h+no-tm', { id: ep, t: '', h: token! }],
] as const) {
  const r = await client.get('https://net89.cc/playlist.php', { headers: H, params, responseType: 'text', timeout: 25000 });
  const b = String(r.data ?? '');
  const ins = [...new Set([...b.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-30)))];
  console.log(`${name}: ${r.status} len=${b.length} in-tail=[${ins.join(' | ')}]`);
  console.log('  head:', b.slice(0, 220).replace(/\n/g, ' '));
}
process.exit(0);
