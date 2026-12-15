import { latest } from './src/live.js';
import { mintToken } from './src/token.js';
import { writeFileSync } from 'node:fs';

const s = latest();
if (!s) { console.error('no session'); process.exit(1); }
const t = mintToken(s.id, s);
writeFileSync('.token.txt', t);
console.log('minted for', s.id, s.gateway ?? s.origin);
