import { latest } from './src/live.js';
import { client } from './src/netmirror.js';

const s = latest()!;
const H = {
  'User-Agent': s.userAgent || 'Mozilla/5.0',
  'Referer': `${s.origin}/home`, 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity',
};

for (const id of process.argv.slice(2)) {
  for (const base of ['https://net89.cc', 'https://net11.cc']) {
    try {
      const r = await client.get(`${base}/pv/playlist.php`, {
        headers: H, params: { id }, responseType: 'text', timeout: 20000,
      });
      const b = String(r.data ?? '');
      const files = [...new Set([...b.matchAll(/files\/([^/\s"'?]+)/g)].map((m) => m[1]))];
      const srcs = (b.match(/"file"\s*:/g) ?? []).length;
      const head = b.slice(0, 120).replace(/\n/g, ' ');
      console.log(`${id} @ ${base}: ${r.status} len=${b.length} srcs=${srcs} files=[${files.slice(0, 6)}]`);
      if (b.length < 400) console.log(`   body: ${head}`);
    } catch (e) { console.log(`${id} @ ${base}: ERR ${(e as Error).message}`); }
  }
}
process.exit(0);
