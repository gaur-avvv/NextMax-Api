import { Redis } from 'ioredis';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const run = promisify(execFile);
const redis = new Redis('redis://127.0.0.1:6379');
const keys = await redis.keys('nm:live:*');
const s = JSON.parse(await redis.get(keys[0]));
const gw = (await redis.get(`nm:gw:${s.id}`)) ?? s.gateway;
console.log('origin', s.origin, 'gateway', gw);

const hosts = [...new Set([s.origin, gw, 'https://net11.cc', 'https://net89.cc', 'https://net22.cc', 'https://net33.cc', 'https://net44.cc', 'https://net55.cc', 'https://net66.cc', 'https://net77.cc', 'https://net99.cc'])];
for (const h of hosts) {
  const f = path.join(os.tmpdir(), 'gw_test.html');
  try {
    const { stdout } = await run('curl.exe', ['-sL', '--max-time', '12', '-o', f, '-w', '%{http_code}',
      '-H', `Cookie: ${s.cookieJar}`, '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      `${h}/post.php?id=${s.probeId}&t=${s.epoch}`], { timeout: 16000 });
    const body = fs.readFileSync(f, 'utf8');
    const ok = body.includes('"status":"y"');
    const abuse = /too many requests|stop abuse/i.test(body);
    console.log(`${h.padEnd(20)} ${stdout.trim()}  api=${ok} abuse=${abuse} ${ok ? body.slice(0, 60) : body.slice(0, 60).replace(/\n/g, ' ')}`);
  } catch { console.log(`${h.padEnd(20)} ERR`); }
}
await redis.quit();
