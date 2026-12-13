import { chromium } from 'playwright-extra';
import Stealth from 'puppeteer-extra-plugin-stealth';

chromium.use(Stealth());

const browser = await chromium.launch({ headless: true });
const ctx = await browser.newContext({
  userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36',
  locale: 'en-US',
});
const page = await ctx.newPage();
page.on('response', (r) => { if (r.url().includes('p.php') || r.status() >= 400) console.log('RESP', r.status(), r.url()); });

await page.goto('https://net11.cc/home', { waitUntil: 'domcontentloaded', timeout: 60_000 });
for (let i = 0; i < 6; i++) {
  await page.waitForTimeout(5000);
  const cookies = await ctx.cookies();
  const title = await page.title();
  console.log(`t=${(i + 1) * 5}s title=${JSON.stringify(title)} cookies=${cookies.map((c) => c.name).join(',') || '(none)'}`);
  if (cookies.length) break;
}
const html = await page.content();
console.log('HTML head:', html.slice(0, 400));
console.log('gw match:', html.match(/https:\/\/(net\d+\.cc)/)?.[0] ?? 'none');
await browser.close();
