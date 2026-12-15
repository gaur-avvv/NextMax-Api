import { latest } from './src/live.js';
import { client, mintInToken } from './src/netmirror.js';

const s = latest()!;
const H = {
  'User-Agent': s.userAgent || 'Mozilla/5.0',
  'Referer': 'https://net89.cc/', 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity',
};
const id = process.argv[2] ?? '81602836';
const token = await mintInToken(s, id, 'm');
console.log('in-token:', token?.slice(0, 80));

for (const u of [
  `https://net89.cc/hls/${id}.m3u8?in=${encodeURIComponent(token ?? '')}`,
  `https://net89.cc/hls/${id}.m3u8?in=${encodeURIComponent(token ?? '')}&q=720p`,
  `https://net11.cc/hls/${id}.m3u8?in=${encodeURIComponent(token ?? '')}`,
]) {
  try {
    const r = await client.get(u, { headers: H, responseType: 'text', timeout: 20000 });
    const b = String(r.data ?? '');
    const files = [...new Set([...b.matchAll(/files\/([^/\s"'?]+)/g)].map((m) => m[1]))];
    console.log(`${u.slice(8, 80)} -> ${r.status} len=${b.length} files=[${files.slice(0, 6)}]`);
  } catch (e) { console.log(`${u.slice(8, 80)} -> ERR ${(e as Error).message}`); }
}
process.exit(0);
