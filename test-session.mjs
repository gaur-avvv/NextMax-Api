import { Redis } from 'ioredis';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const redis = new Redis('redis://127.0.0.1:6379');
const keys = await redis.keys('nm:live:*');
if (!keys.length) { console.log('no sessions'); process.exit(0); }
const s = JSON.parse(await redis.get(keys[0]));
console.log('session', s.id, 'origin', s.origin, 'ua:', s.userAgent.slice(0, 80));

const UAS = [
  s.userAgent,
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1',
];

async function hit(label, ua, extraHeaders = {}) {
  const f = path.join(os.tmpdir(), `sess_${label}.html`);
  const args = ['-sL', '--max-time', '20', '-o', f, '-w', '%{http_code}|%{size_download}',
    '-H', `Cookie: ${s.cookieJar}`, '-H', `User-Agent: ${ua}`,
    '-H', 'X-Requested-With: XMLHttpRequest',
    ...Object.entries(extraHeaders).flatMap(([k, v]) => ['-H', `${k}: ${v}`]),
    `${s.origin}/home`];
  try {
    const { stdout } = await run('curl.exe', args, { timeout: 25000 });
    const body = fs.readFileSync(f, 'utf8');
    const abuse = /too many requests|stop abuse|wait few minutes/i.test(body);
    const real = /slider-item|data-post/i.test(body);
    const cf = /just a moment|verify2|challenge-platform/i.test(body);
    console.log(`${label.padEnd(22)} ${stdout.trim()}  real=${real} abuse=${abuse} cf=${cf}`);
  } catch (e) {
    console.log(`${label.padEnd(22)} ERROR ${e.message.slice(0, 80)}`);
  }
}

for (let i = 0; i < UAS.length; i++) await hit(`ua${i}`, UAS[i]);
// post.php API endpoint with rotated UA
const f2 = path.join(os.tmpdir(), 'sess_post.json');
for (let i = 1; i < 3; i++) {
  try {
    const { stdout } = await run('curl.exe', ['-s', '--max-time', '20', '-o', f2, '-w', '%{http_code}',
      '-H', `Cookie: ${s.cookieJar}`, '-H', `User-Agent: ${UAS[i]}`, '-H', 'X-Requested-With: XMLHttpRequest',
      `${s.origin}/post.php?id=${s.probeId}&t=${s.epoch}`], { timeout: 25000 });
    const body = fs.readFileSync(f2, 'utf8');
    console.log(`post.php ua${i} -> ${stdout.trim()} ${body.slice(0, 90).replace(/\n/g, ' ')}`);
  } catch (e) { console.log(`post.php ua${i} ERROR`); }
}
await redis.quit();
