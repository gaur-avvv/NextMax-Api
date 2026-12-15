import { latest } from './src/live.js';
import { apiClient, client, mintInToken, resolveManifestUrl } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const ep = process.argv[2] ?? '81602836';
const H = { 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' };
const token = await mintInToken(s, ep, 'm');
const gw = 'https://net89.cc';
s.gateway = gw;
const plUrl = await resolveManifestUrl(s, gw, ep, token!);
const r = await apiClient.get(plUrl!, { headers: H, responseType: 'text', timeout: 20000 });
const body = typeof r.data === 'string' ? r.data : JSON.stringify(r.data);
const f = [...body.matchAll(/"file"\s*:\s*"([^"]+)"/g)][0][1].replace(/\\\//g, '/');
const abs = new URL(f, gw).href;
console.log('fetching', abs.slice(0, 100));

for (let i = 0; i < 12; i++) {
  try {
    const mr = await client.get(abs, { responseType: 'text', timeout: 20000, headers: { ...H, Referer: `${gw}/`, Origin: gw } });
    const mb = String(mr.data ?? '');
    const kind = mb.includes('files/81602836') ? 'GOOD' : mb.includes('220884') ? 'DEFAULT' : mb.includes('https:///') ? 'HOSTLESS' : '???';
    const v = mb.split('\n').find((l) => l && !l.startsWith('#'))?.slice(0, 90);
    console.log(`${i}: ${mr.status} len=${mb.length} ${kind}  ${v ?? ''}`);
  } catch (e) { console.log(`${i}: ERR ${String(e).slice(0, 80)}`); }
}
process.exit(0);
