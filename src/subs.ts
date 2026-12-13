import axios from 'axios';
import { kv } from './store.js';
import { srtToVtt } from './text.js';

// OpenSubtitles.com REST API — free API key from the account profile page.
// Set OPENSUBTITLES_API_KEY in .env to enable /v1/subs autofetch.
const api = axios.create({
  baseURL: 'https://api.opensubtitles.com/api/v1',
  timeout: 15_000,
});

const UA = 'netmirror-adapter v1.1';

export interface SubSearch {
  tmdbId: number;
  type: 'movie' | 'tv';
  season?: number;
  episode?: number;
  lang?: string;
}

function tsToSec(ts: string): number {
  const m = /(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/.exec(ts.trim());
  if (!m) return 0;
  return Number(m[1] ?? 0) * 3600 + Number(m[2]) * 60 + Number(m[3]) + Number(m[4]) / 1000;
}

export async function fetchSubtitleVtt(o: SubSearch): Promise<string | null> {
  const key = process.env.OPENSUBTITLES_API_KEY;
  if (!key) return null;

  const cacheKey = `nm:osub:${o.tmdbId}:${o.type}:${o.season ?? 0}:${o.episode ?? 0}:${o.lang ?? 'en'}`;
  const hit = await kv.get(cacheKey).catch(() => null);
  if (hit != null) return hit === 'null' ? null : hit;

  const params: Record<string, string | number> = {
    tmdb_id: o.tmdbId,
    languages: o.lang ?? 'en',
  };
  if (o.type === 'tv') {
    params.season_number = o.season ?? 1;
    params.episode_number = o.episode ?? 1;
  }
  const headers = { 'Api-Key': key, 'User-Agent': UA };

  try {
    const r = await api.get('/subtitles', { params, headers });
    const files = (r.data?.data ?? [])[0]?.attributes?.files ?? [];
    const fid = files[0]?.file_id;
    if (!fid) {
      await kv.set(cacheKey, 'null', 86_400).catch(() => {});
      return null;
    }
    const d = await api.post('/download', { file_id: fid }, {
      headers: { ...headers, 'Content-Type': 'application/json' },
    });
    const link = d.data?.link ?? (typeof d.data === 'string' ? d.data : null);
    if (!link) return null;
    const srt = (await axios.get(String(link), {
      headers: { 'User-Agent': UA, ...(key ? { 'Api-Key': key } : {}) },
      responseType: 'text',
      timeout: 20_000,
    })).data;
    const vtt = srtToVtt(String(srt));
    await kv.set(cacheKey, vtt, 7 * 86_400).catch(() => {});
    return vtt;
  } catch {
    return null;
  }
}

export interface Cue { start: number; end: number; text: string }

// Parse a WebVTT body into timed cues for the player overlay.
export function parseVtt(vtt: string): Cue[] {
  const cues: Cue[] = [];
  const blocks = vtt.replace(/\r/g, '').split(/\n\s*\n/);
  for (const b of blocks) {
    const lines = b.split('\n').map((l) => l.trim()).filter(Boolean);
    const ti = lines.findIndex((l) => l.includes('-->'));
    if (ti < 0) continue;
    const [a, z] = lines[ti].split('-->').map((s) => s.trim().split(/\s+/)[0]);
    const text = lines.slice(ti + 1).join('\n');
    if (a && z && text) cues.push({ start: tsToSec(a), end: tsToSec(z), text });
  }
  return cues;
}
