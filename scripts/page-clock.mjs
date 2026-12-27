// A page clock that a test can move forward, so a script need not sleep through the app's own timers:
// `const clock = await pageClock(page)` before the first load, then `clock.skip(20_000)` where it said
// `sleep(20_000)`. docs/testing.md, "Skip a wait", says when NOT to use it. From Boost Me Bitch (same file name).
// `lib/page-clock.test.ts` pins it.
//
// Between skips the clock runs at the real speed. A skip fires every page timer that comes due, in order,
// each at its own time, and it HOLDS (the clock runs on at the real speed) while the page loads, a fetch is
// out, a socket opens or a socket just spoke. Without the hold a 4 s relay timeout beats an answer that is
// 5 ms away, and the test measures a dead relay.
//
// TWO SPEEDS. A plain skip goes as fast as the page can work. `{ rate: 10 }` gives each second of the page
// 0.1 s of ours, evenly: for a wait in which something outside the page answers (a signer, a song file).
//
// NOT CDP `Emulation.setVirtualTimePolicy`: it knows nothing of the relay, the signer and the song server in
// the script's own process, which run on the real clock.
//
// It moves `setTimeout`, `setInterval`, `Date`, `performance.now`, `AbortSignal.timeout`, `event.timeStamp`
// and the time a `requestAnimationFrame` callback gets. It does not move media, CSS animations, workers, the
// server or this process.

/** A request or a load that hangs this long (real ms) no longer holds a skip: a script
 *  that never answers one on purpose must still get to the app's timeout. */
export const HOLD_MAX_MS = 2000;

/** Real ms to wait after a skip, before a check that something did NOT happen. A skip holds for the page's
 *  fetches and sockets, not for a signer behind a CDP binding, a chunk that loads or the script's own relay. */
export const REST_MS = 400;

/** Runs IN THE PAGE before any page script: its arguments and browser globals only. */
export function installPageClock(holdMaxMs) {
  if (window.__pageClock) return;
  const RealDate = Date;
  const realTimeout = window.setTimeout.bind(window);
  const realClear = window.clearTimeout.bind(window);
  const realPerf = performance.now.bind(performance);
  const realFrame = window.requestAnimationFrame?.bind(window);
  let offset = 0;
  const now = () => realPerf() + offset;

  // --- timers. One real timer waits for the earliest of ours. ---
  const timers = new Map();
  let nextId = 1_000_000_000; // clear of the browser's own ids
  let pump = 0;
  const earliest = () => {
    let first = null;
    for (const t of timers.values()) if (!first || t.due < first.due || (t.due === first.due && t.id < first.id)) first = t;
    return first;
  };
  const arm = () => {
    realClear(pump);
    const t = earliest();
    if (t) pump = realTimeout(() => { fireDue(); arm(); }, Math.max(0, t.due - now()));
  };
  const fire = (t) => {
    if (t.every === null) timers.delete(t.id);
    else t.due = Math.max(t.due + t.every, now());
    try { t.fn.apply(window, t.args); } catch (e) { realTimeout(() => { throw e; }, 0); }
  };
  const fireDue = () => {
    const at = now();
    for (const t of [...timers.values()].filter((x) => x.due <= at).sort((a, b) => a.due - b.due || a.id - b.id)) {
      if (timers.has(t.id)) fire(t);
    }
  };
  const add = (fn, ms, args, repeats) => {
    const run = typeof fn === 'function' ? fn : () => (0, window.eval)(String(fn));
    const delay = Math.max(repeats ? 4 : 0, Number(ms) || 0);
    const t = { id: nextId++, fn: run, args, due: now() + delay, every: repeats ? delay : null };
    timers.set(t.id, t);
    arm();
    return t.id;
  };
  const clear = (id) => { if (timers.delete(Number(id))) arm(); else realClear(id); };
  window.setTimeout = (fn, ms, ...args) => add(fn, ms, args, false);
  window.setInterval = (fn, ms, ...args) => add(fn, ms, args, true);
  window.clearTimeout = clear;
  window.clearInterval = clear;
  if (realFrame) window.requestAnimationFrame = (fn) => realFrame((ts) => fn(ts + offset));

  // --- the time ---
  const dateNow = () => RealDate.now() + Math.round(offset);
  window.Date = new Proxy(RealDate, {
    construct: (T, args, to) => Reflect.construct(T, args.length ? args : [dateNow()], to === window.Date ? T : to),
    apply: () => new RealDate(dateNow()).toString(),
    get: (T, key) => (key === 'now' ? dateNow : Reflect.get(T, key)),
  });
  RealDate.prototype.constructor = window.Date; // `new d.constructor()` is on this clock too
  performance.now = now;
  // An event's own time is compared with `performance.now()`: a pay button refuses a tap that is
  // older than itself (lib/use-pay-arm.ts), and after a skip that was every tap.
  const stamp = window.Event && Object.getOwnPropertyDescriptor(window.Event.prototype, 'timeStamp');
  if (stamp?.get) Object.defineProperty(window.Event.prototype, 'timeStamp', { ...stamp, get() { return stamp.get.call(this) + offset; } });
  if (window.AbortSignal?.timeout) {
    AbortSignal.timeout = (ms) => {
      const c = new AbortController();
      add(() => c.abort(new DOMException('signal timed out', 'TimeoutError')), ms, [], false);
      return c.signal;
    };
  }

  // --- what holds a skip ---
  const out = new Set(); // real start time of each fetch and opening socket
  let spoke = -Infinity; // when a socket last sent or got something
  const track = () => { const h = { since: realPerf() }; out.add(h); return () => out.delete(h); };
  const realFetch = window.fetch;
  if (typeof realFetch === 'function') {
    window.fetch = function fetch(...args) {
      const done = track();
      const p = realFetch.apply(this, args);
      p.then(done, done);
      return p;
    };
  }
  if (window.WebSocket) {
    window.WebSocket = new Proxy(window.WebSocket, {
      construct: (T, args, to) => {
        const ws = Reflect.construct(T, args, to === window.WebSocket ? T : to);
        const done = track();
        ws.addEventListener('open', done);
        ws.addEventListener('close', done);
        ws.addEventListener('message', () => { spoke = realPerf(); });
        const { send } = ws;
        ws.send = function (data) { spoke = realPerf(); return send.call(ws, data); };
        return ws;
      },
    });
  }
  const started = realPerf();
  const busy = (settle) => {
    const at = realPerf();
    if (at - spoke < settle) return true;
    if (document.readyState !== 'complete' && at - started < holdMaxMs * 5) return true;
    for (const h of out) if (at - h.since < holdMaxMs) return true;
    return false;
  };
  const nap = (ms) => new Promise((r) => { realTimeout(r, ms); });

  /** Move the clock `ms` on; resolves when it is there. Every `slice` ms of page time gets
   *  `settle` real ms, for work nothing above can see (a CDP binding, IndexedDB, crypto). */
  const skip = async (ms, slice, settle) => {
    const target = now() + ms;
    while (now() < target) {
      await nap(settle);
      while (busy(settle)) await nap(2);
      const stop = Math.min(target, now() + slice);
      for (let t = earliest(); t && t.due <= stop; t = earliest()) {
        offset += Math.max(0, t.due - now());
        fire(t);
        await nap(0);
        while (busy(settle)) await nap(2);
      }
      offset += Math.max(0, stop - now());
    }
    arm();
    return offset;
  };
  window.__pageClock = { skip, base: (ms) => { offset = Math.max(offset, ms); arm(); } };
}

/** The source for the page. Under `tsx` the text of a function holds calls of a helper `__name`, which no page has. */
export const pageSource = (text) => `(() => { const __name = (f) => f; (${text})(${HOLD_MAX_MS}); })();`;
export const PAGE_CLOCK = pageSource(installPageClock.toString());

/**
 * The time that some tabs share, all of a browser's by default: `at` is how far they are ahead,
 * `ms` where each new document starts, so a reload never sees its own `localStorage` dated in
 * the future, and `holds` how many answers wait in `hold`.
 */
export const newClock = () => ({ ms: 0, at: 0, holds: 0 });

/** The script's side of one tab: `{ skip(ms), skipUntil(expr, ms), hold(ms), ahead() }`; `store` is a `newClock()`. */
export function clockDriver({ send, js, store }) {
  let baseScript = null;
  const setBase = async (ms) => {
    store.ms = ms;
    const old = baseScript;
    const r = await send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__pageClock?.base(${store.ms});` });
    baseScript = r.result?.identifier;
    if (old) await send('Page.removeScriptToEvaluateOnNewDocument', { identifier: old });
  };
  /** `rate`: how many page ms per real ms, evenly; without it, as fast as the page can work. */
  const skip = async (ms, { rate = 0, slice = rate ? 100 : 250, settle = rate ? Math.max(1, Math.round(slice / rate)) : 10 } = {}) => {
    // First, so a page that reloads itself during the skip does not go back in time.
    const before = store.ms;
    await setBase(before + ms);
    let lost = 0; let ahead = before;
    for (let left = ms; left > 0;) {
      const step = Math.min(left, store.holds ? 250 : 1000); // a hold looks at the time between two steps
      const at = await js(`window.__pageClock?.skip(${step}, ${slice}, ${settle})`);
      if (typeof at === 'number') { left -= step; lost = 0; ahead = Math.max(ahead, at); store.at = Math.max(store.at, at); continue; }
      // Between two documents. A page with no clock at all is a mistake in the script.
      if (++lost > 100) throw new Error('page.skip: this page has no clock (pageClock(page) before its first load)');
      await new Promise((r) => setTimeout(r, 50));
    }
    // What the page really is ahead: a skip takes real time too, and that is not lead. Not
    // while another tab skips: its lead may be the larger one.
    if (store.ms === before + ms) await setBase(ahead);
  };
  /** Skip until `test` is true (page code, or a function here): the page's own ms that took, or null after `ms`. */
  const skipUntil = async (test, ms, { step = 250, ...how } = {}) => {
    const from = await js('Date.now()');
    for (;;) {
      if (await (typeof test === 'function' ? test() : js(test))) return await js('Date.now()') - from;
      if (await js('Date.now()') - from >= ms) return null;
      await skip(step, how);
    }
  };
  /** How many ms the pages are ahead: a script that dates its own events adds it to `Date.now()`. */
  const ahead = () => store.at;
  /** `ms` of the PAGE's time in this process: how long a signer or a relay of the script holds
   *  an answer back. A skip then brings the answer in at its place among the app's timers. */
  const hold = async (ms) => {
    const end = Date.now() + store.at + ms;
    store.holds += 1;
    try { while (Date.now() + store.at < end) await new Promise((r) => setTimeout(r, 5)); } finally { store.holds -= 1; }
  };
  return { skip, skipUntil, hold, ahead };
}

/** The clock of a puppeteer page. Call it before the page's first load; pages of one browser context share a `store`. */
export async function pageClock(page, store = newClock()) {
  const cdp = await page.createCDPSession();
  await page.evaluateOnNewDocument(PAGE_CLOCK);
  await cdp.send('Page.enable');
  return clockDriver({
    send: async (method, params) => ({ result: await cdp.send(method, params) }),
    // Between two documents there is no page to ask: the driver looks again.
    js: (code) => page.evaluate(code).catch(() => undefined),
    store,
  });
}
