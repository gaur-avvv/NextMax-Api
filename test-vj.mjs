import { chromium } from 'playwright';
const browser = await chromium.launch({ headless: true });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.on('pageerror', (e) => console.log('PAGEERR>', e.message.slice(0, 200)));
page.on('console', (m) => { if (m.type() === 'error') console.log('CERR>', m.text().slice(0, 200)); });
await page.goto('http://localhost:3000/', { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(5000);
// resolve Inception via API, then hand the stream URL to the React player
const d = await page.evaluate(async () => {
  const r = await fetch('/v1/movies/27205');
  return r.ok ? r.json() : { error: r.status };
});
console.log('resolve:', JSON.stringify(d).slice(0, 160));
if (d.sources?.[0]?.url) {
  await page.evaluate((u) => window.dispatchEvent(new CustomEvent('nm:set-source', { detail: u })), d.sources[0].url);
  await page.waitForTimeout(15000);
}
const st = await page.evaluate(() => {
  const v = document.querySelector('#nm-player video');
  const s = window.__nmStore;
  return {
    src: (v?.currentSrc || '').slice(0, 110),
    dur: v?.duration,
    res: v ? v.videoWidth + 'x' + v.videoHeight : '',
    paused: v?.paused,
    t: v?.currentTime,
    renditions: s?.videoRenditionList?.length,
    audio: s?.audioTrackList?.length,
    text: s?.textTrackList?.length,
    subsShowing: s?.subtitlesShowing,
    playbackRate: s?.playbackRate,
    qualityOpts: document.querySelectorAll('#nm-player .pbar select')[0]?.options.length,
    audioOpts: document.querySelectorAll('#nm-player .pbar select')[1]?.options.length,
    subsOpts: document.querySelectorAll('#nm-player .pbar select')[2]?.options.length,
  };
});
console.log(JSON.stringify(st, null, 1));
// exercise controls: pick a rendition + audio + speed through the store
const ctl = await page.evaluate(() => {
  const s = window.__nmStore;
  const out = {};
  const r = s?.videoRenditionList?.find((x) => !x.selected);
  if (r && s.selectVideoRendition) { s.selectVideoRendition(r.id); out.quality = r.id; }
  const a = s?.audioTrackList?.[1];
  if (a && s.selectAudioTrack) { s.selectAudioTrack(a.id); out.audio = a.id; }
  if (s?.setPlaybackRate) { s.setPlaybackRate(1.5); out.rate = 1.5; }
  return out;
});
console.log('controls:', JSON.stringify(ctl));
await page.waitForTimeout(3000);
const after = await page.evaluate(() => {
  const s = window.__nmStore; const v = document.querySelector('#nm-player video');
  return { rate: s?.playbackRate, elRate: v?.playbackRate, t: v?.currentTime, res: v?.videoWidth + 'x' + v?.videoHeight };
});
console.log('after:', JSON.stringify(after));
await page.screenshot({ path: 'site-vj10.png' });
await browser.close();
