import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('PAGEERR>', e.message));
page.on('console', (m) => { if (m.type() === 'error' && !/mux-player|MediaError/.test(m.text())) console.log('CONSOLE>', m.text().slice(0, 200)); });
await page.goto('http://localhost:3000/testing/player.html', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3000);

// search for Inception (tmdb 27205)
await page.click('#tabSearch');
await page.fill('#q', 'inception');
await page.keyboard.press('Enter');
await page.waitForTimeout(4000);
const cards = await page.$$('#results .card');
console.log('search cards:', cards.length);
for (const c of cards.slice(0, 4)) {
  const t = await c.$eval('.t', (e) => e.textContent).catch(() => '');
  console.log('card:', t);
  if (/inception/i.test(t)) { await c.click(); break; }
}
await page.waitForTimeout(20000);
const src = await page.$eval('#player', (e) => e.getAttribute('src') || '');
console.log('src:', src.slice(0, 100));
const state = await page.$eval('#player', (e) => `${e.paused} ${e.currentTime} ${e.duration} ${e.videoWidth}x${e.videoHeight}`).catch(() => 'n/a');
console.log('player state (paused time dur WxH):', state);
const bar = await page.$eval('#bar', (e) => e.textContent.replace(/\s+/g, ' '));
console.log('bar:', bar.slice(0, 300));
const log = await page.$$eval('#log > div', (els) => els.slice(0, 10).map((e) => e.textContent));
log.forEach((l) => console.log('LOG>', l.slice(0, 200)));
await browser.close();
