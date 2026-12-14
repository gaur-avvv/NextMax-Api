// Shared by popup.js and background.js. Exposes captureSession() globally.
const CAP_SITE = /(^|\.)net\d+\.cc$/;
const CAP_REQUIRED = ['user_token', 't_hash', 't_hash_p'];

async function capFindJar() {
  let all = await chrome.cookies.getAll({});

  // Fallback: getAll({}) can under-report; probe known gateway hosts explicitly.
  const seen = new Set(all.map((c) => `${c.domain}|${c.name}`));
  if (!all.some((c) => CAP_SITE.test(c.domain.replace(/^\./, '')))) {
    for (const h of ['net11.cc', 'net89.cc', 'net10.cc', 'net12.cc']) {
      const extra = await chrome.cookies.getAll({ url: `https://${h}/` }).catch(() => []);
      for (const c of extra) {
        const k = `${c.domain}|${c.name}`;
        if (!seen.has(k)) { seen.add(k); all.push(c); }
      }
    }
  }

  const groups = new Map();
  let ccCookies = 0;

  for (const c of all) {
    const host = c.domain.replace(/^\./, '');
    if (host.endsWith('.cc') || host === 'cc') ccCookies++;
    if (!groups.has(host)) groups.set(host, new Map());
    groups.get(host).set(c.name, c.value);
  }

  capFindJar.diag = {
    total: all.length,
    ccCookies,
    domains: [...new Set(all.map((c) => c.domain))].slice(0, 25),
  };

  // Group every host; required-cookie hits dominate the score, net*.cc gets a
  // bonus so the right origin wins when several hosts carry the cookie names.
  let best = null;
  for (const [host, m] of groups) {
    const req = CAP_REQUIRED.filter((k) => m.has(k)).length;
    if (req === 0) continue;
    const score = req * 100 + (CAP_SITE.test(host) ? 50 : 0) + m.size;
    if (!best || score > best.score) best = { host, m, score };
  }
  if (!best) return null;

  return {
    origin: `https://${best.host}`,
    jar: [...best.m.entries()].map(([k, v]) => `${k}=${v}`).join('; '),
    names: [...best.m.keys()],
  };
}

// Fix common adapter-base typos (hptps://, missing scheme) before fetching.
function normBase(b) {
  let s = String(b || '').trim().replace(/\/+$/, '');
  s = s.replace(/^hptps:/i, 'https:').replace(/^htps:/i, 'https:').replace(/^ttps:/i, 'https:');
  if (!/^[a-z][a-z0-9+.-]*:/i.test(s)) s = 'https://' + s;
  return s;
}

// sid, when provided, makes the adapter rotate the jar in place so tokens the
// player already holds keep working.
async function captureSession(base, sid) {
  base = normBase(base);
  const found = await capFindJar();
  if (!found) {
    const d = capFindJar.diag || {};
    return {
      error: 'no_cookies',
      detail: `no net*.cc cookies (seen ${d.ccCookies ?? '?'}/${d.total ?? '?'} .cc cookies; domains: ${(d.domains || []).join(', ') || 'none'}). If net11.cc is missing, the extension is likely in a different browser/profile than your net11.cc session.`,
    };
  }

  const missing = CAP_REQUIRED.filter((k) => !found.jar.includes(`${k}=`));
  if (missing.length) {
    return {
      error: 'incomplete',
      detail: `missing on ${found.origin}: ${missing.join(', ')} (seen: ${found.names.join(', ')})`,
    };
  }

  const r = await fetch(`${base}/v1/session/ingest`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jar: found.jar,
      ua: navigator.userAgent,
      origin: found.origin,
      gateway: found.origin,
      sid: sid || undefined,
    }),
  });

  const text = await r.text();
  let j = null;
  try { j = JSON.parse(text); } catch {}
  return { status: r.status, body: j ?? text, raw: text };
}
