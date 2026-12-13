const baseEl = document.getElementById('base');
const out = document.getElementById('out');
const statusEl = document.getElementById('status');
const linkEl = document.getElementById('link');
const btn = document.getElementById('go');

baseEl.value = localStorage.getItem('adapterBase') || 'http://localhost:3000';
baseEl.oninput = () => {
  localStorage.setItem('adapterBase', baseEl.value);
  chrome.storage.local.set({ adapterBase: baseEl.value });
};

function showStatus() {
  chrome.storage.local.get(['sid', 'token', 'lastCapture', 'boundTo'], (s) => {
    if (!s.sid) { statusEl.textContent = 'no session captured yet'; return; }
    const age = s.lastCapture ? Math.round((Date.now() - s.lastCapture) / 60000) + 'm ago' : 'never';
    statusEl.textContent = `sid ${s.sid.slice(0, 8)}… · last capture ${age} · boundTo=${s.boundTo || '?'}`;
    if (s.token) {
      const player = `${baseEl.value.replace(/\/$/, '')}/testing/index.html#${s.token}`;
      linkEl.innerHTML = `<a href="${player}" target="_blank">open player page →</a>`;
    }
  });
}

btn.onclick = async () => {
  btn.disabled = true;
  out.textContent = 'capturing…';
  try {
    const { sid } = await chrome.storage.local.get('sid');
    const res = await captureSession(baseEl.value, sid);
    if (res.error) {
      out.textContent = `${res.error}: ${res.detail}`;
      out.className = 'err';
      return;
    }
    out.textContent = `${res.status} ${res.raw}`;
    out.className = res.status < 300 ? 'ok' : 'err';
    if (res.body?.id) {
      await chrome.storage.local.set({
        sid: res.body.id,
        token: res.body.token,
        lastCapture: Date.now(),
        boundTo: res.body.boundTo,
        adapterBase: baseEl.value,
      });
    }
    showStatus();
  } catch (e) {
    out.textContent = `error: ${e.message}`;
    out.className = 'err';
  } finally {
    btn.disabled = false;
  }
};

showStatus();
