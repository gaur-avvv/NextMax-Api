import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const ep = '81602836';
const token = await mintInToken(s, ep, 'm');
const H = { 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': 'https://net89.cc/', 'Origin': 'https://net89.cc', 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' };

const variants: [string, Record<string, string>][] = [
  ['site-exact', { id: ep, t: 'Dune: Part Two', tm: String(Math.floor(Date.now() / 1000)), h: token! }],
  ['with-type-m', { id: ep, t: 'Dune: Part Two', tm: String(Math.floor(Date.now() / 1000)), h: token!, type: 'm' }],
  ['with-q', { id: ep, t: 'Dune: Part Two', tm: String(Math.floor(Date.now() / 1000)), h: token!, q: '720p' }],
  ['in-param', { id: ep, in: token! }],
  ['h-only', { id: ep, h: token! }],
];

for (const [name, params] of variants) {
  const r = await client.get('https://net89.cc/playlist.php', { headers: H, params, responseType: 'text', timeout: 25000 });
  const b = String(r.data ?? '');
  const tails = [...new Set([...b.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-20)))];
  console.log(`${name}: ${r.status} len=${b.length} tails=[${tails.join(' | ')}]`);
}
process.exit(0);
