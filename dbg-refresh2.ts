import { latest, put } from './src/live.js';
import { refreshSession } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest()!;
console.log('before:', s.cookieJar.slice(0, 200));

await refreshSession(s);
console.log('after :', s.cookieJar.slice(0, 200));

const token = await mintInToken(s, '81602836', 'm');
const pg = await client.get('https://net89.cc/play.php', {
  headers: {
    'User-Agent': s.userAgent || 'Mozilla/5.0',
    'Referer': 'https://net89.cc/home', 'Cookie': s.cookieJar,
    'Accept-Encoding': 'identity',
  },
  params: { id: '81602836', in: token }, responseType: 'text', timeout: 25000,
});
const pb = String(pg.data ?? '');
console.log(`play.php ${pg.status} len=${pb.length} ssr=${/data-time="\d+"/.test(pb)}`);
if (pg.status !== 200) console.log(pb.slice(0, 200));
process.exit(0);
