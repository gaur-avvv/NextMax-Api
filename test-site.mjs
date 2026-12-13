import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERR>', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CERR>', m.text().slice(0, 160)); });
await page.goto('https://except-reasoning-languages-accepting.trycloudflare.com/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(9000);
const counts = await page.evaluate(() => ({
  trending: document.querySelectorAll('#rowTrending .card').length,
  nfMovies: document.querySelectorAll('#rowNetflix .card').length,
  nfSeries: document.querySelectorAll('#rowNetflixTv .card').length,
}));
console.log('cards:', JSON.stringify(counts));
// click first trending card
await page.waitForSelector('#rowNetflix .card', { timeout: 30000 });
await page.click('#rowNetflix .card');
await page.waitForTimeout(15000);
const st = await page.evaluate(() => ({
  src: document.getElementById('player').getAttribute('src') || '',
  status: document.getElementById('status').textContent,
  now: document.getElementById('nowTitle').textContent,
  dur: document.getElementById('player').duration,
  res: document.getElementById('player').videoWidth + 'x' + document.getElementById('player').videoHeight,
  q: document.getElementById('quality').options.length,
  a: document.getElementById('audio').options.length,
  s: document.getElementById('subs').options.length,
}));
console.log(JSON.stringify(st, null, 1));
await browser.close();
