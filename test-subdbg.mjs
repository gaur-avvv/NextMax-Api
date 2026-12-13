import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
page.on('pageerror', (e) => console.log('PAGEERR>', e.message));
page.on('console', (m) => console.log('CON[' + m.type() + ']', m.text().slice(0, 500)));
page.on('response', (r) => { if (r.url().includes('/sub/') || r.url().includes('.srt')) console.log('RESP>', r.status(), r.url().slice(0, 140)); });
page.on('requestfailed', (r) => console.log('REQFAIL>', r.url().slice(0, 160), r.failure()?.errorText));
await page.goto('http://localhost:3000/testing/player.html', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.click('#tabSearch');
await page.fill('#q', 'inception');
await page.keyboard.press('Enter');
await page.waitForTimeout(4000);
const cards = await page.$$('#results .card');
for (const c of cards.slice(0, 4)) {
  const t = await c.$eval('.t', (e) => e.textContent).catch(() => '');
  if (/inception/i.test(t)) { await c.click(); break; }
}
await page.waitForTimeout(25000);
const log = await page.$$eval('#log > div', (els) => els.slice(0, 12).map((e) => e.textContent));
log.forEach((l) => console.log('LOG>', l.slice(0, 200)));
await browser.close();
