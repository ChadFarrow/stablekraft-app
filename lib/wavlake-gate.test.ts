// Run: npx tsx --test lib/wavlake-gate.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  WavlakeGate,
  WAVLAKE_GATE_HEADER,
  WAVLAKE_MIN_SPACING_MS,
  coolOffMs,
  gatedFetch,
  installWavlakeGate,
  isGatedUrl,
  isWavlakeHost,
  parseRetryAfterMs,
  wavlakeGateInstalled,
  wavlakeGateRefusesNow,
} from './wavlake-gate';

/** A virtual clock: `sleep` waits for `advance`, never for real time. */
function fakeClock() {
  let t = 1_000_000;
  let timers: Array<{ at: number; resolve: () => void }> = [];
  const flush = () => new Promise<void>((r) => setImmediate(r));
  return {
    now: () => t,
    sleep: (ms: number, signal?: AbortSignal) =>
      new Promise<void>((resolve) => {
        if (signal?.aborted || ms <= 0) return resolve();
        const timer = { at: t + ms, resolve };
        timers.push(timer);
        signal?.addEventListener('abort', () => { timers = timers.filter((x) => x !== timer); resolve(); }, { once: true });
      }),
    /** Move time forward in small steps, firing due timers and letting promises settle. */
    async advance(ms: number, step = 50) {
      const end = t + ms;
      await flush();
      while (t < end) {
        t = Math.min(end, t + step);
        const due = timers.filter((x) => x.at <= t);
        timers = timers.filter((x) => x.at > t);
        for (const d of due) d.resolve();
        await flush();
        await flush();
      }
    },
    flush,
  };
}

function setup(opts: { spacingMs?: number; maxWaitMs?: number } = {}) {
  const clock = fakeClock();
  const logs: string[] = [];
  const gate = new WavlakeGate({ now: clock.now, sleep: clock.sleep, log: (m) => logs.push(m), ...opts });
  const sent: Array<{ url: string; at: number }> = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let answer: (url: string) => Response = () => new Response('<rss/>', { status: 200 });
  const inner = (async (input: any) => {
    const url = String(input);
    sent.push({ url, at: clock.now() });
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    await clock.sleep(200); // the request takes 200 ms to answer
    inFlight--;
    return answer(url);
  }) as typeof fetch;
  const f = gatedFetch(inner, gate);
  return { clock, gate, f, sent, logs, setAnswer: (fn: (url: string) => Response) => { answer = fn; }, maxInFlight: () => maxInFlight };
}

test('isWavlakeHost: wavlake.com and its subdomains, dot-boundary', () => {
  for (const h of ['wavlake.com', 'www.wavlake.com', 'feeds.wavlake.com', 'WAVLAKE.COM', 'wavlake.com.']) assert.equal(isWavlakeHost(h), true, h);
  for (const h of ['wavlake.com.evil.net', 'notwavlake.com', 'wavlake.co', 'storage.googleapis.com', 'd12wklypp119aj.cloudfront.net']) {
    assert.equal(isWavlakeHost(h), false, h);
  }
});

test('parseRetryAfterMs reads seconds and HTTP dates, caps at an hour, ignores junk', () => {
  const now = Date.parse('2026-12-17T12:00:00Z');
  assert.equal(parseRetryAfterMs('120', now), 120_000);
  assert.equal(parseRetryAfterMs('Thu, 17 Dec 2026 12:02:00 GMT', now), 120_000);
  assert.equal(parseRetryAfterMs('999999', now), 60 * 60_000);
  assert.equal(parseRetryAfterMs('soon', now), null);
  assert.equal(parseRetryAfterMs(null, now), null);
});

test('coolOffMs doubles from 60 s and stops at 15 min', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 6].map(coolOffMs), [60_000, 120_000, 240_000, 480_000, 900_000, 900_000]);
});

test('a request to another host passes straight through, with no wait', async () => {
  const s = setup();
  const wl = s.f('https://wavlake.com/feed/music/a');
  await s.clock.advance(300);
  await wl;
  const other = s.f('https://feeds.podcastindex.org/x.xml');
  await s.clock.advance(300); // only the stub's own 200 ms answer time
  const r = await other;
  assert.equal(r.status, 200);
  assert.equal(s.sent[1].at - s.sent[0].at < WAVLAKE_MIN_SPACING_MS, true, 'not held for the Wavlake spacing');
  assert.equal(s.gate.stats.sent, 1, 'only the Wavlake request went through the gate');
});

test('Wavlake requests go one at a time, each start at least 1.5 s after the previous start', async () => {
  const s = setup();
  const all = Promise.all(['a', 'b', 'c'].map((x) => s.f(`https://wavlake.com/feed/music/${x}`)));
  await s.clock.advance(5_000);
  const res = await all;
  assert.deepEqual(res.map((r) => r.status), [200, 200, 200]);
  assert.equal(s.maxInFlight(), 1, 'never two in flight');
  const gaps = s.sent.slice(1).map((x, i) => x.at - s.sent[i].at);
  for (const g of gaps) assert.ok(g >= WAVLAKE_MIN_SPACING_MS, `gap ${g} ms`);
});

test('the spacing counts from the previous start: a job that already paused waits no more', async () => {
  const s = setup();
  const first = s.f('https://wavlake.com/feed/music/a');
  await s.clock.advance(400);
  await first;
  await s.clock.advance(1_600); // the job's own pause: 2 s after the first start
  const before = s.clock.now();
  const second = s.f('https://wavlake.com/feed/music/b');
  await s.clock.advance(300);
  await second;
  assert.equal(s.sent[1].at, before, 'sent at once');
});

test('a 429 with Retry-After cools the gate off: the next request gets a local 429 and sends nothing', async () => {
  const s = setup();
  s.setAnswer(() => new Response('Too Many Requests', { status: 429, headers: { 'retry-after': '120' } }));
  const p = s.f('https://wavlake.com/feed/music/a');
  await s.clock.advance(300);
  assert.equal((await p).status, 429);
  s.setAnswer(() => new Response('<rss/>', { status: 200 }));

  const refused = await s.f('https://feeds.wavlake.com/v1/album/naddr1x');
  assert.equal(refused.status, 429);
  assert.equal(refused.headers.get(WAVLAKE_GATE_HEADER), 'refused');
  assert.ok(Number(refused.headers.get('retry-after')) >= 119);
  assert.match(await refused.text(), /Too Many Requests/);
  assert.equal(s.sent.length, 1, 'nothing sent during the cool-off');
  assert.equal(wavlakeGateRefusesNow(s.gate, s.clock.now()), true, 'a job checks this before its first request');
  assert.equal(wavlakeGateRefusesNow(s.gate, s.clock.now() + 115_000), false, 'within the 10 s wait the gate waits instead');
  assert.equal(s.gate.stats.refusedByGate, 1);
  assert.equal(s.gate.stats.refusedByWavlake, 1);

  await s.clock.advance(120_000, 1_000);
  const after = s.f('https://wavlake.com/feed/music/b');
  await s.clock.advance(300);
  assert.equal((await after).status, 200, 'the cool-off ends');
  assert.equal(s.gate.snapshot().refusalsInARow, 0, 'a good answer ends the run of refusals');
});

test('refusals in a row back off 60 s then 120 s; a 503 counts as a refusal', async () => {
  const s = setup();
  s.setAnswer(() => new Response('busy', { status: 503 }));
  const p1 = s.f('https://wavlake.com/feed/music/a');
  await s.clock.advance(300);
  await p1;
  const t1 = s.clock.now();
  assert.ok(s.gate.snapshot().coolUntil - t1 >= 59_000 && s.gate.snapshot().coolUntil - t1 <= 60_000);
  await s.clock.advance(60_000, 1_000);
  const p2 = s.f('https://wavlake.com/feed/music/b');
  await s.clock.advance(300);
  await p2;
  assert.equal(s.gate.snapshot().refusalsInARow, 2);
  assert.ok(s.gate.snapshot().coolUntil - s.clock.now() >= 119_000);
});

test('a short cool-off is waited out, not refused', async () => {
  const s = setup();
  s.setAnswer(() => new Response('', { status: 429, headers: { 'retry-after': '1' } }));
  const p1 = s.f('https://wavlake.com/feed/music/a');
  await s.clock.advance(300);
  await p1;
  // 60 s backoff is longer than the 10 s wait limit: refused at once
  assert.equal((await s.f('https://wavlake.com/feed/music/b')).headers.get(WAVLAKE_GATE_HEADER), 'refused');
  await s.clock.advance(52_000, 1_000);
  // 8 s left: inside the wait limit, so it waits and is sent
  s.setAnswer(() => new Response('<rss/>', { status: 200 }));
  const p3 = s.f('https://wavlake.com/feed/music/c');
  await s.clock.advance(9_000);
  const r3 = await p3;
  assert.equal(r3.status, 200);
  assert.equal(r3.headers.get(WAVLAKE_GATE_HEADER), null);
});

test('a full queue answers 429 locally instead of holding a request past the wait limit', async () => {
  const s = setup();
  const all = Promise.all(Array.from({ length: 12 }, (_, i) => s.f(`https://wavlake.com/feed/music/${i}`)));
  await s.clock.advance(15_000);
  const res = await all;
  const sentCount = res.filter((r) => r.headers.get(WAVLAKE_GATE_HEADER) === null).length;
  const refused = res.filter((r) => r.headers.get(WAVLAKE_GATE_HEADER) === 'refused');
  // starts at 0, 1.5, ... 9 s fit in 10 s: 7 sent
  assert.equal(sentCount, 7);
  assert.equal(refused.length, 5);
  assert.ok(refused.every((r) => r.status === 429));
  assert.equal(s.sent.length, 7);
});

test('an abort while waiting rejects as fetch would, and sends nothing', async () => {
  const s = setup();
  const first = s.f('https://wavlake.com/feed/music/a');
  const ac = new AbortController();
  const second = s.f('https://wavlake.com/feed/music/b', { signal: ac.signal });
  await s.clock.advance(100);
  ac.abort();
  await assert.rejects(second, (e: any) => e?.name === 'AbortError');
  await s.clock.advance(500);
  await first;
  assert.equal(s.sent.length, 1);
  // the queue still works after the abort
  const third = s.f('https://wavlake.com/feed/music/c');
  await s.clock.advance(2_000);
  assert.equal((await third).status, 200);
});

test('the spacing can be set slower, never faster', async () => {
  const clock = fakeClock();
  const fast = new WavlakeGate({ now: clock.now, sleep: clock.sleep, spacingMs: 100 });
  const times: number[] = [];
  const send = async () => { times.push(clock.now()); return new Response('', { status: 200 }); };
  const p = Promise.all([fast.run(send), fast.run(send)]);
  await clock.advance(3_000);
  await p;
  assert.ok(times[1] - times[0] >= WAVLAKE_MIN_SPACING_MS);
});

test('installWavlakeGate wraps fetch once and keeps the marks of a fetch Next already patched', async () => {
  const clock = fakeClock();
  const gate = new WavlakeGate({ now: clock.now, sleep: clock.sleep });
  const calls: string[] = [];
  const nextPatched = Object.assign(async (input: any) => { calls.push(String(input)); return new Response('ok'); }, {
    __nextPatched: true,
    _nextOriginalFetch: 'orig',
  });
  const target = { fetch: nextPatched as unknown as typeof fetch };
  assert.equal(installWavlakeGate(target, gate), true);
  assert.equal(installWavlakeGate(target, gate), false, 'a second call changes nothing');
  assert.equal(wavlakeGateInstalled(target.fetch), true);
  assert.equal((target.fetch as any).__nextPatched, true, 'Next must not patch again on top');
  assert.equal((target.fetch as any)._nextOriginalFetch, 'orig');
  await target.fetch('https://example.com/a');
  const p = target.fetch('https://wavlake.com/feed/music/a');
  await clock.advance(100);
  await p;
  assert.deepEqual(calls, ['https://example.com/a', 'https://wavlake.com/feed/music/a']);
  assert.equal(gate.stats.sent, 1);
});

test('instrumentation.ts installs the gate in the Node runtime', () => {
  const src = readFileSync(join(__dirname, '..', 'instrumentation.ts'), 'utf8');
  assert.match(src, /export async function register\(/);
  assert.match(src, /NEXT_RUNTIME !== 'nodejs'/);
  assert.match(src, /installWavlakeGate\(\)/);
});

test('the test host seam: only outside production, only the exact host:port', () => {
  const u = new URL('http://127.0.0.1:4055/feed/artist/x');
  assert.equal(isGatedUrl(u, { NODE_ENV: 'development', WAVLAKE_GATE_TEST_HOST: '127.0.0.1:4055' }), true);
  assert.equal(isGatedUrl(u, { NODE_ENV: 'production', WAVLAKE_GATE_TEST_HOST: '127.0.0.1:4055' }), false);
  assert.equal(isGatedUrl(u, { NODE_ENV: 'development', WAVLAKE_GATE_TEST_HOST: '127.0.0.1:4056' }), false);
  assert.equal(isGatedUrl(u, { NODE_ENV: 'development' }), false);
  assert.equal(isGatedUrl(new URL('https://feeds.wavlake.com/v1/album/x'), { NODE_ENV: 'production' }), true);
});
