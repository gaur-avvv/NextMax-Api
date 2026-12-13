import { chromium } from 'playwright-extra';
import Stealth from 'puppeteer-extra-plugin-stealth';
import { randomBytes } from 'node:crypto';
import { config } from './config.js';
import type { Session } from './types.js';
import { throttleNet } from './netmirror.js';

chromium.use(Stealth());

const PROBE_ID = '81696435';

export async function mintSession(userAgent: string, id = randomBytes(8).toString('hex')): Promise<Session> {
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ userAgent, locale: 'en-US' });
    const page = await ctx.newPage();

    const pphp = page
      .waitForResponse((r) => r.url().includes('/p.php'), { timeout: 30_000 })
      .catch(() => null);
    await page.goto(`${config.origin}/home`, { waitUntil: 'domcontentloaded', timeout: 45_000 });
    await pphp;

    const epoch = await page.evaluate(() => {
      const m = document.body.innerHTML.match(/t=(\d{10})/);
      return m ? m[1] : String(Math.floor(Date.now() / 1000));
    });

    const cookies = await ctx.cookies();
    const jar = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
    const pick = (n: string) => cookies.find((c) => c.name === n)?.value ?? '';

    await throttleNet();
    const html = await (await fetch(`${config.origin}/home`, {
      headers: { 'User-Agent': userAgent, 'Cookie': jar },
    })).text();

    const gateway = html.match(/https:\/\/(net\d+\.cc)/)?.[1];

    return {
      id,
      origin: config.origin,
      gateway: gateway ? `https://${gateway}` : config.origin,
      cookieJar: jar,
      userAgent,
      tHash: pick('t_hash'),
      tHashP: pick('t_hash_p'),
      epoch,
      probeId: PROBE_ID,
      mintedAt: Date.now(),
    };
  } finally {
    await browser.close();
  }
}

// Standalone loop: node dist/worker.js
if (process.argv[1]?.endsWith('worker.js')) {
  const loop = async () => {
    const s = await mintSession(config.userAgent, 'default');
    const { put } = await import('./live.js');
    put(s);
    console.log(`session ${s.id} minted via ${s.gateway}`);
  };
  void loop();
  setInterval(() => void loop().catch((e) => console.error(e.message)), 15 * 60_000);
}
