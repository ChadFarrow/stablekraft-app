# Browser tests that do not sleep

Read this before you write or change an `e2e:*` script or a `*.browser-probe.mjs`.

Until 2026-12-27 these tests mostly slept: the processor was 11 to 38% busy in the slow ones. A fixed sleep is slow, and
it hides races of the test. Three ways out, in this order:

1. **Wait for the sign** that a person would wait for: a row in the menu, an event on the relay, a row in the database.
   Look every 100 to 200 ms. The check after it stays, so a sign that never comes is still red.
2. **Skip the app's own timers** with the page clock (below), where the check is that something does NOT happen, or where
   the app waits for a limit of its own.
3. **Run independent cases side by side**, each in a browser context of its own (storage) and with an account of its own.
   Each collects its lines (`AsyncLocalStorage`) and prints them at its end; a throw in a case is a red check.

**A part that signs in starts with its own account and with `reset`.** In `e2e:signers` the part `item-first` left two rows
in `favoriteTrack`, and `old-copy` used the same account: the page rightly published those two songs, and 7 checks went red
(2026-12-27). Each part alone was green, so run all parts together before a merge.

## Skip a wait: `clock.skip(ms)` in place of `sleep(ms)`

`scripts/page-clock.mjs` gives a page a clock that the script can move. It is the same file as in Boost Me Bitch, and
`lib/page-clock.test.ts` pins it.

```js
const clock = await pageClock(page);        // before the first load
await clock.skip(12_000, { rate: 10 });     // every timer of those 12 s, in order, in 1.2 s
await sleep(REST_MS);                       // 0.4 s of real time: what is on its way must arrive
```

Between two skips the clock runs at the real speed. A skip holds while the page loads, a fetch is out or a socket opens or
speaks, so a local relay that answers in 5 ms still beats the app's 8 s limit. `clock.skipUntil(test, ms)` skips until
`test` is true. `{ rate: 10 }` runs evenly, 10 times as fast: for a wait in which a signer, a relay or a song file answers.

**Keep the real time when:**

- **a sound plays.** The media element runs at the real speed. `e2e:signal-wait` skips only while the song waits.
- **a payment is on its way.** The 15 s row timer, the wallet's unlock and the limit of the fee are real seconds in
  `e2e:autoboost`; it skips only after every payment has its answer.
- **the server counts the time**, such as the 1.5 s between two requests to Wavlake (`e2e:wavlake-gate`).
- **the script delays the answer itself.** Wait with `clock.hold(ms)` there, which counts the page's time
  (`StandInSigner.wait`, `/slow` in `e2e:bunker-scan`): a plain `setTimeout` would come far too late for the page.
- **the page is behind another tab.** Chrome lets its timers fire once a second, so a skip there is slow.

**After a skip the page is ahead of the script.** Add `clock.ahead()` where the script dates something that is compared
with a time of the page. The server refuses a sign-in that is more than 5 minutes ahead (`CREATED_AT_SKEW_MS`).

**Not** Chrome's virtual time (`Emulation.setVirtualTimePolicy`): it knows nothing of the relay, the signer and the song
server in the script's process. **Not** a shorter limit in a test build, and **not** a faster `playbackRate`.

**When you change a wait:** the list of `ok` lines before and after must be the same. Plant a fault in the app that the old
test catches, and see the new one go red. Run it more than once: a skip shows races that a sleep hid.
