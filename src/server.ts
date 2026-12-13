import express from 'express';
import { fileURLToPath } from 'node:url';
import { config } from './config.js';
import { api } from './routes.js';
import { proxy } from './proxy.js';
import { ingest } from './ingest.js';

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
}
