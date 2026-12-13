// Copies the static site + bench pages into public/ so Vercel serves them
// from its CDN. The Express app still serves site/ directly in local dev.
import { cpSync, mkdirSync, rmSync } from 'node:fs';

rmSync('public', { recursive: true, force: true });
mkdirSync('public', { recursive: true });
cpSync('site', 'public', { recursive: true });
cpSync('testing', 'public/testing', { recursive: true });
console.log('synced site/ and testing/ -> public/');
