# NextMax API

A TypeScript/Express adapter that resolves movie and TV titles to proxied HLS streams, with a full TMDB-mapped API surface, multi-language audio, embedded subtitles, OpenSubtitles autofetch, and a built-in React video player website.

Streams are sourced from the NetMirror catalogue (`net*.cc` gateways) using a session captured by a companion browser extension. All playback goes through the adapter's proxy, which rewrites manifests and transcodes subtitles on the fly.

<img width="1864" height="1030" alt="image" src="https://github.com/user-attachments/assets/e4e022d7-606f-4680-86e4-d21d8d8ad75f" />
<img width="1864" height="1027" alt="image" src="https://github.com/user-attachments/assets/0e5e37c4-b1ad-45dc-82bd-d03192f12ea0" />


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

## Quick start (any OS)

Works on **Windows, macOS, and Linux**. You only need **Node.js 20+** — everything else is optional.

### Step 1 — Install Node.js 20+

Pick one:

- **Windows**: download the LTS installer from <https://nodejs.org> (or `winget install OpenJS.NodeJS.LTS`)
- **macOS**: `brew install node` (or the installer from <https://nodejs.org>)
- **Linux**: use your package manager or [NodeSource](https://github.com/nodesource/distributions), e.g. Ubuntu/Debian: `curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash - && sudo apt install -y nodejs`
- **Any OS with nvm**: `nvm install 20 && nvm use 20` (the repo ships a `.nvmrc`)

Verify: `node --version` should print `v20.x` or higher.

### Step 2 — Get the code and install

```bash
git clone https://github.com/gaur-avvv/NextMax-Api.git
cd NextMax-Api
```

Then run the setup script for your OS — it checks Node, installs dependencies, and creates `.env`:

| OS | Command |
|---|---|
| Windows (cmd) | `setup.bat` |
| Windows (PowerShell) | `.\setup.ps1` |
| macOS / Linux | `chmod +x setup.sh && ./setup.sh` |
| **Any OS** | `npm run setup` |

### Step 3 — Configure `.env`

Open `.env` and set at minimum:

```env
TMDB_API_KEY=your_tmdb_key_here
```

Get a free TMDB key at <https://www.themoviedb.org/settings/api>. Optional: `OPENSUBTITLES_API_KEY` (subtitle autofetch), `REDIS_URL` (defaults to in-memory), `PUBLIC_BASE` (public URL when deployed).

### Step 4 — Run

Development (hot reload):

```bash
npm run dev
```

Production (compile once, then serve):

```bash
npm run build
npm start
```

Open **http://localhost:3000** — the full website with the embedded player. The bench player is at `/testing/player.html`.

### Step 5 — Capture a session (required for playback)

Streams need a live NetMirror session:

1. Load `extension/` in Chrome: `chrome://extensions` → enable **Developer mode** → **Load unpacked** → select the `extension/` folder.
2. Browse any `net*.cc` site — the extension pushes cookies/tokens to the adapter automatically (set the adapter base URL in its popup when remote).
3. Or `POST /ingest` manually with the captured cookie header.

### Optional — test tooling

The Playwright-based `test-*.mjs` scripts need a one-time browser download:

```bash
npm run browsers
```

### Environment variables (`.env`)

| Variable | Required | Description |
|---|---|---|
| `PORT` | no | Server port (default `3000`) |
| `PUBLIC_BASE` | no | Fallback base URL for generated stream links — by default links are derived from the incoming request, so this is only needed to force a specific host |
| `REDIS_URL` | no | Redis connection string; falls back to in-memory store |
| `TMDB_API_KEY` | yes | TMDB API key for metadata/search/catalog endpoints |
| `NM_ORIGIN` | no | Upstream origin (default `https://net11.cc`) |
| `NM_USER_AGENT` | no | Fallback User-Agent (a rotating pool is used automatically) |
| `HEARTBEAT_MS` | no | Session heartbeat interval (default `60000`) |
| `PROXY_TOKEN_KEY` | no | Secret for signing stream tokens |
| `OPENSUBTITLES_API_KEY` | no | OpenSubtitles API key for `/v1/subs` autofetch (free at opensubtitles.com) |

## How to play a video

Playback works the same on the hosted site and on localhost — the only difference is the URL you open and where the session is captured.

### On the live site (`https://nm.nextmax.me`)

1. **Capture a session first** (one-time, repeats when it expires):
   - Install the extension: `chrome://extensions` → **Developer mode** → **Load unpacked** → select `extension/`.
   - Set the adapter base URL in the popup to `https://nm.nextmax.me`.
   - Browse any `net*.cc` site while logged in — the extension pushes fresh cookies to the adapter automatically. The popup shows `sid … · last capture … · boundTo=…` when it works.
2. Open **https://nm.nextmax.me**, search or browse the rails, click any title → **Play**.
3. For series, pick a season/episode — the player loads the HLS master through `/v1/stream/…` and proxies segments via `/v1/proxy/netmirror/…`.

### On localhost (`http://localhost:3000`)

1. `npm run dev` (or `npm run build && npm start`) with `.env` configured.
2. Load `extension/` unpacked, set the adapter base URL to `http://localhost:3000`, browse `net*.cc` — the extension captures against your local server.
3. Open **http://localhost:3000** and play exactly as on the live site. The bench player is at `/testing/player.html`.

### Playing without the UI (API)

Resolve any TMDB title to a streamable HLS URL:

```bash
# Any title by name — response JSON has sources[0].url (an HLS master)
curl "https://nm.nextmax.me/v1/play?title=Dune&year=2024&type=movie"

# Or by TMDB id
curl "https://nm.nextmax.me/v1/movies/693134"
curl "https://nm.nextmax.me/v1/tv/90228/play?season=1&episode=1"
```

Take `sources[0].url` from the JSON and feed it to any HLS player (VLC, mpv, hls.js). Catalogue ids from `/v1/browse` or `/v1/item/:id` also work via `/v1/item/:id/play`. Works identically on `http://localhost:3000` — just swap the host.

### When playback fails

- **`session_expired` / nothing plays** → re-capture: browse `net*.cc` in the browser again and let the extension push fresh cookies (or re-run the bookmarklet). Sessions live ~12 h of inactivity.
- **`manifest_not_found` / `content_removed` (502)** → the title isn't in the upstream catalogue, or upstream is rate-limiting. Retry in a few minutes; background retries re-scan automatically.
- **Video loads but no subtitles/audio** → tracks are embedded per-title; OpenSubtitles autofetch covers `/v1/subs/:tmdbId` when `OPENSUBTITLES_API_KEY` is set.

## Commands

```bash
npm run setup     # cross-platform setup (node check + npm install + .env)
npm run dev       # dev server with hot reload (tsx watch)
npm run build     # compile TypeScript to dist/
npm start         # run compiled server (node dist/server.js)
npm run worker    # run the session worker (node dist/worker.js)
npm run browsers  # one-time Playwright Chromium download for test scripts
node server.mjs   # legacy fixture server (testing/index.html)
npm test          # node --test (see test/)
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

Sessions are persisted to `data/sessions.json` (gitignored) and mirrored to Redis when available, so restarts don't log you out. Sessions refresh `t_hash` automatically via `p.php`; active sessions stay alive while in use.

## Deploy

The adapter is a long-running Node server, so it needs a real host or tunnel — serverless platforms (Vercel, Netlify, Cloudflare Pages) won't work for playback.

### Option A — Cloudflare named tunnel (free, keeps your PC as the host)

Gives you a permanent `https://media.yourdomain.com` URL pointing at `localhost:3000`. Requires a domain on Cloudflare's free plan.

```bash
# 1. Install cloudflared
#    Windows:  winget install Cloudflare.cloudflared
#    macOS:    brew install cloudflared
#    Linux:    https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/

# 2. Log in (opens a browser — pick your domain)
cloudflared tunnel login

# 3. Create a named tunnel
cloudflared tunnel create netmirror

# 4. Route a hostname to it — creates the DNS record automatically
cloudflared tunnel route dns netmirror media.yourdomain.com

# 5. Create %USERPROFILE%\.cloudflared\config.yml (Windows) or ~/.cloudflared/config.yml:
#    tunnel: <tunnel-id-from-step-3>
#    credentials-file: <path>\.cloudflared\<tunnel-id>.json
#    ingress:
#      - hostname: media.yourdomain.com
#        service: http://localhost:3000
#      - service: http_status:404

# 6. Run the tunnel (leave it running alongside the adapter)
cloudflared tunnel run netmirror
```

Then set in `.env` and restart the adapter:

```env
PUBLIC_BASE=https://media.yourdomain.com
```

Point the browser extension's adapter URL at the same `PUBLIC_BASE` so captured sessions reach the deployed instance.

### Option B — Quick tunnel (testing only)

```bash
cloudflared tunnel --url http://localhost:3000
```

Set `PUBLIC_BASE=https://<random>.trycloudflare.com` in `.env` and restart. The URL changes every run — fine for demos, not for production.

### Option C — VPS / always-on host

Any Linux box or container host works: `git clone`, `npm run setup`, set `.env`, `npm run build && npm start` under systemd/Docker/PM2. Set `PUBLIC_BASE` to the public URL and keep the server reachable on port 3000.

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
