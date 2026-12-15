import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest()!;
const H = (ref: string) => ({
  'User-Agent': s.userAgent || 'Mozilla/5.0',
  'Referer': ref, 'Origin': new URL(ref).origin,
  'Cookie': s.cookieJar, 'Accept-Encoding': 'identity',
  'X-Requested-With': 'XMLHttpRequest',
});
const id = process.argv[2] ?? '81602836';
const token = await mintInToken(s, id, 'm');
console.log('mint token tail:', token?.slice(-60));

for (const host of ['net11.cc', 'net89.cc']) {
  const base = `https://${host}`;
  const pg = await client.get(`${base}/play.php`, {
    headers: H(`${base}/home`), params: { id, in: token }, responseType: 'text', timeout: 25000,
  });
  const pb = String(pg.data ?? '');
  const hasAttrs = /data-time="\d+"/.test(pb) && /data-h="[^"]+"/.test(pb);
  console.log(`\n=== ${host} play.php ${pg.status} len=${pb.length} ssr=${hasAttrs}`);
  const attr = (n: string) => pb.match(new RegExp(`data-${n}="([^"]*)"`, 'i'))?.[1] ?? '';

  const pl = await client.get(`${base}/playlist.php`, {
    headers: H(`${base}/play.php?id=${id}`),
    params: { id, t: attr('title'), tm: attr('time'), h: attr('h') },
    responseType: 'text', timeout: 25000,
  });
  const plBody = String(pl.data ?? '');
  const srcs = [...plBody.matchAll(/"file"\s*:\s*"([^"]+)"/g)].map((m) => m[1].replace(/\\\//g, '/'));
  const inTails = [...new Set([...plBody.matchAll(/in=([a-z0-9:%]+)/gi)].map((m) => m[1].slice(-30)))];
  console.log(`playlist.php ${pl.status} len=${plBody.length} srcs=${srcs.length} in-tails=[${inTails.join(' | ')}]`);
  const files = [...new Set([...plBody.matchAll(/files\/([^/\s"']+)/g)].map((m) => m[1]))];
  console.log('files=', files.join(','));

  for (const src of srcs.slice(0, 2)) {
    if (!src.includes('/hls/')) continue;
    const u = new URL(src, `${base}/playlist.php`).href;
    try {
      const r = await client.get(u, { headers: H(`${base}/play.php?id=${id}`), responseType: 'text', timeout: 25000 });
      const b = String(r.data ?? '');
      const fs = [...new Set([...b.matchAll(/files\/([^/\s"']+)/g)].map((m) => m[1]))];
      const unknown = /in=unknown/.test(b);
      console.log(`  hls ${r.status} len=${b.length} files=[${fs}] unknownIn=${unknown}`);
    } catch (e) { console.log(`  hls ERR ${(e as Error).message}`); }
  }
}
process.exit(0);
