import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const H = { 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': 'https://net89.cc/', 'Origin': 'https://net89.cc', 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' };
const ep = process.argv[2] ?? '81199139';
const token = await mintInToken(s, ep, 'm');

// 1. play.php GET — check SSR vs shell
const pg = await client.get('https://net89.cc/play.php', {
  headers: { ...H, Referer: `${s.origin}/home` },
  params: { id: ep, in: token }, responseType: 'text', timeout: 25000,
});
const pb = String(pg.data ?? '');
const hasAttrs = /data-time="\d+"/.test(pb) && /data-h="[^"]+"/.test(pb);
console.log(`play.php ${pg.status} len=${pb.length} ssr=${hasAttrs}`);
const attr = (n: string) => pb.match(new RegExp(`data-${n}="([^"]*)"`, 'i'))?.[1] ?? '';

// 2. playlist.php with the site's exact params
const pl = await client.get('https://net89.cc/playlist.php', {
  headers: H,
  params: { id: ep, t: attr('title'), tm: attr('time'), h: attr('h') }, responseType: 'text', timeout: 25000,
});
const plBody = String(pl.data ?? '');
const srcs = [...plBody.matchAll(/"file"\s*:\s*"([^"]+)"/g)].map((m) => m[1].replace(/\\\//g, '/'));
const inTails = [...new Set([...plBody.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-40)))];
console.log(`playlist.php ${pl.status} len=${plBody.length} in-tails=[${inTails.join(' | ')}]`);

// 3. fetch each /hls/ source, classify flavor
for (const src of srcs.slice(0, 3)) {
  if (!src.includes('/hls/')) continue;
  const u = new URL(src, 'https://net89.cc/playlist.php').href;
  const r = await client.get(u, { headers: H, responseType: 'text', timeout: 25000 });
  const b = String(r.data ?? '');
  const files = [...new Set([...b.matchAll(/files\/(\d+)\//g)].map((m) => m[1]))];
  console.log(`  ${u.slice(0, 100)} -> ${r.status} len=${b.length} files=[${files}]`);
}
process.exit(0);
