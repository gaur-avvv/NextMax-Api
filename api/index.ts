import { app } from '../src/server.js';

// Vercel Node serverless function — the same Express app that runs locally.
// Static assets (site/, testing/) are served by Vercel's CDN from public/;
// everything under /v1/* and /health is rewritten here (see vercel.json).
export default app;
