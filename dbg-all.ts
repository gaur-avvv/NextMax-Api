import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest();
if (!s) process.exit(1);
const ep = process.argv[2] ?? '81199139';
const token = await mintInToken(s, ep, 'm');
console.log('minted:', token?.slice(0, 60));

const H = (ref: string) => ({ 'User-Agent': s.userAgent || 'Mozilla/5.0', 'Referer': ref, 'Origin': ref.replace(/\/$/, ''), 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' });

// pv/playlist.php on gateway + origin, and /hls/ on all gateways
const tries: [string, string, Record<string, string>][] = [
  ['pv-pl net89', 'https://net89.cc/pv/playlist.php', { id: ep }],
  ['pv-pl net11', 'https://net11.cc/pv/playlist.php', { id: ep }],
  ['pv-pl net77', 'https://net77.cc/pv/playlist.php', { id: ep }],
  ['hls net11', 'https://net11.cc/hls/' + ep + '.m3u8', { in: token! }],
  ['hls net77', 'https://net77.cc/hls/' + ep + '.m3u8', { in: token! }],
  ['pv-hls net11', 'https://net11.cc/pv/hls/' + ep + '.m3u8', { in: token! }],
  ['pv-hls net89', 'https://net89.cc/pv/hls/' + ep + '.m3u8', { in: token! }],
];

for (const [name, url, params] of tries) {
  try {
    const r = await client.get(url, { headers: H(new URL(url).origin + '/'), params, responseType: 'text', timeout: 25000 });
    const b = String(r.data ?? '');
    const files = [...new Set([...b.matchAll(/files\/(\d+)\//g)].map((m) => m[1]))];
    const isM3u = b.includes('#EXTM3U');
    const isJson = b.trimStart().startsWith('[') || b.trimStart().startsWith('{');
    console.log(`${name}: ${r.status} len=${b.length} ${isM3u ? 'M3U' : isJson ? 'JSON' : 'HTML?'} files=[${files}] ${b.slice(0, 80).replace(/\n/g, ' ')}`);
  } catch (e) { console.log(`${name}: ERR ${String(e).slice(0, 90)}`); }
}
process.exit(0);
