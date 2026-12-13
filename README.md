# NextMax API

A TypeScript/Express adapter that resolves movie and TV titles to proxied HLS streams, with a full TMDB-mapped API surface, multi-language audio, embedded subtitles, OpenSubtitles autofetch, and a built-in React video player website.

Streams are sourced from the NetMirror catalogue (`net*.cc` gateways) using a session captured by a companion browser extension. All playback goes through the adapter's proxy, which rewrites manifests and transcodes subtitles on the fly.

## Features

- **TMDB-complete API** — search, trending, Netflix catalog (films + series), movies, seasons/episodes, direct play URLs
- **Adaptive rate-limit handling** — serialized request throttle (400 ms gap), Redis caching, rotating desktop User-Agents, automatic exponential backoff on upstream abuse pages
- **Session management** — live session capture via browser extension or `POST /ingest`, `t_hash` rotation, activity-based TTL refresh
- **HLS proxy** — master/variant manifest rewriting, segment proxying, in-manifest audio + subtitle tracks, SRT→WebVTT transcoding
- **React player (Video.js v10)** — quality selector, audio language selector, subtitle selector, playback speed, ±10 s skip buttons, double-tap skip, persisted preferences (localStorage), OpenSubtitles overlay autofetch
- **Static website** — poster rails (Trending / Netflix films / Netflix series), search, API docs, FAQ — single `index.html` + bundled React player

## Requirements

- Node.js 20+
- Redis (optional — in-memory fallback included)
- A TMDB API key (free at themoviedb.org)
- A captured NetMirror session (browser extension or `POST /ingest`)

## Quick start

```bash
npm install
cp .env.example .env   # then fill in the values below
npm run dev            # tsx watch on http://localhost:3000
```

Open `http://localhost:3000/` for the website, or `http://localhost:3000/testing/player.html` for the bench player.

### Environment variables (`.env`)

| Variable | Required | Description |
|---|---|---|
| `PORT` | no | Server port (default `3000`) |
| `PUBLIC_BASE` | no | Public base URL used when generating stream/proxy links — set to your tunnel/domain in production |
| `REDIS_URL` | no | Redis connection string; falls back to in-memory store |
| `TMDB_API_KEY` | yes | TMDB API key for metadata/search/catalog endpoints |
| `NM_ORIGIN` | no | Upstream origin (default `https://net11.cc`) |
| `NM_USER_AGENT` | no | Fallback User-Agent (a rotating pool is used automatically) |
| `HEARTBEAT_MS` | no | Session heartbeat interval (default `60000`) |
| `PROXY_TOKEN_KEY` | no | Secret for signing stream tokens |
| `OPENSUBTITLES_API_KEY` | no | OpenSubtitles API key for `/v1/subs` autofetch (free at opensubtitles.com) |

## Commands

```bash
npm run dev        # dev server with hot reload (tsx watch)
npm run build      # compile TypeScript to dist/
npm start          # run compiled server (node dist/server.js)
npm run worker     # run the session worker (node dist/worker.js)
node server.mjs    # legacy fixture server (testing/index.html)
npm test           # node --test (see test/)
```

### Rebuild the React player

The player source lives in `site-src/player.tsx` and is bundled with esbuild (already committed as `site/player.js` + `site/player.css`):

```bash
npx esbuild site-src/player.tsx --bundle --format=esm --jsx=automatic \
  --outfile=site/player.js --loader:.css=css
```

## API endpoints

| Method | Endpoint | Returns |
|---|---|---|
| `GET` | `/v1/search?q=inception` | TMDB multi-search: movies and series with posters |
| `GET` | `/v1/trending?type=all\|movie\|tv` | This week's trending titles |
| `GET` | `/v1/netflix?type=movie\|tv&page=1` | Netflix catalog (~4,900 films, ~3,000 series) |
| `GET` | `/v1/browse?meta=1&limit=90` | Source-site homepage catalogue, title-enriched |
| `GET` | `/v1/play?title=…&year=…&type=movie\|tv&season=&episode=` | Resolve any title to a streamable HLS URL |
| `GET` | `/v1/movies/:tmdbId` | Movie play URL by TMDB id |
| `GET` | `/v1/tv/:tmdbId/seasons` | Series season list |
| `GET` | `/v1/tv/:tmdbId/seasons/:s/episodes` | Episode list for a season |
| `GET` | `/v1/tv/:tmdbId/play?season=&episode=` | Direct series play (defaults 1/1) |
| `GET` | `/v1/tv/:tmdbId/seasons/:s/episodes/:e` | Episode play URL |
| `GET` | `/v1/item/:id` · `/item/:id/episodes` · `/item/:id/play` | Play by catalogue id |
| `GET` | `/v1/subs/:tmdbId?type=&season=&episode=&lang=en` | OpenSubtitles autofetch as WebVTT |
| `GET` | `/v1/stream/:token/:episodeId.m3u8` | Rewritten HLS master manifest |
| `GET` | `/v1/stream/:token/:episodeId/:kind/:payload` | Proxied segments, manifests, subtitles |
| `POST` | `/ingest` | Push a captured session `{ cookies, userAgent?, tHash?, ... }` |

All endpoints are CORS-open and return JSON (stream endpoints return media).

## Capturing a session

Playback requires a live NetMirror session (cookies + `t_hash`). Two options:

1. **Browser extension** — load `extension/` as an unpacked Chrome extension, browse `net*.cc`, and it pushes cookie/token changes to the adapter (`/ingest`). Set the adapter base URL in the popup (use your `PUBLIC_BASE` when deployed remotely).
2. **Manual ingest** — `POST /ingest` with the captured cookie header and tokens (see `extension/capture.js` for the payload shape).

Sessions refresh `t_hash` automatically via `p.php`; active sessions stay alive while in use.

## Public exposure

For testing without a domain, run a Cloudflare quick tunnel:

```bash
cloudflared tunnel --url http://localhost:3000
```

Then set `PUBLIC_BASE=https://<tunnel-host>` in `.env` and restart — all generated stream URLs will be publicly reachable. Quick-tunnel URLs are ephemeral; use a named tunnel or a real host for production.

## Project layout

```
src/         TypeScript server (Express): routes, proxy, netmirror client, TMDB, subs, store, worker
site/        Static website + bundled player (player.js / player.css generated)
site-src/    React player source (esbuild entry)
extension/    Chrome extension for session capture
testing/     Bench pages (player.html, ingest.html, index.html)
test/        node --test suites
test-*.mjs   Playwright/manual verification scripts
docs/        Design + research notes
```

## Notes

- Upstream rate limits are per-IP and time-based; the adapter self-throttles and backs off, but avoid hammering resolve endpoints in loops.
- Only titles present in the source catalogue resolve; unreleased/foreign titles return `not_in_catalogue`.
- For personal use. Take-down requests honoured.
