import { latest } from './src/live.js';
import { throttleNet } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const jar = s.cookieJar;
const tHash = jar.split(';').map((p) => p.trim()).find((p) => p.startsWith('t_hash='))?.split('=').slice(1).join('=') ?? '';
console.log('t_hash:', decodeURIComponent(tHash));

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
  body: `r=n&hash=${encodeURIComponent(decodeURIComponent(tHash))}`,
});
console.log('status:', r.status);
console.log('body:', (await r.text()).slice(0, 300));
for (const c of r.headers.getSetCookie()) console.log('set-cookie:', c.slice(0, 200));
process.exit(0);
