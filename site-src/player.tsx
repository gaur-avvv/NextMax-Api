import { createRoot } from 'react-dom/client';
import { useEffect, useRef, useState } from 'react';
import { VideoPlayer, VideoSkin, usePlayer } from '@videojs/react/video';
import { HlsJsVideo } from '@videojs/react/media/hlsjs-video';
import '@videojs/react/video/skin.css';

// @ts-nocheck

const SUB_KINDS = new Set(['subtitles', 'captions']);
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const SKIP_SEC = 10;

// Persisted viewer preferences
const LS = { quality: 'nm.pref.quality', audio: 'nm.pref.audio', subs: 'nm.pref.subs', rate: 'nm.pref.rate', buffer: 'nm.pref.buffer' };
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, String(v)); } catch {} };

// hls.js buffer presets. Engine options are only read when the playback engine
// is built, so a preset applies on the next source load — never mid-stream.
const BUFFER_PRESETS = {
  // Upstream purges segments in ~90s bursts — the buffer must be deeper than
  // the longest expected dead window or every burst freezes playback.
  low:    { maxBufferLength: 90,  maxMaxBufferLength: 240,  backBufferLength: 60,  maxBufferSize: 120 * 1024 * 1024 },
  normal: { maxBufferLength: 240, maxMaxBufferLength: 900,  backBufferLength: 180, maxBufferSize: 480 * 1024 * 1024 },
  high:   { maxBufferLength: 420, maxMaxBufferLength: 1800, backBufferLength: 300, maxBufferSize: 960 * 1024 * 1024 },
};
// Seed ABR from the real radio (Network Information API) instead of a
// constant — WiFi vs cellular can differ 50x. 500k is hls.js's default anyway.
const seedEstimate = () => {
  const dl = (navigator as any).connection?.downlink;
  if (typeof dl === 'number' && dl > 0) return Math.min(Math.max(dl * 1e6 * 0.7, 300_000), 8_000_000);
  return 800_000;
};

const bufferConfig = () => ({
  ...BUFFER_PRESETS[lsGet(LS.buffer, 'normal')] ?? BUFFER_PRESETS.normal,
  // Upstream CDNs purge segments in bursts that can last minutes; give hls.js
  // enough rope to ride them out before it escalates to a fatal error (which
  // pops the skin's error dialog and stops playback).
  fragLoadingMaxRetry: 30,
  fragLoadingRetryDelay: 1000,
  fragLoadingMaxRetryDelay: 8000,
  manifestLoadingMaxRetry: 8,
  levelLoadingMaxRetry: 8,
  // Start at an estimate seeded from the actual connection, then let ABR ramp
  // up as real throughput is measured. capLevelToPlayerSize is meaningless on
  // 3x-DPR phones without ignoreDevicePixelRatio — a 400px-wide player still
  // reports 1200 physical px and would pull 1080p it can't show.
  startLevel: -1,
  testBandwidth: true,
  abrEwmaDefaultEstimate: seedEstimate(),
  abrEwmaDefaultEstimateMax: 8_000_000,
  capLevelToPlayerSize: true,
  ignoreDevicePixelRatio: true,
  capLevelOnFPSDrop: true,
});

const trackLabel = (t) => t.label || t.language || t.id || 'Track';
const mediaEl = () => (window as any).__nmVideo as HTMLVideoElement | null;

function skip(sec: number) {
  const v = mediaEl();
  if (!v) return;
  v.currentTime = Math.max(0, Math.min(v.duration || Infinity, v.currentTime + sec));
}

function Controls({ src, dims }) {
  const store = usePlayer();
  const renditions = usePlayer((s) => s.videoRenditionList) ?? [];
  const audioTracks = usePlayer((s) => s.audioTrackList) ?? [];
  const textTracks = usePlayer((s) => s.textTrackList) ?? [];
  const rate = usePlayer((s) => s.playbackRate) ?? 1;

  const subs = textTracks.filter((t) => SUB_KINDS.has(t.kind));
  const activeSub = subs.find((t) => t.mode === 'showing');
  const activeAudio = audioTracks.find((t) => t.enabled) ?? audioTracks[0];
  const selectedRendition = renditions.find((r) => r.selected);

  // Restore persisted selections once per source, when lists populate.
  const restoredFor = useRef('');
  useEffect(() => {
    if (!src || restoredFor.current === src) return;
    const ready = renditions.length > 0 || audioTracks.length > 0 || subs.length > 0;
    if (!ready) return;
    restoredFor.current = src;

    const q = lsGet(LS.quality, 'auto');
    if (q !== 'auto' && store?.selectVideoRendition) {
      const r = renditions.find((x) => x.id === q) ?? renditions.find((x) => String(x.height) === q.replace('p', ''));
      store.selectVideoRendition(r?.id ?? 'auto');
    }
    const a = lsGet(LS.audio, '');
    if (a && store?.selectAudioTrack) {
      const t = audioTracks.find((x) => x.language === a) ?? audioTracks.find((x) => x.id === a);
      if (t) store.selectAudioTrack(t.id);
    }
    const sb = lsGet(LS.subs, '');
    if (store?.selectSubtitlesTrack) {
      if (sb === 'off' || sb === '') {
        if (sb === 'off') store.selectSubtitlesTrack(null);
      } else {
        const t = subs.find((x) => x.language === sb) ?? subs.find((x) => x.id === sb);
        if (t) store.selectSubtitlesTrack(t.id);
      }
    }
  }, [src, renditions, audioTracks, subs, store]);

  // Persist choices as they change (only after prefs were restored for this src).
  const prefsReady = !!src && restoredFor.current === src;
  useEffect(() => {
    if (!prefsReady) return;
    if (selectedRendition) lsSet(LS.quality, selectedRendition.id ?? `${selectedRendition.height}p`);
    else if (renditions.length) lsSet(LS.quality, 'auto');
  }, [selectedRendition?.id, renditions.length, prefsReady]);
  useEffect(() => {
    if (!prefsReady || !activeAudio) return;
    lsSet(LS.audio, activeAudio.language ?? activeAudio.id);
  }, [activeAudio?.id, activeAudio?.language, prefsReady]);
  useEffect(() => {
    if (!prefsReady) return;
    lsSet(LS.subs, activeSub ? (activeSub.language ?? activeSub.id) : 'off');
  }, [activeSub?.id, prefsReady]);
  // Speed preference: desiredRate survives engine resets on source change.
  const desiredRate = useRef(Number(lsGet(LS.rate, '1')) || 1);
  const srcAt = useRef(0);
  useEffect(() => { srcAt.current = src ? Date.now() : 0; }, [src]);

  const rateFirst = useRef(true);
  useEffect(() => {
    if (rateFirst.current) { rateFirst.current = false; return; }
    // Within 15s of a source change, a rate mismatch is the engine resetting
    // playbackRate — push the saved preference back instead of persisting it.
    if (srcAt.current && Date.now() - srcAt.current < 15000 && Math.abs(rate - desiredRate.current) > 0.001) {
      try { store?.setPlaybackRate?.(desiredRate.current); } catch {}
      return;
    }
    desiredRate.current = rate;
    lsSet(LS.rate, rate);
    const v = mediaEl();
    if (v && Math.abs(v.playbackRate - rate) > 0.001) v.playbackRate = rate;
  }, [rate]); // eslint-disable-line react-hooks/exhaustive-deps

  // Restore saved speed on first mount. The store attaches in a parent effect
  // that runs after this one, so retry until the action stops throwing NO_TARGET.
  useEffect(() => {
    const saved = desiredRate.current;
    if (saved === 1) return;
    let tries = 0;
    let timer: any;
    const apply = () => {
      try {
        if (store?.setPlaybackRate) store.setPlaybackRate(saved);
        else {
          const v = mediaEl();
          if (v) v.playbackRate = saved;
        }
      } catch {
        if (++tries < 30) timer = setTimeout(apply, 100);
      }
    };
    timer = setTimeout(apply, 60);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Auto-fetch OpenSubtitles when the stream carries no subtitle tracks.
  useEffect(() => {
    (window as any)._autoSubDone = false;
    const id = setTimeout(() => {
      const w = window as any;
      if (w._ctx?.tmdbId && subs.length === 0 && !(w._osCues?.length)) {
        w._autoSubDone = true;
        w.dispatchEvent(new Event('nm:fetch-subs'));
      }
    }, 4000);
    return () => clearTimeout(id);
  }, [src, subs.length]);

  useEffect(() => { (window as any).__nmStore = store; }, [store]);

  return (
    <div className="pbar">
      <button type="button" className="nm-skip-btn" onClick={() => skip(-SKIP_SEC)} title="Back 10 seconds">‹10</button>
      <button type="button" className="nm-skip-btn" onClick={() => skip(SKIP_SEC)} title="Forward 10 seconds">10›</button>
      <label>
        Quality{' '}
        <select
          value={selectedRendition?.id ?? 'auto'}
          onChange={(e) => {
            lsSet(LS.quality, e.target.value);
            store?.selectVideoRendition?.(e.target.value);
          }}
        >
          <option value="auto">Auto</option>
          {renditions.map((r) => (
            <option key={r.id} value={r.id}>
              {r.height ? `${r.height}p` : `${r.width}x${r.height}`}
              {r.bitrate ? ` · ${Math.round(r.bitrate / 1000)}k` : ''}
            </option>
          ))}
        </select>
      </label>
      <label>
        Audio{' '}
        <select
          value={activeAudio?.id ?? ''}
          onChange={(e) => {
            const t = audioTracks.find((x) => x.id === e.target.value);
            lsSet(LS.audio, t?.language ?? e.target.value);
            store?.selectAudioTrack?.(e.target.value);
          }}
          disabled={audioTracks.length === 0}
        >
          {audioTracks.length === 0 && <option value="">Default</option>}
          {audioTracks.map((t) => (
            <option key={t.id} value={t.id}>
              {trackLabel(t)}
              {t.language ? ` (${t.language})` : ''}
            </option>
          ))}
        </select>
      </label>
      <label>
        Subs{' '}
        <select
          value={activeSub?.id ?? 'off'}
          onChange={(e) => {
            const t = subs.find((x) => x.id === e.target.value);
            lsSet(LS.subs, e.target.value === 'off' ? 'off' : (t?.language ?? e.target.value));
            store?.selectSubtitlesTrack?.(e.target.value === 'off' ? null : e.target.value);
          }}
          disabled={subs.length === 0}
        >
          <option value="off">Off</option>
          {subs.map((t) => (
            <option key={t.id} value={t.id}>
              {trackLabel(t)}
              {t.language ? ` (${t.language})` : ''}
            </option>
          ))}
        </select>
      </label>
      <label>
        Speed{' '}
        <select
          value={rate}
          onChange={(e) => {
            const v = Number(e.target.value);
            desiredRate.current = v;
            lsSet(LS.rate, v);
            if (store?.setPlaybackRate) store.setPlaybackRate(v);
            else {
              const el = mediaEl();
              if (el) el.playbackRate = v;
            }
          }}
        >
          {SPEEDS.map((s) => (
            <option key={s} value={s}>
              {s}×
            </option>
          ))}
        </select>
      </label>
      <label>
        Buffer{' '}
        <select
          defaultValue={lsGet(LS.buffer, 'normal')}
          onChange={(e) => {
            lsSet(LS.buffer, e.target.value);
            // Applies when the next stream loads — rebuilding the engine now
            // would interrupt current playback.
          }}
          title="Buffer preset — applies to the next stream"
        >
          <option value="low">Low</option>
          <option value="normal">Normal</option>
          <option value="high">High</option>
        </select>
      </label>
      <span id="stats">{dims}</span>
    </div>
  );
}

function App() {
  const [src, setSrc] = useState('');
  const [hlsCfg, setHlsCfg] = useState(bufferConfig);
  const [dims, setDims] = useState('');
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const h = (e: Event) => {
      setSrc((e as CustomEvent<string>).detail ?? '');
      setHlsCfg(bufferConfig());
    };
    window.addEventListener('nm:set-source', h);
    return () => window.removeEventListener('nm:set-source', h);
  }, []);

  useEffect(() => {
    (window as any).__nmVideo = videoRef.current;
  });

  // Double-tap / double-click: left half = -10s, right half = +10s.
  const onDoubleTap = (e: React.MouseEvent) => {
    const el = stageRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    skip(e.clientX - r.left < r.width / 2 ? -SKIP_SEC : SKIP_SEC);
  };

  return (
    <div className="nm-stage" ref={stageRef} onDoubleClick={onDoubleTap}>
      <VideoPlayer>
        <VideoSkin style={{ display: 'block', width: '100%', aspectRatio: '16/9', background: '#000' }}>
          <HlsJsVideo
            ref={videoRef}
            // null (not {src:''}) when idle: an empty-src source object makes
            // the adapter attempt a load, fail, and pop the error dialog on
            // page open / teardown.
            source={src ? {
              src,
              type: 'application/vnd.apple.mpegurl',
              preferPlayback: 'mse',
              engine: { hlsJs: hlsCfg },
            } : null}
            playsInline
            crossOrigin="anonymous"
            onLoadedMetadata={(e: any) => {
              const v = e.target as HTMLVideoElement;
              if (v.videoHeight) setDims(`${v.videoWidth}x${v.videoHeight}`);
            }}
          />
        </VideoSkin>
        <Controls src={src} dims={dims} />
      </VideoPlayer>
    </div>
  );
}

const el = document.getElementById('nm-player');
if (el) createRoot(el).render(<App />);
