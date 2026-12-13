# Hybrid External HLS Demo Player Implementation Plan

> For agentic workers: REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (- [ ]) syntax for tracking.

Goal: Add a playable external HLS demo path to the existing OMSS test page while preserving the local adapter-source debugger.

Architecture: Keep the implementation in the existing dependency-free static page. Add a separately labelled demo-stream control and route both the external URL and OMSS source through one HLS.js lifecycle with reset-before-load, native-HLS fallback, and visible diagnostics. Do not modify the fixture server or introduce a proxy for external URLs.

Tech Stack: Static HTML/CSS/JavaScript, HLS.js 1.5.17 CDN, browser Media Source Extensions/native HLS, Node.js 20 fixture server.

## Global Constraints

- Use one static file: testing/index.html; do not add a framework, bundler, or runtime dependency.
- Default demo URL: https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8.
- External demo requests are direct browser requests; never attach NetMirror cookies, tokens, authorization headers, or session data.
- Keep server.mjs and the existing fixture route contract unchanged.
- Preserve the OMSS response traversal data.sources?.[0]?.url.
- Destroy the previous HLS controller and reset the video element before every new load.
- Keep the existing localStorage convention with keys prefixed by omss_test_.
- Report unsupported URLs, unsupported playback, HLS errors, and autoplay failures visibly in #playerLog.

---

### Task 1: Add the external demo controls and persisted state

Files:
- Modify: testing/index.html:96-115 for the player panel controls.
- Modify: testing/index.html:235-237 for configuration persistence.

Interfaces:
- Consumes: existing #playerVideo, #playerLog, CONFIG_KEYS, loadState(), and saveState().
- Produces: #demoStreamUrl input with the verified default URL and a Load demo stream button that calls loadDemoStream().

- [ ] Step 1: Add the controls beside the existing adapter-player button

Add a labelled external-stream group inside the existing HLS Player Debugger card, before the video element:

1. Add the label text: Playable Demo Stream (external HLS).
2. Add an input with type=url, id=demoStreamUrl, value=https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8, and autocomplete=off.
3. Add a button with type=button, onclick=loadDemoStream(), and text Load demo stream.
4. Add a short note explaining that the URL is fetched directly by the browser and is separate from the local OMSS fixture.

Keep the existing Load source in player button unchanged in purpose.

- [ ] Step 2: Include the new input in state persistence

Change the CONFIG_KEYS declaration to include demoStreamUrl:

    const CONFIG_KEYS = ['baseUrl', 'platform', 'movieId', 'providerId', 'moviePlatform', 'tvId', 'tvSeason', 'tvEpisode', 'tvPlatform', 'refreshId', 'proxyId', 'proxyPlaylist', 'proxyBase', 'sessionToken', 'upstreamManifest', 'demoStreamUrl'];

Do not change the omss_test_ prefix or the existing load/save loop. Confirm that the input exists before loadState() executes, as it does for the existing controls.

- [ ] Step 3: Run a static browser check

Run the page through the local server and inspect the Movies tab. Confirm the external label, URL, button, and note are visible, and confirm the input value is restored after a reload.

Expected: the default URL is visible on first load; after editing and reloading, the edited URL remains because localStorage key omss_test_demoStreamUrl is used.

---

### Task 2: Refactor player lifecycle and add external HLS loading

Files:
- Modify: testing/index.html:306-371, replacing the current player state and loadSource() implementation.
- Modify: testing/index.html:51-52 only if the new control group needs a small layout rule; retain the existing visual system.

Interfaces:
- Consumes: api(), #demoStreamUrl, #baseUrl, #playerVideo, #playerLog, and the global Hls object.
- Produces: resetPlayer(), loadDemoStream(), attachHls(sourceUrl, sourceKind), and the preserved loadSource() adapter flow.

- [ ] Step 1: Add deterministic reset and logging helpers

Keep let activeHls = null and add:

    function resetPlayer() {
      activeHls?.destroy();
      activeHls = null;
      const video = document.getElementById('playerVideo');
      video.pause();
      video.removeAttribute('src');
      video.load();
      document.getElementById('playerLog').textContent = 'Player is idle.';
    }

Retain logPlayer(message, type) and use it for every player status. Do not log cookies, tokens, or authorization values.

- [ ] Step 2: Centralize HLS.js and native-HLS attachment

Add attachHls(sourceUrl, sourceKind) with this behavior:

1. Get the video element and call resetPlayer() before creating the new controller.
2. If window.Hls && Hls.isSupported() is true, create activeHls = new Hls({ xhrSetup }).
3. In xhrSetup, parse the request URL and compare its origin with the configured adapter base origin. Log Adapter resource only when the request is same-origin with the configured adapter and its pathname contains /v1/proxy/. For an external demo, log External demo resource rather than treating it as an adapter violation.
4. Register Hls.Events.ERROR; include detail.type, detail.details, detail.fatal, and detail.response?.code when present. For FRAG_PARSING_ERROR on the local fixture, log that the fixture bytes are placeholders and not playable media, rather than implying the player code is broken.
5. Register Hls.Events.MANIFEST_PARSED; log the source kind and call video.play(), converting an autoplay rejection into a warning.
6. Call activeHls.loadSource(sourceUrl) and activeHls.attachMedia(video).
7. Otherwise, if video.canPlayType('application/vnd.apple.mpegurl') returns a supported value, set video.src = sourceUrl, register one loadedmetadata listener, and attempt playback with the same warning handling.
8. If neither path is supported, throw: This browser does not support HLS playback through Media Source Extensions or native HLS.

Use sourceKind values External demo and OMSS adapter in logs.

- [ ] Step 3: Add the external demo loader

Add loadDemoStream():

    async function loadDemoStream() {
      const input = document.getElementById('demoStreamUrl').value.trim();
      let url;
      try {
        url = new URL(input);
      } catch {
        logPlayer('Enter a valid absolute HTTP(S) HLS URL.', 'error');
        return;
      }
      if (!['http:', 'https:'].includes(url.protocol)) {
        logPlayer('The demo stream must use HTTP or HTTPS.', 'error');
        return;
      }
      saveState();
      resetPlayer();
      logPlayer('Loading External demo: ' + url.href);
      try {
        attachHls(url.href, 'External demo');
      } catch (error) {
        logPlayer('External demo error: ' + error.message, 'error');
      }
    }

Do not call api() from this function. The input URL must be the direct HLS source.

- [ ] Step 4: Keep and harden the OMSS adapter loader

Update loadSource() so it continues to:

1. Read the numeric movieId and call api(`/v1/movies/${encodeURIComponent(id)}?platform=${encodeURIComponent(platform)}`).
2. Reject non-OK responses with their HTTP status.
3. Read const source = data?.sources?.[0]; and reject missing source.url with SourceResponse is missing sources[0].url.
4. Resolve relative URLs against the adapter response URL.
5. Call attachHls(sourceUrl, 'OMSS adapter').
6. Preserve the visible quality and response-ID diagnostics.

The loader must not fall back to data.url.

- [ ] Step 5: Test lifecycle and error paths in the browser

With the fixture server running:

1. Click Load demo stream; expected logs include External demo and a manifest/playback result.
2. Click Load source in player; expected logs include OMSS adapter, local adapter resource messages, and a clear non-playable-fixture HLS/media error instead of a JavaScript exception.
3. Alternate between the two buttons twice; expected: no stale source, no duplicate controller error, and only one active HLS controller.
4. Enter javascript:alert(1) and click the demo button; expected: visible validation error and no navigation or fetch.

---

### Task 3: Run the existing automated tests and final browser validation

Files:
- Test: test/server.test.mjs (run unchanged).
- Validate: testing/index.html and server.mjs.

Interfaces:
- Consumes: the completed static player and fixture server.
- Produces: test output and browser evidence for the acceptance criteria; no server-code changes.

- [ ] Step 1: Run the existing Node test suite

From C:\Users\Dell\Projects\netmirror-omss-adapter, run:

    npm test

Expected: all existing tests pass; the fixture server contract remains unchanged.

- [ ] Step 2: Start the local fixture server

Run:

    npm start

Open testing/index.html in Chrome with the adapter base URL set to http://localhost:3000. Do not expose the server beyond localhost.

- [ ] Step 3: Validate the desktop experience

At a desktop viewport:

1. Confirm the first screen shows the OMSS controls and the player panel without clipping.
2. Load the external demo and inspect the player log and browser console.
3. Load the adapter source and inspect the expected fixture-media diagnostic.
4. Click each tab and confirm the controls remain usable.

Expected: no uncaught console exceptions; external demo playback reaches manifest parsing; the adapter fixture reports its non-playable media limitation clearly.

- [ ] Step 4: Validate the mobile experience

At a mobile-width viewport:

1. Confirm the config controls wrap without horizontal overflow.
2. Confirm the video remains within the viewport.
3. Confirm the external URL input and load button remain reachable.

Expected: no clipped interactive controls or horizontal page overflow caused by the new player group.

- [ ] Step 5: Confirm state and boundary behavior

Reload after changing the demo URL and confirm it persists. Enter a blank or non-HTTP(S) URL and confirm the page reports validation feedback without changing the video source. Confirm no request headers contain NetMirror session data.

- [ ] Step 6: Record final checks

Report the exact npm test result, browser outcomes for the external demo and fixture adapter paths, any console errors, and any unverified behavior. Do not claim the fixture stream is playable; its bytes are intentionally placeholders.

## Implementation Notes

- The repository is not a Git repository in this workspace, so no commit step is included; save the changed HTML and design/plan documents directly.
- Do not modify the fixture server solely to make placeholder bytes appear playable. The external demo is the playable path, while the adapter path remains a contract and routing diagnostic.
