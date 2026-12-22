# A song that loses the signal

Read before you edit `lib/signal-wait.ts`, `components/SignalLine.tsx`, or in `contexts/AudioContext.tsx`: the signal
functions (`waitForSignal`, `signalReload`, `signalGiveUp`, `holdPlace`, `afterFailedAttempts`), `handleError`,
`handlePause`, `checkForStall`, `pause`, `resume` and `seek`.

Chad, 2026-12-22: "Wait a little but don't let it stop the app from working". Before that, a lost signal looked like a
dead file: the player skipped after 300 ms (an error) or about 24 s (a stall), the next song failed too, and it ran
through the album.

## What it does

- **It waits at most `SIGNAL_WAIT_MS` (45 s), and Boost Me Bitch has the same number.** The song, its place and the Pause
  button stay. One line says "Waiting for signal". When there is sound again at that place, the wait is over.
- **After the wait it never runs through the album** (`afterSignalWait`): a downloaded later song plays; else it stops, and
  Play goes on from the place. One song may be skipped when our server answers and the song's host never sent a byte.
- **Pause, Stop, another song, Next and Previous end it at once**, and nothing starts later. Those paths call
  `clearSignal()` or `signalWait.cancel()`. A new way to start or stop a song must do so too. `pause()` on the element is not
  enough: Chrome has paused a broken element already, so no `pause` event comes (Next on the last shuffled song).
- **Not a reaction to `navigator.onLine`.** The app shows no offline page and moves nobody (skill `downloads`). Only the
  song that plays now is tried again; `online` and a return to the screen are hints to try now.

## A lost signal or a dead file

- **The browser cannot tell them apart.** With no network, `play()` rejects with `NotSupportedError` and the element has
  error code 4, exactly as for a 404. So `serverAnswers()` asks our own `/api/version`: an answer means that the file is
  dead, and it is skipped at once, as #333 wants. The service worker does not cache `/api/*`; keep it so for this route.
- A song that already played is loaded again first (`media-error`). Two failed loads while the server answers make it
  dead, and so does a file that breaks at the same place three times.
- **Chrome pauses an element whose network failed: `error` (code 2), and then a `pause` event.** The first version read
  that `pause` as headphones pulled out, and the wait ended by itself. So `handlePause` looks at `element.error`, and
  `handleError` asks `isPlaying` and not `element.paused`.
- Chrome sends that error about 18 s after its data ran out. The stall check starts the wait after about 4 s.
- Chrome sends no `progress` event before the metadata. A song that has not begun gets 15 s before it is loaded again;
  a reload throws away what it has.

## No payment for silence

- **The element's clock is not the listener's place while a song waits or is loaded again.** `load()` sets it to 0 and may
  fire `timeupdate`. A `currentTime` of 0 in React state changes the VTS segment, and that is an auto boost. So
  `handleTimeUpdate` returns while `signalWait`, `heldPlaceRef` or `clockHeldRef` holds the clock, and the "missed chapters"
  handler does too. `showPlace()` marks a jump as a manual seek.
- `handleEnded` ignores an `ended` during a wait, except in the last second of the song: a broken load is no played song.
- `waitForSignal` clears the iOS advance timer, which boosts.
- **A host with no byte ranges starts the song at 0:00 again** (`moved`). `replayUntilRef` keeps the splits quiet up to the
  place that was reached, because they were paid. The first version paid them a second time. The tick that passes the
  place is quiet too: it may be the one that leaves a split that was paid. When in doubt, pay once too little.
- **On Android `lastNonZeroPositionRef` belongs to the song before, while the next one still loads.** `pause()` held that
  place for the new song; Play then started past its end, and a song that nobody heard was paid. Ask `listenerPlace()`.
- `npm run e2e:signal-wait` counts the payments with a stub wallet: one per song or segment, none for a wait or a retry.

## The element

- **A try uses the same element, with no `pause()` and no empty `src`** (`signalReload`): that gives the best chance to start
  again on a locked phone. On a hidden iPhone page an element without an error is not loaded again at all, because iOS
  refuses `play()` after `load()` there. When the browser refuses, the place is held and the return to the app starts it.
- **Play after a wait must reach `play()` inside the tap** (iOS). `resume()` → `waitForSignal('resume')` → `signalReload()`
  has no `await` before `play()`, except for a downloaded song. Keep it so.
- A `load()` sends no `pause` event. So a real `pause` event during a wait is the listener or the phone.
- The wait takes the playback session (`playbackSessionRef`). A play attempt that was still pending then ends, and its
  `playAlbum` returns true (`tookOver`): a page must not show an error for a song that waits, or that Pause stopped.

Not tested on a real iPhone or a locked Android phone.
