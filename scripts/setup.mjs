#!/usr/bin/env node
// Cross-platform setup: verifies Node, installs deps, prepares .env
import { existsSync, copyFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Prefer npm's CLI js entry so no shell is needed on any OS (avoids DEP0190).
const npmCli = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
const npmCmd = existsSync(npmCli) ? process.execPath : (process.platform === 'win32' ? 'npm.cmd' : 'npm');
const npmArgs = existsSync(npmCli) ? [npmCli, 'install'] : ['install'];

const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  console.error(`Node.js >= 20 required (found ${process.version}).`);
  console.error('Install from https://nodejs.org or your package manager, then re-run.');
  process.exit(1);
}
console.log(`Node ${process.version} OK`);

if (!existsSync(join(root, '.env'))) {
  copyFileSync(join(root, '.env.example'), join(root, '.env'));
  console.log('Created .env from .env.example — edit it and add your TMDB_API_KEY.');
} else {
  console.log('.env already exists — skipping.');
}

console.log('Installing dependencies…');
const r = spawnSync(npmCmd, npmArgs, { cwd: root, stdio: 'inherit' });
if (r.status !== 0) {
  console.error('npm install failed.');
  process.exit(r.status ?? 1);
}

console.log(`
Setup complete.

Next steps:
  1. Edit .env  ->  set TMDB_API_KEY (free: https://www.themoviedb.org/settings/api)
  2. (Optional) set OPENSUBTITLES_API_KEY for subtitle autofetch
  3. Run:   npm run dev
  4. Open:  http://localhost:3000

For playback you also need a captured NetMirror session — load extension/
in Chrome (chrome://extensions -> Developer mode -> Load unpacked), or
POST /ingest manually. See README.md.
`);
