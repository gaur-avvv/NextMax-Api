// NetMirror static-asset service worker.
// - /v1/* API + stream traffic: NEVER cached (tokens, manifests, segments are dynamic)
// - HTML navigations: network-first (updates land immediately, cache is offline fallback)
// - JS/CSS/fonts/images: stale-while-revalidate (instant repeat loads, fresh in background)
// Kill switch: /__sw/kill returning {kill:true} makes every controlled client
// unregister this worker and wipe all caches on next navigation.
const VERSION = 'nm-assets-v2';
const KILL_URL = '/__sw/kill';

async function checkKill() {
  try {
    const r = await fetch(KILL_URL, { cache: 'no-store' });
    return r.ok && (await r.json()).kill === true;
  } catch { return false; }
}

async function nuke() {
  await self.registration.unregister();
  const keys = await caches.keys();
  await Promise.all(keys.map((k) => caches.delete(k)));
}

self.addEventListener('install', (e) => {
  e.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (e) => {
  e.waitUntil((async () => {
    if (await checkKill()) { await nuke(); return; }
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (e) => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/v1/')) return; // API, manifests, segments: always network

  if (e.request.mode === 'navigate') {
    e.respondWith((async () => {
      if (await checkKill()) {
        await nuke();
        return fetch(e.request);
      }
      try {
        const r = await fetch(e.request);
        if (r.ok) {
          const copy = r.clone();
          caches.open(VERSION).then((c) => c.put(e.request, copy));
        }
        return r;
      } catch {
        return caches.match(e.request);
      }
    })());
    return;
  }

  e.respondWith(
    caches.match(e.request).then((hit) => {
      const net = fetch(e.request)
        .then((r) => {
          if (r.ok) {
            const copy = r.clone();
            caches.open(VERSION).then((c) => c.put(e.request, copy));
          }
          return r;
        })
        .catch(() => hit);
      return hit || net;
    }),
  );
});
