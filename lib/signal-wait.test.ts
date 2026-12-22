// Run: npm run test:one -- lib/signal-wait.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SIGNAL_WAIT_MS,
  SignalWait,
  afterSignalWait,
  causeOfMediaError,
  laterTrackIndex,
  type ReloadResult,
} from './signal-wait';

/** A SignalWait on a fake clock, with a signal and a file that the test switches. */
function rig(opts: { signal?: boolean; reload?: ReloadResult | (() => ReloadResult); gettingData?: boolean } = {}) {
  let now = 1_000_000;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const log: string[] = [];
  const s = {
    signal: opts.signal ?? false,
    reload: opts.reload ?? ('failed' as ReloadResult | (() => ReloadResult)),
    gettingData: opts.gettingData ?? false,
    probes: [] as number[],
    reloads: [] as { at: number; position: number }[],
    log,
  };
  const t0 = now;
  const wait = new SignalWait({
    probe: async () => { s.probes.push(now - t0); return s.signal; },
    reload: async (position) => {
      s.reloads.push({ at: now - t0, position });
      return typeof s.reload === 'function' ? s.reload() : s.reload;
    },
    gettingData: () => s.gettingData,
    onShow: () => log.push('show'),
    onResumed: ({ moved, position }) => log.push(moved ? `resumed elsewhere, waited at ${position}` : 'resumed'),
    onDead: () => log.push('dead'),
    onBlocked: (position) => log.push(`blocked ${position}`),
    onGiveUp: ({ position, reachable }) => log.push(`gave up ${position} ${reachable}`),
    now: () => now,
    setTimer: (fn, ms) => { const id = nextId++; timers.set(id, { at: now + ms, fn }); return id; },
    clearTimer: (id) => { timers.delete(id as number); },
  });
  const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };
  const advance = async (ms: number) => {
    const end = now + ms;
    await settle();
    for (;;) {
      const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      timers.delete(due[0]);
      now = Math.max(now, due[1].at);
      due[1].fn();
      await settle();
    }
    now = end;
  };
  /** The page is frozen: the clock moves and no timer runs. */
  const freeze = (ms: number) => { now += ms; };
  /** The element plays from `from` for `sec` seconds, a timeupdate every 0.25 s. */
  const play = (from: number, sec: number) => { for (let t = 0; t <= sec + 1e-9; t += 0.25) wait.clock(from + t); };
  return { s, wait, advance, settle, freeze, play, timers };
}

test('the wait is 45 seconds, the same as in Boost Me Bitch', () => {
  assert.equal(SIGNAL_WAIT_MS, 45_000);
});

test('no signal: it waits, and goes on from the same place when the signal is back', async () => {
  const r = rig({ reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 83.2 });
  await r.settle();
  assert.deepEqual(r.s.log, ['show'], 'it says that it waits');
  await r.advance(10_000);
  assert.equal(r.s.reloads.length, 0, 'nothing is loaded without a signal');
  r.s.signal = true;
  await r.advance(8_000);
  assert.deepEqual(r.s.reloads.map((x) => x.position), [83.2]);
  assert.ok(r.wait.active, 'a play() that resolved is not yet sound');
  r.play(83.2, 0.5);
  assert.deepEqual(r.s.log, ['show', 'resumed']);
  assert.ok(!r.wait.active);
  await r.advance(120_000);
  assert.deepEqual(r.s.log, ['show', 'resumed'], 'nothing comes after it');
});

test('the wait has an end: 45 s, then it gives up once and stops asking', async () => {
  const r = rig();
  r.wait.start('stall', { key: 'song', position: 12 });
  await r.advance(44_900);
  assert.ok(r.wait.active);
  await r.advance(200);
  assert.deepEqual(r.s.log, ['show', 'gave up 12 false']);
  const asked = r.s.probes.length;
  await r.advance(300_000);
  assert.equal(r.s.probes.length, asked);
  assert.equal(r.timers.size, 0);
});

test('no tight loop: a wait asks for the signal at most 9 times', async () => {
  const r = rig();
  r.wait.start('media-error', { key: 'song', position: 1 });
  await r.advance(45_000);
  assert.ok(r.s.probes.length <= 9, `asked ${r.s.probes.length} times`);
  for (let i = 1; i < r.s.probes.length; i++) assert.ok(r.s.probes[i] - r.s.probes[i - 1] >= 2_000);
});

test('a dead file at the start of a song is told at once: no wait, no line', async () => {
  const r = rig({ signal: true });
  const verdict = r.wait.start('load', { key: 'song', position: 0 });
  await r.settle();
  assert.deepEqual(r.s.log, ['dead']);
  assert.equal(await verdict, 'dead');
  assert.equal(r.s.reloads.length, 0);
});

test('a song that cannot start for want of signal waits', async () => {
  const r = rig({ reload: 'playing' });
  assert.equal(await r.wait.start('load', { key: 'song', position: 0 }), 'waiting');
  r.s.signal = true;
  await r.advance(2_000);
  r.play(0, 0.5);
  assert.deepEqual(r.s.log, ['show', 'resumed']);
});

test('a file that is dead when the signal is back is given up after two failed loads', async () => {
  const r = rig({ reload: 'failed' });
  r.wait.start('load', { key: 'song', position: 0 });
  await r.advance(3_000);
  r.s.signal = true;
  await r.advance(12_000);
  assert.deepEqual(r.s.log, ['show', 'dead']);
  assert.equal(r.s.reloads.length, 2);
});

test('a network error with the signal there loads the song again before it says anything', async () => {
  const r = rig({ signal: true, reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 30 });
  await r.settle();
  r.play(30, 0.5);
  assert.deepEqual(r.s.log, ['resumed']);
});

test('a file that breaks at the same place again and again ends as a dead file', async () => {
  const r = rig({ signal: true, reload: 'playing' });
  for (let i = 0; i < 2; i++) {
    r.wait.start('media-error', { key: 'song', position: 60 + i });
    await r.settle();
    r.play(60 + i, 1);
  }
  r.wait.start('media-error', { key: 'song', position: 62 });
  await r.settle();
  assert.deepEqual(r.s.log, ['resumed', 'resumed', 'dead']);
  // Another place, or another song, starts clean.
  r.wait.start('media-error', { key: 'song', position: 200 });
  await r.settle();
  assert.equal(r.s.log.length, 3);
});

test('a stalled song that still gets data is left alone; with no data it is loaded again', async () => {
  const r = rig({ signal: true, gettingData: true, reload: 'slow' });
  r.wait.start('stall', { key: 'song', position: 5 });
  await r.advance(9_000);
  assert.equal(r.s.reloads.length, 0);
  r.s.gettingData = false;
  await r.advance(8_000);
  assert.equal(r.s.reloads.length, 1);
});

test('Play after a wait loads at once, inside the tap, before it asks for the signal', async () => {
  const r = rig({ reload: 'failed' });
  r.wait.start('resume', { key: 'song', position: 44 });
  assert.equal(r.s.reloads.length, 1, 'synchronous: the tap still counts');
  assert.equal(r.s.probes.length, 0);
  await r.settle();
  assert.deepEqual(r.s.log, ['show']);
});

test('cancel ends it at once and gives the place back', async () => {
  const r = rig();
  r.wait.start('media-error', { key: 'song', position: 71 });
  await r.advance(5_000);
  assert.equal(r.wait.cancel(), 71);
  assert.ok(!r.wait.active);
  r.s.signal = true;
  await r.advance(120_000);
  r.wait.hint();
  await r.settle();
  assert.deepEqual(r.s.log, ['show'], 'nothing starts by itself later');
  assert.equal(r.s.reloads.length, 0);
  assert.equal(r.wait.cancel(), null);
});

test('an answer that comes after a cancel does nothing', async () => {
  const r = rig({ signal: true, reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 9 });
  r.wait.cancel();
  await r.advance(60_000);
  assert.deepEqual(r.s.log, []);
  assert.equal(r.s.reloads.length, 0);
});

test('a seek moves the place that it goes on from', async () => {
  const r = rig({ reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 10 });
  await r.settle();
  r.wait.moveTo(150);
  r.s.signal = true;
  await r.advance(2_000);
  assert.equal(r.s.reloads[0].position, 150);
  r.play(150, 0.5);
  assert.deepEqual(r.s.log, ['show', 'resumed']);
});

test('the online event is a hint: it asks now, and many hints ask once', async () => {
  const r = rig({ reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 10 });
  await r.advance(7_000);
  const before = r.s.probes.length;
  r.s.signal = true;
  for (let i = 0; i < 5; i++) r.wait.hint();
  await r.settle();
  assert.equal(r.s.probes.length, before + 1);
  assert.equal(r.s.reloads.length, 1);
});

test('a clock that reads 0 while the song loads again is not sound', async () => {
  const r = rig({ signal: true, reload: 'slow' });
  r.wait.start('media-error', { key: 'song', position: 90 });
  await r.settle();
  assert.equal(r.wait.clock(0), false);
  assert.equal(r.wait.clock(90), false, 'the seek landed: no sound yet');
  assert.equal(r.wait.clock(90.1), false);
  assert.equal(r.wait.clock(90.4), true);
});

test('a host with no ranges starts at 0:00: three seconds of sound there end the wait', async () => {
  const r = rig({ signal: true, reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 90 });
  await r.settle();
  r.play(0, 2);
  assert.ok(r.wait.active);
  r.play(2, 1.5);
  assert.deepEqual(r.s.log, ['resumed elsewhere, waited at 90']);
});

test('a play() that the browser refuses ends the wait and keeps the place', async () => {
  const r = rig({ signal: true, reload: 'blocked' });
  r.wait.start('media-error', { key: 'song', position: 33 });
  await r.advance(1);
  assert.deepEqual(r.s.log, ['blocked 33']);
});

test('a page that slept past the end gives up when it wakes, and starts nothing', async () => {
  const r = rig({ reload: 'playing' });
  r.wait.start('media-error', { key: 'song', position: 33 });
  await r.advance(3_000);
  r.freeze(600_000);
  r.s.signal = true;
  r.wait.hint();
  await r.advance(0);
  assert.deepEqual(r.s.log, ['show', 'gave up 33 false']);
  assert.equal(r.s.reloads.length, 0);
});

test('a second start during a wait does not restart its clock', async () => {
  const r = rig();
  r.wait.start('stall', { key: 'song', position: 5 });
  await r.advance(30_000);
  r.wait.start('media-error', { key: 'song', position: 5 });
  await r.advance(15_100);
  assert.deepEqual(r.s.log, ['show', 'gave up 5 false']);
});

test('an error during the wait asks again on the same schedule, not at once', async () => {
  const r = rig({ reload: 'slow' });
  r.wait.start('stall', { key: 'song', position: 5 });
  await r.settle();
  const asked = r.s.probes.length;
  for (let i = 0; i < 10; i++) r.wait.mediaError();
  await r.settle();
  assert.equal(r.s.probes.length, asked);
});

test('which media errors may be the signal', () => {
  assert.equal(causeOfMediaError(2, true), 'media-error');
  assert.equal(causeOfMediaError(4, true), 'media-error');
  assert.equal(causeOfMediaError(4, false), 'load');
  assert.equal(causeOfMediaError(3, true), 'load', 'a file that does not decode is judged at once');
});

test('after the wait: a downloaded song, else stop; one song may be skipped when its host is silent', () => {
  const none = { reachable: false, gotData: false, downloadedLater: false, skippedBefore: false };
  assert.equal(afterSignalWait(none), 'stop');
  assert.equal(afterSignalWait({ ...none, downloadedLater: true }), 'downloaded');
  assert.equal(afterSignalWait({ ...none, reachable: true }), 'skip');
  assert.equal(afterSignalWait({ ...none, reachable: true, skippedBefore: true }), 'stop', 'never through the album');
  assert.equal(afterSignalWait({ ...none, reachable: true, gotData: true }), 'stop', 'a weak signal keeps the song');
});

test('the next downloaded song of the list', () => {
  const list = [{ url: 'a' }, { url: 'b' }, { url: 'c', status: 'unavailable' }, { url: 'd' }];
  const has = (...urls: string[]) => (t: { url?: string }) => urls.includes(t.url!);
  assert.equal(laterTrackIndex(list, 0, has('a', 'd')), 3);
  assert.equal(laterTrackIndex(list, 0, has('a')), -1, 'an earlier song only with repeat all');
  assert.equal(laterTrackIndex(list, 1, has('a'), true), 0);
  assert.equal(laterTrackIndex(list, 1, has('b'), true), -1, 'never the song that waits');
  assert.equal(laterTrackIndex(list, 0, has('c')), -1);
});
