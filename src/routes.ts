import { Router } from 'express';
import type { Request, Response } from 'express';
import { mapSource, reqBase } from './omss.js';
import { browseHome, browseSections, catalogueRails, catalogueSearch, client, discoverGateway, gatewayPlayPage, mintInToken, modalInfo, postMeta, rawGet, resolveContent, resolveManifestUrl, resolveStreamManifest, search, seasonEpisodes } from './netmirror.js';
import { kv } from './store.js';
import { config, TTL } from './config.js';
import { tmdbCatalog, tmdbMatch, tmdbMeta, tmdbNetflix, tmdbSearch, tmdbTrending } from './tmdb.js';
import { fetchSubtitleVtt } from './subs.js';
import { verifyToken } from './token.js';
import { liveVariants, fileToEpisode } from './proxy.js';
import { get as liveGet, forClaims, latest as liveLatest, refreshSession } from './live.js';
import { pickUA } from './uas.js';
import type { Platform, Session } from './types.js';

export const api = Router();

const h = (fn: (req: Request, res: Response) => Promise<unknown>) =>
  (req: Request, res: Response) => {
    fn(req, res).catch((e) => {
      console.error(e);
      if (!res.headersSent) res.status(502).json({ error: 'upstream', detail: String(e?.message ?? e) });
    });
  };

// Session comes from the ingest flow: ?token=<signed> picks a specific session,
// otherwise the most recently ingested one is used.
function session(req: Request): Session | null {
  const tok = String(req.query.token ?? '');
  if (tok) {
    const claims = verifyToken(tok);
    if (claims) {
      const s = forClaims(claims);
      if (s) return s;
    }
  }
  return liveLatest() ?? null;
}

const noSession = (res: Response) =>
  res.status(409).json({ error: 'no_session', hint: 'run the ingest bookmarklet on net11.cc first' });

// post.php only embeds the latest season's first page of episodes; other
// seasons come from episodes.php?s=<seasonPostId>&series=<seriesId>&page=<n>.
async function findEpisode(
  s: Session, seriesId: string,
  detail: Awaited<ReturnType<typeof postMeta>>,
  seasonQ: unknown, episodeQ: unknown,
) {
  const seasonNum = String(seasonQ ?? '').replace(/\D/g, '');
  const epNum = String(episodeQ ?? '').replace(/\D/g, '');
  if (!seasonNum || !epNum) return null;
  const seasonEntry = detail?.season?.find(
    (x) => String(x.s).replace(/\D/g, '') === seasonNum,
  );
  if (!seasonEntry) return null;
  const eps = await seasonEpisodes(s, seriesId, seasonEntry.id);
  return eps.find(
    (e) => String(e.s).replace(/\D/g, '') === seasonNum && String(e.ep).replace(/\D/g, '') === epNum,
  ) ?? null;
}

api.get('/health', (_req, res) => res.json({ ok: true, origin: config.origin }));

api.get('/v1/search', h(async (req, res) => {
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.status(400).json({ error: 'q_required' });
  res.json({ results: await tmdbSearch(q) });
}));

// TMDB trending — the player's "Discover" tab; every hit is playable via
// /v1/movies/:id or /v1/tv/:id/seasons/:s/episodes/:e.
api.get('/v1/trending', h(async (req, res) => {
  const kind = ['movie', 'tv', 'all'].includes(String(req.query.type))
    ? String(req.query.type) as 'movie' | 'tv' | 'all' : 'all';
  res.json({ results: await tmdbTrending(kind, Number(req.query.page) || 1) });
}));

// Shared series-episode play resolution used by both TV play routes.
async function tvEpisodePlay(
  s: Session, tmdbId: number, seasonQ: unknown, episodeQ: unknown,
  platform: Platform, alias: string, base: string,
): Promise<ReturnType<typeof mapSource> | { error: string; status: number }> {
  const meta = await tmdbMeta('tv', tmdbId);
  if (!meta) return { error: 'tmdb_not_found', status: 404 };
  const resolved = await resolveContent(meta.title, meta.year, 'tv', s);
  if (!resolved) return { error: 'not_in_catalogue', status: 404 };
  const detail = await postMeta(resolved.internalId, s);
  const ep = await findEpisode(s, resolved.internalId, detail, seasonQ, episodeQ);
  if (!ep) return { error: 'episode_not_found', status: 404 };
  return mapSource(s, ep.id, detail?.hdsd ?? 'HD', platform, alias, base);
}

// Subtitle autofetch via OpenSubtitles (needs OPENSUBTITLES_API_KEY in .env).
// Returns WebVTT; player renders it as an overlay when built-in subs are absent.
api.get('/v1/subs/:tmdbId', h(async (req, res) => {
  const type = req.query.type === 'tv' ? 'tv' : 'movie';
  const vtt = await fetchSubtitleVtt({
    tmdbId: Number(req.params.tmdbId),
    type,
    season: Number(req.query.season) || undefined,
    episode: Number(req.query.episode) || undefined,
    lang: String(req.query.lang ?? 'en'),
  });
  if (!vtt) {
    return res.status(404).json({
      error: process.env.OPENSUBTITLES_API_KEY ? 'no_subtitle' : 'opensubtitles_key_missing',
    });
  }
  res.type('text/vtt').send(vtt);
}));

// Netflix catalog from TMDB: movies via watch-provider 8, series via network 213.
api.get('/v1/netflix', h(async (req, res) => {
  const kind = req.query.type === 'tv' ? 'tv' : 'movie';
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  res.json(await tmdbNetflix(kind, page));
}));

// Provider rails from TMDB discover: prime / hotstar / lionsgate / netflix,
// each covering both US and IN catalogs where TMDB has data.
api.get('/v1/catalog/:provider', h(async (req, res) => {
  const provider = String(req.params.provider ?? '');
  const kind = req.query.type === 'tv' ? 'tv' : 'movie';
  const page = Math.max(1, Number(req.query.page ?? 1) || 1);
  if (!['prime', 'hotstar', 'lionsgate', 'netflix'].includes(provider)) {
    return res.status(404).json({ error: 'unknown_provider' });
  }
  res.json(await tmdbCatalog(provider, kind, page));
}));

api.get('/v1/tv/:tmdbId/play', h(async (req, res) => {
  const platform = (req.query.platform === 'native' ? 'native' : 'web') as Platform;
  const alias = String(req.query.provider_id ?? 'netmirror');
  const s = session(req);
  if (!s) return noSession(res);
  const out = await tvEpisodePlay(
    s, Number(req.params.tmdbId),
    req.query.season ?? '1', req.query.episode ?? '1', platform, alias, reqBase(req),
  );
  if ('error' in out) return res.status(out.status).json({ error: out.error });
  res.json(out);
}));

api.get('/v1/tv/:tmdbId/seasons/:season/episodes/:episode', h(async (req, res) => {
  const platform = (req.query.platform === 'native' ? 'native' : 'web') as Platform;
  const alias = String(req.query.provider_id ?? 'netmirror');
  const s = session(req);
  if (!s) return noSession(res);
  const out = await tvEpisodePlay(
    s, Number(req.params.tmdbId), req.params.season, req.params.episode, platform, alias, reqBase(req),
  );
  if ('error' in out) return res.status(out.status).json({ error: out.error });
  res.json(out);
}));

// Resolve a TMDB tv id to the catalogue series + post.php detail (seasons).
async function tvDetail(s: Session, tmdbId: number) {
  const meta = await tmdbMeta('tv', tmdbId);
  if (!meta) return null;
  const resolved = await resolveContent(meta.title, meta.year, 'tv', s);
  if (!resolved) return null;
  const detail = await postMeta(resolved.internalId, s);
  return { resolved, detail };
}

api.get('/v1/tv/:tmdbId/seasons', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const d = await tvDetail(s, Number(req.params.tmdbId));
  if (!d) return res.status(404).json({ error: 'not_in_catalogue' });
  res.json({
    internalId: d.resolved.internalId,
    seasons: (d.detail?.season ?? []).map((x) => ({
      season: Number(String(x.s).replace(/\D/g, '')),
      episodes: Number(String((x as { ep?: string }).ep ?? '0').replace(/\D/g, '')) || null,
    })),
  });
}));

api.get('/v1/tv/:tmdbId/seasons/:season/episodes', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const d = await tvDetail(s, Number(req.params.tmdbId));
  if (!d) return res.status(404).json({ error: 'not_in_catalogue' });
  const seasonNum = String(req.params.season).replace(/\D/g, '');
  const entry = d.detail?.season?.find(
    (x) => String(x.s).replace(/\D/g, '') === seasonNum,
  );
  if (!entry) return res.status(404).json({ error: 'season_not_found' });
  const eps = await seasonEpisodes(s, d.resolved.internalId, entry.id);
  res.json({
    episodes: eps.map((e) => ({
      episode: Number(String(e.ep).replace(/\D/g, '')),
      title: e.t,
      duration: (e as { time?: string }).time ?? null,
    })),
  });
}));

api.get('/v1/movies/:tmdbId', h(async (req, res) => {
  const platform = (req.query.platform === 'native' ? 'native' : 'web') as Platform;
  const alias = String(req.query.provider_id ?? 'netmirror');
  const s = session(req);
  if (!s) return noSession(res);

  const meta = await tmdbMeta('movie', Number(req.params.tmdbId));
  if (!meta) return res.status(404).json({ error: 'tmdb_not_found' });

  const key = `nm:map:movie:${req.params.tmdbId}`;
  let hit = await kv.get(key);
  if (hit === 'MISS') return res.status(404).json({ error: 'not_in_catalogue' });

  if (!hit) {
    const resolved = await resolveContent(meta.title, meta.year, 'movie', s);
    if (!resolved) {
      await kv.set(key, 'MISS', TTL.mapMiss);
      return res.status(404).json({ error: 'not_in_catalogue' });
    }
    hit = JSON.stringify(resolved);
    await kv.set(key, hit, TTL.mapHit);
  }

  const resolved = JSON.parse(hit) as { internalId: string };
  const detail = await postMeta(resolved.internalId, s);
  res.json(mapSource(s, resolved.internalId, detail?.hdsd ?? 'HD', platform, alias, reqBase(req)));
}));

// TMDB-free resolve: /v1/play?title=...&year=...&type=movie|tv[&season=&episode=]
// Works without TMDB_API_KEY — title matching is done against the site search directly.
api.get('/v1/play', h(async (req, res) => {
  const platform = (req.query.platform === 'native' ? 'native' : 'web') as Platform;
  const alias = String(req.query.provider_id ?? 'netmirror');
  const s = session(req);
  if (!s) return noSession(res);

  const title = String(req.query.title ?? '').trim();
  const year = Number(req.query.year ?? 0);
  const type = req.query.type === 'tv' ? 'tv' : 'movie';
  if (!title) return res.status(400).json({ error: 'title_required' });

  const resolved = await resolveContent(title, year, type, s);
  if (!resolved) return res.status(404).json({ error: 'not_in_catalogue' });

  const detail = await postMeta(resolved.internalId, s);
  const ep = await findEpisode(s, resolved.internalId, detail, req.query.season, req.query.episode);
  if (req.query.type === 'tv' || detail?.type === 't') {
    if (!ep) return res.status(404).json({ error: 'episode_not_found' });
    return res.json(mapSource(s, ep.id, detail?.hdsd ?? 'HD', platform, alias, reqBase(req)));
  }

  res.json(mapSource(s, resolved.internalId, detail?.hdsd ?? 'HD', platform, alias, reqBase(req)));
}));

// Browse the site's own homepage rows (no TMDB needed). ?meta=1 enriches the
// first ?limit= cards with post.php titles (bounded parallel calls).
api.get('/v1/browse', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const items = await browseHome(s);
  if (req.query.meta !== '1') return res.json({ items });

  const limit = Math.min(Number(req.query.limit ?? 60), 120);
  const slice = items.slice(0, limit);
  const CONC = 3;
  for (let i = 0; i < slice.length; i += CONC) {
    await Promise.all(slice.slice(i, i + CONC).map(async (it) => {
      const d = await postMeta(it.id, s).catch(() => null);
      (it as { title?: string; type?: string; year?: string }).title = d?.title ?? '';
      (it as { type?: string }).type = d?.type === 't' ? 'tv' : 'movie';
      (it as { year?: string }).year = d?.year ?? '';
    }));
  }
  res.json({ items: slice, total: items.length, enriched: slice.length });
}));

// NetMirror-only rails: catalogue items bucketed into movies/series/kids/anime.
api.get('/v1/rails', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  res.json(await catalogueRails(s));
}));

// NetMirror-native search (no TMDB).
api.get('/v1/nm-search', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const q = String(req.query.q ?? '').trim();
  if (!q) return res.json({ items: [] });
  res.json({ items: await catalogueSearch(q, s) });
}));

// The source site's own storefront rows: /pv/homepage.php?ott=pv|nf|lg|dp.
// Returns section names + internal ids only; enrich lazily via /v1/section-items.
api.get('/v1/sections', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const ott = ['pv', 'nf', 'lg', 'dp'].includes(String(req.query.ott))
    ? String(req.query.ott) : 'pv';
  res.json({ ott, sections: await browseSections(s, ott) });
}));

// Enrich a batch of catalogue ids (one section's worth) into playable cards.
api.get('/v1/section-items', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const ids = String(req.query.ids ?? '')
    .split(',').map((x) => x.trim()).filter(Boolean).slice(0, 24);
  const items: {
    id: string; title: string; year: string; type: 'movie' | 'tv';
    poster: string; tmdbId: number | null;
  }[] = [];
  const CONC = 3;
  for (let i = 0; i < ids.length; i += CONC) {
    const batch = await Promise.all(ids.slice(i, i + CONC).map(async (id) => {
      const d = await postMeta(id, s).catch(() => null);
      if (!d || d.status !== 'y' || !d.title) return null;
      const type = (d.type === 't' ? 'tv' : 'movie') as 'movie' | 'tv';
      // TMDB-map where possible; unmatched titles keep direct catalogue data.
      const tm = await tmdbMatch(d.title, d.year, type).catch(() => null);
      return {
        id,
        title: tm?.title ?? d.title ?? '',
        year: tm?.year ? String(tm.year) : (d.year ?? ''),
        type,
        poster: tm?.poster ?? `https://imgcdn.kim/pv/341/${id}.jpg`,
        tmdbId: tm?.tmdbId ?? null,
      };
    }));
    items.push(...batch.filter((x): x is NonNullable<typeof x> => !!x));
  }
  res.json({ items });
}));

// Direct-catalogue item endpoints keyed by internalId (data-post).
api.get('/v1/item/:id', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const d = await postMeta(req.params.id, s);
  if (!d || d.status !== 'y') return res.status(404).json({ error: 'not_found' });
  res.json({
    id: req.params.id,
    type: d.type === 't' ? 'tv' : 'movie',
    title: d.title,
    year: d.year,
    quality: d.hdsd,
    seasons: (d.season ?? []).map((x) => ({
      season: Number(String(x.s).replace(/\D/g, '')),
      episodes: Number(String((x as { ep?: string }).ep ?? '0').replace(/\D/g, '')) || null,
    })),
    suggest: (d.suggest ?? []).map((x) => x.id).filter(Boolean),
  });
}));

api.get('/v1/item/:id/episodes', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const seasonNum = String(req.query.season ?? '').replace(/\D/g, '');
  const d = await postMeta(req.params.id, s);
  const entry = d?.season?.find((x) => String(x.s).replace(/\D/g, '') === seasonNum);
  if (!entry) return res.status(404).json({ error: 'season_not_found' });
  const eps = await seasonEpisodes(s, req.params.id, entry.id);
  res.json({
    episodes: eps.map((e) => ({
      episode: Number(String(e.ep).replace(/\D/g, '')),
      title: e.t,
      duration: (e as { time?: string }).time ?? null,
    })),
  });
}));

api.get('/v1/item/:id/play', h(async (req, res) => {
  const platform = (req.query.platform === 'native' ? 'native' : 'web') as Platform;
  const alias = String(req.query.provider_id ?? 'netmirror');
  const s = session(req);
  if (!s) return noSession(res);
  const d = await postMeta(req.params.id, s);
  if (!d || d.status !== 'y') return res.status(404).json({ error: 'not_found' });

  if (d.type === 't') {
    const ep = await findEpisode(s, req.params.id, d, req.query.season, req.query.episode);
    if (!ep) return res.status(404).json({ error: 'episode_not_found' });
    return res.json(mapSource(s, ep.id, d.hdsd ?? 'HD', platform, alias, reqBase(req)));
  }
  res.json(mapSource(s, req.params.id, d.hdsd ?? 'HD', platform, alias, reqBase(req)));
}));

// Debug: raw mini-modal-info.php response for a catalogue id.
api.get('/v1/debug/session', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  res.json({
    id: s.id, origin: s.origin, gateway: s.gateway, epoch: s.epoch,
    cookieNames: s.cookieJar.split(';').map((p) => p.trim().split('=')[0]),
    ua: s.userAgent,
  });
}));

api.get('/v1/debug/livevars', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const ep = String(req.query.episode ?? '');
  const out: Record<string, unknown> = { episodes: [...fileToEpisode.entries()].filter(([k]) => k.startsWith(`${s.id}:`)).map(([k, v]) => ({ fileId: k.split(':')[1], ...v })) };
  if (ep) {
    out.variants = [...liveVariants.entries()]
      .filter(([k]) => k.startsWith(`${s.id}:${ep}:`))
      .map(([k, v]) => ({ res: k.split(':').pop(), count: v.urls.length, urls: v.urls, ageMs: Date.now() - v.at }));
  }
  res.json(out);
}));

api.get('/v1/debug/raw', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const path = String(req.query.path ?? '');
  if (!path.startsWith('/')) return res.status(400).json({ error: 'path_must_start_with_slash' });
  res.json(await rawGet(path, s));
}));

// Debug: walk the play handshake and report each stage.
api.get('/v1/debug/play/:id', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const type = req.query.type === 't' ? 't' : 'm';
  const inToken = await mintInToken(s, req.params.id, type);
  if (!inToken) return res.json({ stage: 'mintInToken', ok: false });
  const gateway = await discoverGateway(s, req.params.id, inToken);
  const manifestUrl = await resolveManifestUrl(s, gateway, req.params.id, inToken);
  let playlist = null;
  if (manifestUrl) {
    const { client } = await import('./netmirror.js');
    const pr = await client.get(manifestUrl, {
      headers: { 'User-Agent': s.userAgent || pickUA(), 'Referer': `${s.origin}/home`, 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' },
      responseType: 'text',
    });
    playlist = { status: pr.status, body: String(pr.data ?? '').slice(0, 4000) };
  }
  const page = manifestUrl ? null : await gatewayPlayPage(s, gateway, req.params.id, inToken);
  let m3u8 = null;
  if (manifestUrl) {
    const u = await resolveStreamManifest(s, gateway, req.params.id, inToken);
    if (u) {
      const mr = await client.get(u, {
        headers: { 'User-Agent': s.userAgent || pickUA(), 'Referer': `${gateway}/`, 'Origin': gateway, 'Cookie': s.cookieJar, 'Accept-Encoding': 'identity' },
        responseType: 'text',
      });
      m3u8 = { url: u, status: mr.status, body: String(mr.data ?? '').slice(0, 2000) };
    }
  }
  res.json({ stage: 'done', inToken, gateway, manifestUrl, playlist, m3u8, page });
}));

api.get('/v1/debug/search', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const results = await search(String(req.query.title ?? ''), s);
  res.json({ count: results.length, results: results.slice(0, 10) });
}));

api.get('/v1/debug/post/:id', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const meta = await postMeta(req.params.id, s);
  res.json(meta ?? { error: 'post_failed' });
}));

api.get('/v1/debug/modal/:id', h(async (req, res) => {
  const s = session(req);
  if (!s) return noSession(res);
  const r = await modalInfo(req.params.id, s);
  res.json({ status: r.status, body: r.body.slice(0, 4000) });
}));

api.post('/v1/refresh/:id', h(async (req, res) => {
  // :id is a session sid, or 'self' with ?token=<signed>.
  let s: Session | null | undefined;
  if (req.params.id === 'self') {
    const claims = verifyToken(String(req.query.token ?? ''));
    s = claims ? forClaims(claims) : null;
  } else {
    s = liveGet(req.params.id);
  }
  if (!s) return res.status(404).json({ error: 'session_not_found' });
  const fresh = await refreshSession(s);
  res.json({ ok: true, mintedAt: fresh.mintedAt, gateway: fresh.gateway });
}));
