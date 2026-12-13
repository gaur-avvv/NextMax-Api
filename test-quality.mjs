import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();
await page.goto('http://localhost:3000/testing/player.html', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.click('#tabSearch');
await page.fill('#q', 'inception');
await page.keyboard.press('Enter');
await page.waitForTimeout(4000);
for (const c of await page.$$('#results .card')) {
  const t = await c.$eval('.t', (e) => e.textContent).catch(() => '');
  if (/inception/i.test(t)) { await c.click(); break; }
}
await page.waitForTimeout(12000);
const stats = async () => page.$eval('#stats', (e) => e.textContent).catch(() => '');
const q = await page.$eval('#quality', (e) => [...e.options].map((o) => `${o.value}:${o.textContent}`).join(' | '));
console.log('quality options:', q);
console.log('stats auto:', await stats());
// pick lowest non-auto quality
const vals = await page.$$eval('#quality option', (os) => os.map((o) => o.value));
const target = vals.filter((v) => v !== 'auto').pop();
if (target) {
  await page.selectOption('#quality', target);
  await page.waitForTimeout(6000);
  console.log('stats after', target, ':', await stats());
}
await page.selectOption('#quality', 'auto');
await page.waitForTimeout(4000);
console.log('stats back to auto:', await stats());
await browser.close();
