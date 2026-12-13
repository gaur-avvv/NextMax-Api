import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERR>', e.message.slice(0, 160)));
await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
const d = await page.evaluate(async () => (await (await fetch('/v1/movies/27205')).json()));
await page.evaluate((u) => window.dispatchEvent(new CustomEvent('nm:set-source', { detail: u })), d.sources[0].url);
await page.waitForTimeout(12000);

// 1. skip buttons: seek to 100s via element, click +10 and -10
const skip = await page.evaluate(() => {
  const v = document.querySelector('#nm-player video');
  v.currentTime = 100;
  return new Promise((res) => setTimeout(() => {
    const btns = [...document.querySelectorAll('.nm-skip-btn')];
    btns[1].click(); // +10
    setTimeout(() => {
      const afterFwd = v.currentTime;
      btns[0].click(); // -10
      setTimeout(() => res({ afterFwd, afterBack: v.currentTime }), 300);
    }, 300);
  }, 300));
});
console.log('skip:', JSON.stringify(skip)); // expect ~110 then ~100

// 2. double-click right half = +10
const dbl = await page.evaluate(() => {
  const v = document.querySelector('#nm-player video');
  v.currentTime = 200;
  const stage = document.querySelector('.nm-stage');
  const r = stage.getBoundingClientRect();
  const opts = { bubbles: true, clientX: r.left + r.width * 0.8, clientY: r.top + r.height / 2 };
  stage.dispatchEvent(new MouseEvent('dblclick', opts));
  return new Promise((res) => setTimeout(() => res({ t: v.currentTime }), 300));
});
console.log('dblclick right (+10):', JSON.stringify(dbl)); // expect ~210

// 3. persistence: set speed 1.5 + pick audio via UI selects, then read localStorage
const persist = await page.evaluate(() => {
  const sels = [...document.querySelectorAll('#nm-player .pbar select')];
  const speed = sels[3];
  speed.value = '1.5'; speed.dispatchEvent(new Event('change', { bubbles: true }));
  return new Promise((res) => setTimeout(() => res({
    rate: localStorage.getItem('nm.pref.rate'),
    quality: localStorage.getItem('nm.pref.quality'),
    audio: localStorage.getItem('nm.pref.audio'),
    subs: localStorage.getItem('nm.pref.subs'),
  }), 800));
});
console.log('persist:', JSON.stringify(persist));

// 4. reload -> prefs restore (speed should come back as 1.5)
await page.reload({ waitUntil: 'domcontentloaded' });
await page.waitForTimeout(5000);
await page.evaluate((u) => window.dispatchEvent(new CustomEvent('nm:set-source', { detail: u })), d.sources[0].url);
await page.waitForTimeout(12000);
const restored = await page.evaluate(() => ({
  rate: window.__nmStore?.playbackRate,
  elRate: document.querySelector('#nm-player video')?.playbackRate,
  lsRate: localStorage.getItem('nm.pref.rate'),
}));
console.log('restored:', JSON.stringify(restored));
await browser.close();
