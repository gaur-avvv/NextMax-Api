import express from 'express';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { api } from './routes.js';
import { proxy } from './proxy.js';
import { ingest } from './ingest.js';
import { catalogueRails } from './netmirror.js';
import { latest as liveLatest } from './live.js';

export const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json());

app.use((_req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', '*');
  next();
});
app.options('*', (_req, res) => res.sendStatus(204));

app.get('/health', (_req, res) => res.json({ name: 'netmirror-omss-adapter', version: '1.1.0' }));

// Service-worker kill switch: the SW polls this no-store endpoint; when it
// returns kill:true the worker unregisters itself and wipes all caches.
// Trigger by setting SW_KILL=1 or creating an empty SW_KILL file at root.
app.get('/__sw/kill', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  const killFile = fileURLToPath(new URL('../SW_KILL', import.meta.url));
  res.json({ kill: process.env.SW_KILL === '1' || existsSync(killFile) });
});
// sw.js itself must always revalidate — a stale worker script is how bad
// deploys get stuck on phones.
app.get('/sw.js', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache, must-revalidate');
  res.type('application/javascript').send(readFileSync(fileURLToPath(new URL('../site/sw.js', import.meta.url))));
});
app.use(express.static(fileURLToPath(new URL('../site', import.meta.url))));
app.use('/testing', express.static(fileURLToPath(new URL('../testing', import.meta.url))));
app.use(api);
app.use(ingest);
app.use(proxy);

app.use((_req, res) => res.status(404).json({ error: 'not_found' }));

// Long-lived hosts (local dev, docker, VPS) listen directly; serverless
// platforms (Vercel) import `app` as the request handler instead.
if (!process.env.VERCEL && !process.env.AWS_LAMBDA_FUNCTION_NAME) {
  app.listen(config.port, () => console.log(`adapter on ${config.publicBase}`));

  // Keep the catalogue rails warm: the cold build takes ~1-2min through the
  // rate-limited upstream queue, so refresh it every 20min in the background
  // and users always hit the stale-while-revalidate fast path.
  const warmRails = () => {
    const s = liveLatest();
    if (s) catalogueRails(s).catch(() => {});
  };
  setTimeout(warmRails, 15_000);
  setInterval(warmRails, 20 * 60_000);
}
