import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const run = promisify(execFile);
const proxies = fs.readFileSync(path.join(os.tmpdir(), 'proxies.txt'), 'utf8')
  .split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

const CONC = 30;
const results = [];
let idx = 0;

async function testProxy(px) {
  const bodyFile = path.join(os.tmpdir(), `px_${px.replace(/[:.]/g, '_')}.html`);
  try {
    await run('curl.exe', [
      '-x', `http://${px}`, '-s', '-o', bodyFile,
      '-w', '%{http_code} %{time_total}',
      '--max-time', '12', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      'https://net11.cc/home',
    ], { timeout: 15000 });
    const meta = (await run('curl.exe', ['-s', '-o', 'NUL', '-w', '%{http_code}', '--max-time', '1', 'http://localhost:1'], { timeout: 3000 }).catch(() => '')) ;
    void meta;
    // re-stat: body file already written; get code via second quick stat not needed — read markers
    const body = fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, 'utf8') : '';
    const abuse = /too many requests|stop abuse|wait few minutes|just a moment/i.test(body);
    const real = /slider-item|data-post|net\d+\.cc\/play\.php/i.test(body);
    fs.unlinkSync(bodyFile);
    return { px, abuse, real, size: body.length };
  } catch {
    return { px, error: true };
  }
}

// need http_code too — redo with -w captured via stdout instead
async function testProxy2(px) {
  const bodyFile = path.join(os.tmpdir(), `px2_${px.replace(/[:.]/g, '_')}.html`);
  try {
    const { stdout } = await run('curl.exe', [
      '-x', `http://${px}`, '-s', '-o', bodyFile,
      '-w', '%{http_code}|%{time_total}',
      '--max-time', '12', '-A', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',
      'https://net11.cc/home',
    ], { timeout: 15000 });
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
    const i = idx++;
    results.push(await testProxy2(proxies[i]));
    if (results.length % 20 === 0) console.log(`done ${results.length}/${proxies.length}`);
  }
}
await Promise.all(Array.from({ length: CONC }, worker));

const ok = results.filter((r) => r.code === 200 && !r.error);
const real = ok.filter((r) => r.real && !r.abuse);
const abuse = ok.filter((r) => r.abuse);
const other = ok.filter((r) => !r.real && !r.abuse);
console.log(`\nTOTAL ${proxies.length} | reachable ${ok.length} | REAL PAGE ${real.length} | abuse-block ${abuse.length} | other ${other.length} | dead ${results.filter((r) => r.error || (r.code && r.code !== 200)).length}`);
console.log('\n-- working proxies serving real /home --');
real.slice(0, 30).forEach((r) => console.log(`${r.px}  ${r.time}s  ${r.size}b`));
if (abuse.length) { console.log('\n-- proxies that got abuse page (site blocks them too?) --'); abuse.slice(0, 10).forEach((r) => console.log(r.px)); }
