import { Router } from 'express';
import { config } from './config.js';
import { rewriteManifest } from './manifest.js';
import { client, discoverGateway, KNOWN_GATEWAYS, mintInToken, resolvePlaylist, type PlaylistTrack } from './netmirror.js';
import { gatewayCandidates, getGateway, saveGateway } from './store.js';
import { mintToken, verifyToken } from './token.js';
import { pickUA } from './uas.js';
import { get as liveGet, refreshSession } from './live.js';
import type { ResourceKind, Session } from './types.js';
import { srtToVtt } from './text.js';

// Inject EXT-X-MEDIA:TYPE=SUBTITLES (proxied) and tag stream variants with
// SUBTITLES="subs" so hls.js exposes them as subtitleTracks.
function injectSubtitles(
  manifest: string, tracks: PlaylistTrack[], gateway: string, base: string, token: string,
): string {
  const caps = tracks.filter((t) => t.kind === 'captions' && t.file && t.language);
  if (!caps.length) return manifest;

  const media = caps.map((t, i) => {
    const abs = new URL(t.file!.startsWith('//') ? `https:${t.file}` : t.file!, gateway).href;
    const uri = `${base}/sub/${Buffer.from(abs, 'utf8').toString('base64url')}?token=${token}`;
    const name = String(t.label ?? t.language).replace(/"/g, '');
    return `#EXT-X-MEDIA:TYPE=SUBTITLES,GROUP-ID="subs",NAME="${name}",DEFAULT=${i === 0 ? 'YES' : 'NO'},AUTOSELECT=YES,LANGUAGE="${t.language}",URI="${uri}"`;
  });

  const lines = manifest.split('\n');
  const extIdx = lines.findIndex((l) => l.startsWith('#EXTM3U'));
  const out = [...lines.slice(0, extIdx + 1), ...media];
  for (const l of lines.slice(extIdx + 1)) {
    out.push(l.startsWith('#EXT-X-STREAM-INF') && !/SUBTITLES=/i.test(l)
      ? `${l.trimEnd()},SUBTITLES="subs"` : l);
  }
  return out.join('\n');
}

export const proxy = Router();

const h = (fn: (req: import('express').Request, res: import('express').Response) => Promise<unknown>) =>
  (req: import('express').Request, res: import('express').Response) => {
    fn(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.status(502).json({ error: 'upstream', detail: String(e?.message ?? e) });
    });
  };

const NET_HOST = /(^|\.)net\d+\.cc$/i;
const PRIVATE_HOST = /^(localhost|127\.|0\.0\.0\.0|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|169\.254\.|\[?::1)/i;

function upstreamHeaders(s: Session, kind: ResourceKind, range?: string, targetHost?: string) {
  const onNet = targetHost ? NET_HOST.test(targetHost) : true;
  return {
    'User-Agent': pickUA(),
    'Referer': `${s.gateway}/`,
    'Origin': s.gateway,
    // Cookie jar only ever goes to net*.cc — CDN hosts get the `in` token in the URL.
    ...(onNet ? { 'Cookie': s.cookieJar } : {}),
    'Accept': kind === 'manifest' ? 'application/vnd.apple.mpegurl,*/*' : '*/*',
    ...(kind === 'manifest' ? { 'Accept-Encoding': 'identity' } : {}),
    ...(range ? { Range: range } : {}),
  };
}

// Subtitle playlists: the upstream .srt is a complete file, not an HLS
// playlist. hls.js parses TYPE=SUBTITLES URIs as m3u8, so wrap the (proxied,
// SRT->VTT transcoded) file in a single-fragment VOD playlist. Cue timings
// live inside the VTT, so the fragment duration is nominal.
proxy.get('/v1/proxy/netmirror/sub/:payload', h(async (req, res) => {
  const claims = verifyToken(String(req.query.token));
  if (!claims || !liveGet(claims.sid)) {
    res.setHeader('X-Adapter-Error', 'TokenExpired');
    return res.status(401).json({ error: 'token_expired' });
  }
  const target = Buffer.from(req.params.payload, 'base64url').toString('utf8');
  try {
    const u = new URL(target);
    if ((u.protocol !== 'https:' && u.protocol !== 'http:') || PRIVATE_HOST.test(u.hostname)) {
      return res.status(400).json({ error: 'bad_url' });
    }
  } catch { return res.status(400).json({ error: 'bad_url' }); }

  const base = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  const seg = `${base}/segment/${req.params.payload}?token=${encodeURIComponent(String(req.query.token))}`;
  const dur = 86400;
  const body = `#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:${dur}\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:${dur},\n${seg}\n#EXT-X-ENDLIST\n`;
  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.setHeader('Cache-Control', 'no-store');
  res.end(body);
}));

proxy.get('/v1/proxy/netmirror/:kind/:payload', h(async (req, res) => {
  const claims = verifyToken(String(req.query.token));
  if (!claims) {
    res.setHeader('X-Adapter-Error', 'TokenExpired');
    return res.status(401).json({ error: 'token_expired' });
  }

  let session = liveGet(claims.sid);
  if (!session) {
    res.setHeader('X-Adapter-Error', 'SessionLost');
    return res.status(409).json({ error: 'session_lost' });
  }

  const kind = req.params.kind as ResourceKind;
  const target = Buffer.from(req.params.payload, 'base64url').toString('utf8');

  let parsed: URL;
  try { parsed = new URL(target); } catch { return res.status(400).json({ error: 'bad_url' }); }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return res.status(400).json({ error: 'bad_scheme' });
  }
  if (PRIVATE_HOST.test(parsed.hostname)) {
    return res.status(400).json({ error: 'host_not_allowed', host: parsed.hostname });
  }

  // .srt subtitle files are transcoded to WebVTT for hls.js; request them
  // uncompressed since we re-encode the body ourselves.
  const isSrt = /\.srt$/i.test(parsed.pathname);
  const srtHeaders = isSrt ? { 'Accept-Encoding': 'identity' } : {};
  const wantsText = kind === 'manifest' || isSrt;

  const range = req.headers.range;
  let r = await client.get(target, {
    headers: { ...upstreamHeaders(session, kind, range, parsed.hostname), ...srtHeaders },
    responseType: wantsText ? 'text' : 'stream',
  });

  if (r.status === 403) {
    (r.data as { destroy?: () => void })?.destroy?.();
    session = await refreshSession(session);
    r = await client.get(target, {
      headers: { ...upstreamHeaders(session, kind, range, parsed.hostname), ...srtHeaders },
      responseType: wantsText ? 'text' : 'stream',
    });

    if (r.status === 403) {
      (r.data as { destroy?: () => void })?.destroy?.();
      res.setHeader('X-Adapter-Error', 'SessionExpired');
      return res.status(403).json({ error: 'session_expired' });
    }
  }

  if (r.status >= 400) {
    (r.data as { destroy?: () => void })?.destroy?.();
    return res.status(r.status).json({ error: 'upstream', status: r.status });
  }

  res.status(r.status);
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Expose-Headers', 'Content-Length, Content-Range, Accept-Ranges, X-Adapter-Error');

  for (const hdr of ['content-range', 'accept-ranges', 'last-modified']) {
    const v = r.headers[hdr];
    if (v) res.setHeader(hdr, String(v));
  }

  if (kind === 'manifest') {
    let body = String(r.data ?? '');
    if (!body.includes('#EXTM3U')) {
      // 200-but-not-a-manifest: stale `in` token or upstream error page.
      // Rotate the session hash and retry once before giving up.
      session = await refreshSession(session);
      const rr = await client.get(target, {
        headers: { ...upstreamHeaders(session, kind, range, parsed.hostname), 'Accept-Encoding': 'identity' },
        responseType: 'text',
      });
      body = rr.status === 200 ? String(rr.data ?? '') : '';
      if (rr.status >= 400 || !body.includes('#EXTM3U')) {
        return res.status(502).json({ error: 'bad_manifest', head: body.slice(0, 200) });
      }
    }

    const out = rewriteManifest(
      body, target,
      `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`,
      mintToken(session.id),
    );

    res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
    res.setHeader('Content-Length', Buffer.byteLength(out));
    res.setHeader('Cache-Control', 'no-store');
    return res.end(out);
  }

  if (isSrt) {
    const vtt = srtToVtt(String(r.data ?? ''));
    res.setHeader('Content-Type', 'text/vtt; charset=utf-8');
    res.setHeader('Content-Length', Buffer.byteLength(vtt));
    res.setHeader('Cache-Control', 'public, max-age=3600');
    return res.end(vtt);
  }

  res.setHeader('Content-Type', String(r.headers['content-type'] ?? 'application/octet-stream'));
  if (r.headers['content-length']) res.setHeader('Content-Length', String(r.headers['content-length']));
  if (r.headers['content-encoding']) res.setHeader('Content-Encoding', String(r.headers['content-encoding']));
  res.setHeader('Cache-Control', kind === 'key' ? 'public, max-age=600' : 'public, max-age=86400');

  r.data.pipe(res);
  r.data.on('error', () => res.destroy());
}));

// Lazy master-manifest route: performs the play handshake, then serves the rewritten manifest.
proxy.get('/v1/stream/:token/:episodeId', h(async (req, res) => {
  const claims = verifyToken(req.params.token);
  const session = claims ? liveGet(claims.sid) : undefined;
  if (!session) return res.status(401).json({ error: 'session_expired' });

  // Accept optional .m3u8 suffix (strict players require the extension).
  const episodeId = req.params.episodeId.replace(/\.m3u8$/i, '');
  const type: 'm' | 't' = req.query.type === 'm' ? 'm' : 't';
  const token = await mintInToken(session, episodeId, type);
  if (!token) return res.status(502).json({ error: 'handshake_failed' });

  const gateway = await discoverGateway(session, episodeId, token);
  const gateways = [...new Set([
    gateway,
    await getGateway(session),
    session.gateway,
    ...KNOWN_GATEWAYS,
    ...(await gatewayCandidates()),
  ])].filter((g) => g && g !== session.origin);

  let streamUrl: string | null = null;
  let playlist: import('./netmirror.js').ResolvedPlaylist | null = null;
  let r: import('axios').AxiosResponse | null = null;
  for (const gw of gateways) {
    session.gateway = gw;
    const pl = await resolvePlaylist(session, gw, episodeId, token);
    if (!pl) continue;
    const rr = await client.get(pl.url, {
      headers: upstreamHeaders(session, 'manifest', undefined, new URL(pl.url).hostname),
    });
    if (rr.status === 200) { streamUrl = pl.url; playlist = pl; r = rr; break; }
    rr.data?.destroy?.();
  }
  if (!streamUrl || !playlist || !r || r.status !== 200) {
    return res.status(502).json({ error: 'manifest_not_found' });
  }
  await saveGateway(session, session.gateway);

  const proxyBase = `${req.protocol}://${req.get('host')}/v1/proxy/netmirror`;
  const sessToken = mintToken(session.id);
  let out = rewriteManifest(String(r.data ?? ''), streamUrl, proxyBase, sessToken);
  out = injectSubtitles(out, playlist.tracks, session.gateway, proxyBase, sessToken);

  res.setHeader('Content-Type', 'application/vnd.apple.mpegurl');
  res.setHeader('Content-Length', Buffer.byteLength(out));
  res.setHeader('Cache-Control', 'no-store');
  res.end(out);
}));
