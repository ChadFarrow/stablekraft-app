---
name: audio-playback
description: "Use when working on audio playback behaviour in contexts/AudioContext.tsx: what happens at the end of an album, a track playing unprompted after switching apps, the wrong track title showing while different audio plays, currentTrackIndex, iOS PWA background audio, Android track transitions stalling when the screen is locked, the ping-pong dual audio element, a time display showing elapsed greater than total, a progress knob sliding off screen, or VTS (value time split) segment playback and chapter ticks."
---

# audio-playback

Playback state, track transitions and background audio. Payments triggered by playback (AutoBoost) live in `lightning-boost`; native Android keep-alive lives in `android-native`.

## Tests for this subsystem

```
npx tsx --test lib/playback-state.test.ts           # resume-where-you-left-off: session/position records
npx tsx --test lib/album-rewind.test.ts             # end-of-album rewind index (skips unavailable tracks)
npm run test:one -- lib/signal-wait.test.ts         # a song that loses the signal: wait, go on, give up
npm run e2e:signal-wait                             # the same in a real browser, on a production build
```

---

## End of Album — rewind the media, not just the index (`contexts/AudioContext.tsx`)
When an album finishes with repeat off, `playNextTrack` rewinds to the first **available** track (`resolveAlbumRewindIndex`, `lib/album-rewind.ts`; tests: `npx tsx --test lib/album-rewind.test.ts`) and cues it **paused at 0:00** via `cueTrackPaused`. The branch used to be `setIsPlaying(false); setCurrentTrackIndex(0);` and nothing else, which produced four distinct bugs — every one of them a consequence of moving state without moving the media.

- **There is no `currentTrack` in the context.** `GlobalNowPlayingBar`, `NowPlayingScreen` and `RadioPlayer` each independently derive `currentPlayingAlbum.tracks[currentTrackIndex]`, so the displayed title is a pure function of the index and is *not* tied to `audioElement.src`. Only `playAlbum` normally keeps the two in step. **Any new code path that moves `currentTrackIndex` must move the media too** — that decoupling is the whole bug family.
- **`setIsPlaying(false)` does not pause anything.** It is React state; the element keeps playing. Skipping past the last track kept the previous song audible while the UI showed track 1. Pause the element explicitly (both of them — see the ping-pong section).
- **`cueTrackPaused` is deliberately not `playAlbum`.** `playAlbum` autoplays, sets `hasUserInteracted`, clears `userInitiatedPauseRef`, flips shuffle off, runs the seamless/ping-pong transition and toasts through the offline gate. The cue does a bare `src` + `load()` into the **active** element (never repoint `activeAudioRef` — that is the ping-pong promotion's job alone). **Every failure path leaves the element empty on purpose**, so `resume()`'s `hasUsableSrc` check reads false and the next tap cold-starts through `playAlbum`.
- **`albumCompleteRef` exists because the visibility net would otherwise start track 2.** The element stays `ended` after an album finishes (`handlePause` swallows the pause that accompanies an end), so the foreground-return net at the top of the file re-entered `playNextTrack` — which, post-rewind, advances from index 0 to **track 2, unprompted, on every app switch**. A successful cue clears `ended` by itself; the ref covers the paths where the cue leaves the element empty. Do **not** overload `trackEndProcessedRef` for this — it is a per-track double-advance guard with three writers. Clear `albumCompleteRef` at all six restart sites (`playAlbum`, `playShuffledTrack`, `playTrack`, `resume`, `stop`, `handlePlay`).
- **`userInitiatedPauseRef.current = true` at album end is load-bearing.** The net's *second* branch auto-resumes anything `paused && src && !userInitiatedPause` — after the cue all three hold, so without it an app switch auto-plays track 1.
- **`lastNonZeroPositionRef.current = 0` is load-bearing.** `resume()` falls back to it when the element's `currentTime` is ~0, which a freshly cued element always is — leave it and the first tap on play starts track 1 and immediately seeks it to wherever the *last* track ended.
- **`handleError` must not auto-skip when `albumCompleteRef` is set.** A cue has no `play()` promise to fail on, so a dead URL surfaces as an `error` event, and the existing 300ms auto-skip would call `playNextTrack` from the rewound index — the same "track 2 plays unprompted" bug in a new costume. `playbackSessionRef` does not guard it (the error arrives after the cue's own bump).
- **Persistence**: a completed album has no resume point, so the branch deletes `PLAYBACK_POSITION_KEY`. Otherwise the position effect writes the last track's end position next to the rewound index and the next launch restores minutes into the wrong track.
- **Shuffle end-of-playlist does not rewind** — a shuffled queue's "first" item is an artifact of the last shuffle. It stays on the track that just played, but stops for real (pause both elements + the same three ref resets).

---

## A lost signal — wait 45 s, never run through the album (`lib/signal-wait.ts`)
Read `docs/signal-wait.md` before you touch `handleError`, `handlePause`, `checkForStall`, `pause`, `resume`, `seek`, or a path that starts or stops a song. In short: a lost signal and a 404 look the same to the browser, so the player asks our own server; the element's clock is not the listener's place during a wait (a wrong clock in state is a VTS payment); and every new start or stop must end a wait (`clearSignal()`).

---

## iOS PWA Background Audio (`contexts/AudioContext.tsx`)
Three-layer strategy: (1) preload at 15s before end, (2) proactive timer at 5s before end, (3) visibility change safety net. `trackEndProcessedRef` prevents double-advance. **Critical**: do not auto-resume if user explicitly paused. All three layers sit inside a `nextTrack` existence check, so none of them fire on the last track with repeat off — end of album is reached only via `handleEnded` or a manual/lock-screen Next.

- **Ask "does this element already hold this URL?" with `holdsSource()` (`lib/media-source.ts`), never `el.src === url`.** `el.src` reads back absolute and serialized, and every proxied track is the RELATIVE `/api/proxy-audio?url=…`, so the raw compare is false for most of the catalog and the code behind it reloads. Three places did: the 15s warm-up, the Android 5s idle preload, and the ping-pong `alreadyLoaded` reuse. `lib/media-source.test.ts` fails on any raw `.src ===` left in `AudioContext.tsx`.
- **The media listeners are bound ONCE; the handlers they call are refreshed after every render.** Three effects, in this order: *Media event handlers* (no dependency list — it rebuilds `handlePlay` … `handleWaiting` and stores them in `mediaHandlersRef`, so they always read the latest `chapters`, `isPlaying`, `radioMode`, `publishNip38StatusDebounced`; it binds nothing), *Media event listeners* (`[]` — 10 events × 3 elements, each listener calls `mediaHandlersRef.current[type]`), and *HLS teardown* (keyed on track, album, mode and queue). Until 2026-11-17 one effect did all three with `publishNip38StatusDebounced` in its deps, which depends on `currentTime`: on every `timeupdate` it removed and re-added all 27 listeners (101 + 101 calls a second while playing), rebuilt the 15s warm-up (~55 requests per song change; it now has its own effect, `dropPreloader`), and ran the HLS teardown — so pausing an HLS video destroyed its stream (src emptied, position 0, Play did nothing). **Do not add a dependency list to the handler effect** (it would freeze the handlers between its changes) **and do not put DOM work in it** (it runs ~4 times a second). Add a new media event to `MEDIA_EVENTS` and the handler table; TypeScript fails if one is missing. `lib/media-listeners.test.ts` pins the structure.
- **The iOS proactive advance timer is still cleared after every render, on purpose.** The old per-tick cleanup cleared it, so while the page renders it is cleared soon after it is set and can fire only when rendering stops — the iOS background case it was written for. #162 (`fireEarlyOnIOS`) was tuned on an iPhone with that in place. Letting the timer survive is a real change to iOS background playback: decide it separately, and test it on an iPhone.

---

## Android Background Audio — Ping-Pong Dual Element (`contexts/AudioContext.tsx`)
Android (Chrome / "add to home screen" PWA) drops `play()` when a track transition does `src=…; load(); play()` on the **same** `<audio>` element while the screen is locked — the `.load()` tears the element down and the follow-up `play()` counts as a fresh background autoplay, which Android blocks. Symptom: music stalls at every track boundary until the user wakes/foregrounds the phone (the visibility safety net was the only recovery). iOS is unaffected — it *relies* on the single-element seamless src-swap to keep its audio session warm.

Fix = **start the next track on a second `<audio>` element while the first is still playing**, then swap active + pause the old one — playback never fully stops, so Android doesn't block it. **Android-gated; iOS/desktop keep the single-element path untouched.**

- **Two audio elements**: `audioRef` (`#stablekraft-audio-player`) + `audioRefB` (`#stablekraft-audio-player-b`). `activeAudioRef` points at the current one; **it is only ever repointed inside the Android ping-pong branch**, so on iOS/desktop `getActiveAudioEl()` always === `audioRef.current`.
- **`getActiveAudioEl()` / `getIdleAudioEl()`** are the indirection. **Every "current playback element" access must go through `getActiveAudioEl()`** (never raw `audioRef.current`) — pause/resume/seek/stall-detection/media-session/NIP-38/visibility-safety-net all do. The media-session `seekto` handler and `stop()` were the easy-to-miss ones (`stop()` pauses **both** audio elements).
- **Listener guard**: media event listeners bind to **both** audio elements; each handler early-returns via `shouldProcess(e)` unless `e.currentTarget` is the true current element (`getActiveAudioEl()`, or the video el in video mode). Without this the idle element's preload events (`loadedmetadata`, etc.) would drive state — e.g. seek the active element to `startTime`.
- **Preload**: at 5s the cross-element preload targets `getIdleAudioEl()` on Android audio→audio (previously a no-op since `nextElement === currentElement`); `attemptPingPongPlayback` reuses it if `readyState >= 2`.
- **Transition path**: `attemptPingPongPlayback(track, album, sessionId)` runs **before** `attemptSeamlessPlayback` in both `playAlbum` and `playShuffledTrack`, gated `isAndroidRef.current && !isVideoMode`. Audio-only (returns false for video/HLS → falls through). On failure it falls through to the existing seamless/full path (no regression). A platform-neutral stopgap (reassert `playbackState='playing'` + one `NotAllowedError` retry, no second `load()`) also lives in `attemptSeamlessPlayback`.
- **Promotion must adopt the new element's clock** (issue #166). `handleLoadedMetadata` is gated by `shouldProcess()`, which rejects events from an element while it is idle — and the incoming element is *always* idle when its metadata arrives, in both the preloaded and the fresh-`load()` path. So the promotion in `attemptPingPongPlayback` explicitly `setDuration(idle.duration)` + syncs `currentTime`/`currentTimeRef`, and a **`durationchange` listener** (bound to both audio elements + video, same `shouldProcess` guard) self-heals metadata that resolves after the swap. Without these, `duration` stays pinned to the *previous* track for the whole song — the time label reads wrong and the progress knob slides off screen. Symptom on device: elapsed exceeding total (e.g. `1:31 / 1:20`).
- **Clamp anything derived from `duration`.** `progress = (currentTime / duration) * 100` drives both the fill width and the knob's `left`, so an over-100% value translates the knob off the right edge. Clamped in `NowPlayingScreen`, `RadioPlayer`, `DatabaseMusicPlayer`. `navigator.mediaSession.setPositionState` reads `currentElement.duration` directly and was never affected — only React state.
- **Verification is device-only**: the locked-screen autoplay policy does not reproduce on desktop/emulator. Test on a physical Android phone + Bluetooth earbuds, screen locked, ≥3 auto boundaries untouched; watch logs for `✅ Ping-pong transition succeeded` and no background `NotAllowedError`.

---

## VTS (Value Time Splits) Playback (`components/NowPlayingScreen.tsx`)
VTS podcasts embed `<podcast:valueTimeSplit>` segments mapping time ranges to different tracks/artists. Features: chapter tick marks on progress bar, per-song favoriting via `remoteItem`, V4V blending (`remotePercentage` splits between song and show recipients, deduped by address, `isHost` flag for grouping). GUID collision detection via `chapterTitle` param to `/api/lightning/value-splits`. When VTS blending produces both song and show recipients, BoostButton shows **Song/Show section headers** sorted track-first.

- **VTS extraction** (`lib/rss-parser-db.ts`): `applyParsedItemFields` applies chapters, VTS, and other parsed fields. **VTS remoteItem interface** (`lib/podcast-types.ts`): `feedGuid`, `itemGuid`, `medium`.
- **XML entity gotcha**: `parseItemV4VFromXML` finds the item's raw block by its title, and the title it holds is the parser's DECODED one. That lookup is `findItemBlockByTitle` (`lib/feeds/item-block.ts`), shared with the persons, images and funding item parsers: it decodes each raw `<title>` (`&apos;`, `&quot;`, `&#39;`, `&#8217;` …, CDATA unwrapped) and compares text to text, ignoring case. The four copies before it re-encoded only `&`, `<` and `>`, so a track titled with an apostrophe found no block and boosted on the ALBUM's split instead of its own (2026-11-01). Tests: `npx tsx --test lib/feeds/item-block.test.ts`.
- **Chapters fallback**: `fetchChapters()` fetches from `podcast:chapters` URL. If the `reflex.livewire.io` proxy returns 400, it extracts the direct URL from the proxy path (`.../chapters/https://actual-url.json`) and retries.
