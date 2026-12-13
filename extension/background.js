importScripts('./capture.js');

const ALARM = 'nm-capture';
const PERIOD_MIN = 5;

async function cfg() {
  const s = await chrome.storage.local.get(['adapterBase', 'sid']);
  return {
    base: (s.adapterBase || 'http://localhost:3000').replace(/\/$/, ''),
    sid: s.sid || undefined,
  };
}

async function tick() {
  try {
    const { base, sid } = await cfg();
    const res = await captureSession(base, sid);
    if (res.error) return;
    if (res.body && res.body.id) {
      await chrome.storage.local.set({
        sid: res.body.id,
        token: res.body.token,
        lastCapture: Date.now(),
        boundTo: res.body.boundTo,
      });
    }
  } catch {
    // adapter down or site unreachable — retry next alarm
  }
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MIN });
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(ALARM, { periodInMinutes: PERIOD_MIN });
});
chrome.alarms.onAlarm.addListener((a) => { if (a.name === ALARM) void tick(); });
chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'capture-now') {
    tick().then(() => sendResponse({ ok: true }));
    return true;
  }
});

// Push capture the moment the site rotates t_hash/t_hash_p/user_token via /p.php,
// instead of waiting for the 5-minute alarm. Debounced so a burst of Set-Cookies
// collapses into one ingest.
let pending = null;
chrome.cookies.onChanged.addListener((info) => {
  const { cookie, removed } = info;
  if (removed) return;
  const host = (cookie.domain || '').replace(/^\./, '');
  if (!CAP_SITE.test(host)) return;
  if (!CAP_REQUIRED.includes(cookie.name)) return;
  clearTimeout(pending);
  pending = setTimeout(() => void tick(), 3000);
});
