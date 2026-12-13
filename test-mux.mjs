import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('PAGEERR>', e.message));
page.on('console', (m) => { if (m.type() === 'error') console.log('CONSOLE>', m.text().slice(0, 200)); });
await page.goto('http://localhost:3000/testing/player.html', { waitUntil: 'networkidle', timeout: 60000 }).catch((e) => console.log('goto', e.message));
await page.waitForTimeout(3000);
// click a trending card if any
const cards = await page.$$('.card');
console.log('cards:', cards.length);
for (let i = 0; i < Math.min(cards.length, 8); i++) {
  console.log(`--- clicking card ${i} ---`);
  await cards[i].click();
  await page.waitForTimeout(14000);
  const src = await page.$eval('#player', (e) => e.getAttribute('src') || '');
  const stage = await page.$eval('#stage', (e) => e.textContent);
  console.log('stage:', stage.slice(0, 100), '| src:', src.slice(0, 80));
  if (src) break;
}
const bar = await page.$eval('#bar', (e) => e.textContent.replace(/\s+/g, ' '));
console.log('bar:', bar.slice(0, 200));
const log = await page.$$eval('#log > div', (els) => els.slice(0, 8).map((e) => e.textContent));
log.forEach((l) => console.log('LOG>', l.slice(0, 180)));
await browser.close();
