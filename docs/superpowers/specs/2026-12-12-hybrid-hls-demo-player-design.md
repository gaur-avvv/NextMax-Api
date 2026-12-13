# Hybrid External HLS Demo Player Design

Date: 2026-12-12
Project: OMSS Adapter Fixture Demo

## Goal

Add a playable external HLS demo path to the existing OMSS test page while preserving the adapter-source debugger. The external path is for validating browser playback and player diagnostics; it is not a NetMirror integration and must not send NetMirror session data upstream.

## Scope

### In scope

- Add a clearly labelled "Playable Demo Stream" control to the existing player panel.
- Provide a configurable public HLS URL with a known playable sample as the default.
- Load the external URL through the existing video element using HLS.js when Media Source Extensions are available.
- Fall back to native HLS when the browser advertises application/vnd.apple.mpegurl support.
- Destroy the previous HLS controller and reset the video element before every new load.
- Show player status/log messages for loading, manifest parsing, playback start, non-fatal warnings, fatal errors, and HTTP response codes when available.
- Keep the existing OMSS adapter flow, which resolves sources[0].url, separate from the external demo flow.
- Persist the external URL with the page's existing localStorage configuration mechanism.
- Verify the UI and both player paths in Chrome at desktop and mobile viewport sizes.

### Out of scope

- Replacing the fixture server's placeholder segment bytes with real media.
- Implementing live NetMirror scraping, session cookies, anti-bot handling, or upstream header injection.
- Passing cookies, authorization headers, or NetMirror tokens to the external demo URL.
- Adding a new framework, bundler, or runtime dependency; use the already bundled HLS.js CDN script and the existing dependency-free page.
- Adding a server-side proxy for arbitrary user-supplied URLs.

## User interface

The existing HLS Player Debugger remains inside the Movies tab. Add a second action group within that panel:

1. A label identifying the input as an external HLS demo URL.
2. A text input persisted as demoStreamUrl.
3. A button labelled Load demo stream.
4. A short note stating that the URL is fetched directly by the browser and is separate from the local OMSS fixture.
5. A status/log area shared with the existing player, with the active source type visible in messages.

The existing Load source in player button continues to load the first source from the OMSS response. The external demo button never calls the adapter API.

## Playback architecture

Use one controller variable, activeHls, for the current HLS.js instance.

- resetPlayer() destroys activeHls, clears the video source, calls video.load(), and resets the log.
- loadDemoStream() validates that the input is an absolute http: or https: URL, resets the player, and starts playback from that URL.
- loadSource() keeps the existing adapter request and uses data.sources?.[0]?.url; it resets the player before loading the returned source.
- attachHls(sourceUrl, sourceKind) creates HLS.js, registers request and error diagnostics, loads the source, and attaches it to the video element.
- If HLS.js is unavailable or unsupported, use the native HLS branch only when video.canPlayType('application/vnd.apple.mpegurl') returns a supported value; otherwise report an actionable unsupported-browser message.
- Autoplay failures are warnings rather than fatal player failures because browsers may require a user gesture.

The external demo path uses the URL as supplied and does not rewrite it. The adapter path continues to use the URL returned by the local fixture server. No new proxy route is introduced.

## Error handling

- Reject blank or non-HTTP(S) demo URLs before creating a player.
- Report fetch/API failures from the adapter path with the HTTP status.
- Report HLS error type, detail, fatality, and response code when available.
- Distinguish External demo, OMSS adapter, Adapter resource, and Non-adapter resource in logs so a test reader can tell which path ran.
- Keep error text in the page log and avoid logging cookies, authorization values, or opaque session tokens.

## State and compatibility

Add demoStreamUrl to CONFIG_KEYS so it follows the existing localStorage convention. Existing saved settings remain valid. The default value is https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8, availability-checked at design time with HTTP 200.

The implementation remains a single static HTML file and does not change the fixture server contract.

## Validation plan

1. Run npm test and confirm all existing server tests pass.
2. Start the fixture server with npm start and open testing/index.html.
3. Load the external demo stream and confirm the video element receives the source, HLS.js reports manifest parsing, and the log does not report a non-adapter proxy violation for that path.
4. Load the adapter source and confirm the request uses sources[0].url, local proxy resource requests are identified, and the fixture's non-playable bytes produce a clear HLS/media error rather than a JavaScript exception.
5. Exercise the tabs and confirm the external URL persists after reload.
6. Capture a desktop first-screen view and a mobile view, and inspect browser console errors.

## Acceptance criteria

- The external demo can be loaded from the page without editing source code.
- The adapter source debugger remains available and uses the OMSS response schema correctly.
- Switching between external and adapter paths does not leave stale HLS controllers or stale video sources.
- Unsupported URLs and unsupported playback environments produce visible diagnostics.
- Existing server tests pass unchanged.
- No NetMirror cookies, tokens, or authorization headers are added to the external demo request.
