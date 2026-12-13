import { chromium } from 'playwright';

const URL = 'http://localhost:3000/testing/index.html';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage();

page.on('console', (m) => {
  const t = m.text();
  if (/fatal|403|error|parsed|source:|GET \/v1|HTTP/i.test(t)) console.log('PAGE>', t.slice(0, 300));
});
page.on('pageerror', (e) => console.log('PAGEERR>', e.message));
page.on('response', async (r) => {
  const u = r.url();
  if (u.includes('/v1/proxy/') || u.includes('/v1/stream')) {
    let body = '';
    try { body = (await r.text()).slice(0, 120).replace(/\n/g, ' '); } catch {}
    console.log(`NET ${r.status()} ${u.slice(0, 110)} :: ${body}`);
  }
});
page.on('requestfailed', (r) => {
  if (r.url().includes('/v1/')) console.log(`FAIL ${r.failure()?.errorText} ${r.url().slice(0, 110)}`);
});

await page.goto(URL, { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1500);

// Click Random a few times; after each, wait for manifest parsed or fatal
for (let i = 0; i < 4; i++) {
  console.log(`\n=== ROUND ${i + 1} ===`);
  await page.click('button:has-text("Random")');
  await page.waitForTimeout(12000);
  const logs = await page.$$eval('#log > div', (els) => els.slice(0, 12).map((e) => e.textContent));
  console.log('DOMLOG>');
  logs.forEach((l) => console.log('  ', l.slice(0, 250)));
}

await browser.close();
