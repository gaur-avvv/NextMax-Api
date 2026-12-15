import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const ep = '81602836';
const token = await mintInToken(s, ep, 'm');
const H = (origin: string, ref: string) => ({ 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': ref, 'Origin': origin, 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' });

for (const gw of ['https://net11.cc', 'https://net89.cc', 'https://net77.cc']) {
  // play.php GET on this host
  const pg = await client.get(`${gw}/play.php`, { headers: H(gw, `${s.origin}/home`), params: { id: ep, in: token }, responseType: 'text', timeout: 25000 });
  const pb = String(pg.data ?? '');
  const ssr = /data-time="\d+"/.test(pb);
  const attr = (n: string) => pb.match(new RegExp(`data-${n}="([^"]*)"`, 'i'))?.[1] ?? '';
  // playlist.php on same host
  const pl = await client.get(`${gw}/playlist.php`, { headers: H(gw, `${gw}/`), params: { id: ep, t: attr('title'), tm: attr('time'), h: attr('h') }, responseType: 'text', timeout: 25000 });
  const plBody = String(pl.data ?? '');
  const tails = [...new Set([...plBody.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-25)))];
  const src = [...plBody.matchAll(/"file"\s*:\s*"([^"]+)"/g)][0]?.[1]?.replace(/\\\//g, '/');
  let flavor = '';
  if (src) {
    const u = new URL(src, `${gw}/playlist.php`).href;
    const mr = await client.get(u, { headers: H(gw, `${gw}/`), responseType: 'text', timeout: 25000 });
    const files = [...new Set([...String(mr.data ?? '').matchAll(/files\/(\d+)\//g)].map((m) => m[1]))];
    flavor = `hls ${mr.status} files=[${files}]`;
  }
  console.log(`${gw}: play ${pg.status} ssr=${ssr} | pl ${pl.status} len=${plBody.length} tails=[${tails.join('|')}] | ${flavor}`);
}
process.exit(0);
