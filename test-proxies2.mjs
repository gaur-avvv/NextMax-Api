import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const geo = JSON.parse(fs.readFileSync(path.join(os.tmpdir(), 'geo.json'), 'utf8'));
const proxies = geo.data.map((x) => `${x.ip}:${x.port}`);

const CONC = 40;
const results = [];
let idx = 0;

async function testProxy(px) {
  const bodyFile = path.join(os.tmpdir(), `gpx_${px.replace(/[:.]/g, '_')}.html`);
  try {
    const { stdout } = await run('curl.exe', [
      '-x', `http://${px}`, '-s', '-o', bodyFile,
      '-w', '%{http_code}|%{time_total}',
      '--max-time', '10', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      'https://net11.cc/home',
    ], { timeout: 14000 });
    const [code, time] = stdout.trim().split('|');
    const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
    fs.unlinkSync(bodyFile);
    const abuse = /too many requests|stop abuse|wait few minutes|just a moment/i.test(body);
    const real = /slider-item|data-post/i.test(body);
    return { px, code: Number(code), time: Number(time), abuse, real, size: body.length };
  } catch {
    return { px, error: true };
  }
}

async function worker() {
  while (idx < proxies.length) {
    results.push(await testProxy(proxies[idx++]));
    if (results.length % 40 === 0) console.log(`done ${results.length}/${proxies.length}`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));

const ok = results.filter((r) => r.code === 200 && !r.error);
const real = ok.filter((r) => r.real && !r.abuse);
const abuse = ok.filter((r) => r.abuse);
const dead = results.length - ok.length;
console.log(`\nTOTAL ${proxies.length} | reachable ${ok.length} | REAL ${real.length} | abuse ${abuse.length} | dead/other ${dead}`);
real.slice(0, 40).forEach((r) => console.log(`${r.px}  ${r.time}s`));
if (abuse.length) { console.log('-- abuse-blocked --'); abuse.slice(0, 10).forEach((r) => console.log(`${r.px} ${r.time}s`)); }
