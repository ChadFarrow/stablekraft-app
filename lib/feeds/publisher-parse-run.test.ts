// Run: npx tsx --test lib/feeds/publisher-parse-run.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { orderPublishersOldestFirst, runPublisherParse, type PublisherRow } from './publisher-parse-run';
import { isWavlakeRefusalFor } from './refresh-failure';

const row = (id: string, lastFetched: string | null, url: string | null = `https://wavlake.com/feed/artist/${id}`): PublisherRow => ({
  id,
  title: id,
  originalUrl: url,
  lastFetched: lastFetched ? new Date(lastFetched) : null,
});

function harness(answers: Record<string, string | Error>, opts: { msPerRead?: number; gateRefuses?: boolean } = {}) {
  let t = 0;
  const log: string[] = [];
  return {
    log,
    deps: {
      fetchXml: async (url: string) => {
        t += opts.msPerRead ?? 1_500;
        const id = url.split('/').pop()!;
        log.push(`fetch ${id}`);
        const a = answers[id] ?? '<rss/>';
        if (a instanceof Error) throw a;
        return a;
      },
      link: async (p: PublisherRow) => { log.push(`link ${p.id}`); return 2; },
      markRead: async (p: PublisherRow) => { log.push(`read ${p.id}`); },
      markFailed: async (p: PublisherRow, e: string) => { log.push(`failed ${p.id}: ${e}`); },
      isRefusal: isWavlakeRefusalFor,
      markRefused: async (p: PublisherRow, e: string) => { log.push(`refused ${p.id}: ${e}`); },
      gateRefusesNow: () => opts.gateRefuses ?? false,
      now: () => t,
    },
  };
}

test('the oldest lastFetched goes first, never-read before all', () => {
  const order = orderPublishersOldestFirst([row('c', '2026-12-01'), row('a', null), row('b', '2026-04-20'), row('a2', null)]);
  assert.deepEqual(order.map((r) => r.id), ['a', 'a2', 'b', 'c']);
});

test('a good run reads every publisher, links, and marks each read', async () => {
  const h = harness({});
  const r = await runPublisherParse([row('b', '2026-05-01'), row('a', '2026-04-01')], { budgetMs: 60_000 }, h.deps);
  assert.deepEqual(r, { total: 2, parsed: 2, linked: 4, failed: 0, remaining: 0 });
  assert.deepEqual(h.log, ['fetch a', 'link a', 'read a', 'fetch b', 'link b', 'read b']);
});

test('a Wavlake refusal ends the run and writes nothing on that row; the rest stay for the next night', async () => {
  const h = harness({ b: new Error('HTTP 429 Too Many Requests') });
  const r = await runPublisherParse([row('a', '2026-04-01'), row('b', '2026-04-02'), row('c', '2026-04-03')], { budgetMs: 60_000 }, h.deps);
  assert.equal(r.stoppedFor, 'rate-limited');
  assert.equal(r.refusal, 'HTTP 429 Too Many Requests');
  assert.equal(r.parsed, 1);
  assert.equal(r.remaining, 2, 'b and c');
  assert.deepEqual(h.log, ['fetch a', 'link a', 'read a', 'fetch b'], 'no write for b, no request for c');
});

test("a Wavlake refusal of the run's FIRST read records that row (never hidden), so it moves back", async () => {
  // No cool-off before it, so Wavlake refused THIS feed: without the record, a feed Wavlake always
  // refuses would stay oldest and stop Step 5 at the same row every night.
  const h = harness({ a: new Error('HTTP 503 Service Unavailable') });
  const r = await runPublisherParse([row('a', null), row('b', null)], { budgetMs: 60_000 }, h.deps);
  assert.equal(r.stoppedFor, 'rate-limited');
  assert.equal(r.remaining, 1, 'only b: a was recorded');
  assert.deepEqual(h.log, ['fetch a', 'refused a: HTTP 503 Service Unavailable']);
});

test('while the gate cools off, the run sends nothing and writes nothing', async () => {
  const h = harness({}, { gateRefuses: true });
  const r = await runPublisherParse([row('a', null), row('b', null)], { budgetMs: 60_000 }, h.deps);
  assert.equal(r.stoppedFor, 'rate-limited');
  assert.equal(r.remaining, 2);
  assert.deepEqual(h.log, []);
});

test("another host's 503 or 429 does not stop the run: recorded, and the next publisher is read", async () => {
  // 2026-12-17 review: a publisher on a host that always answers 503 (anyone can add one through
  // POST /api/feeds) stopped Step 5 at that row every night.
  for (const msg of ['HTTP 503 Service Unavailable', 'HTTP 429 Too Many Requests', 'HTTP 404 Service Unavailable']) {
    const h = harness({ x: new Error(msg) });
    const rows = [row('x', null, 'https://evil.example/pub/x'), row('b', '2026-04-01'), row('c', '2026-04-02')];
    const r = await runPublisherParse(rows, { budgetMs: 60_000 }, h.deps);
    assert.equal(r.stoppedFor, undefined, msg);
    assert.equal(r.failed, 1);
    assert.equal(r.parsed, 2);
    assert.deepEqual(h.log, ['fetch x', `failed x: ${msg}`, 'fetch b', 'link b', 'read b', 'fetch c', 'link c', 'read c'], msg);
  }
});

test('any other failure is recorded (never hidden: the caller passes keepStatus) and the run goes on', async () => {
  const h = harness({ a: new Error('HTTP 404 Not Found') });
  const r = await runPublisherParse([row('a', null), row('b', null)], { budgetMs: 60_000 }, h.deps);
  assert.equal(r.failed, 1);
  assert.equal(r.parsed, 1);
  assert.equal(r.stoppedFor, undefined);
  assert.deepEqual(h.log, ['fetch a', 'failed a: HTTP 404 Not Found', 'fetch b', 'link b', 'read b']);
});

test('no publisher starts after the budget; the unread ones are counted as remaining', async () => {
  const h = harness({}, { msPerRead: 1_500 });
  const rows = Array.from({ length: 10 }, (_, i) => row(`p${i}`, null));
  const r = await runPublisherParse(rows, { budgetMs: 4_000 }, h.deps);
  assert.equal(r.stoppedFor, 'budget');
  assert.equal(r.parsed, 3, 'starts at 0, 1.5 and 3 s; 4.5 s is past the budget');
  assert.equal(r.remaining, 7);
});

test('parseExistingPublishers reads through fetchFeed, with the server budget, and records a failure without hiding', () => {
  const src = readFileSync(join(process.cwd(), 'lib/publisher-discovery.ts'), 'utf8');
  const fn = src.slice(src.indexOf('export async function parseExistingPublishers'));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  assert.match(body, /fetchFeed\(url\)/);
  assert.doesNotMatch(body, /\bfetch\(/, 'no bare fetch: no SSRF guard, no size cap');
  assert.match(body, /runPublisherParse\(/);
  assert.match(body, /BUDGET_SECONDS_DEFAULT/);
  assert.match(body, /recordRefreshFailure\(prisma, publisher\.id, error, \{ keepStatus: true, url: publisher\.originalUrl \}\)/);
  assert.match(body, /isRefusal: \(url, error\) => isWavlakeRefusalFor\(url, error\)/);
  assert.match(body, /gateRefusesNow: \(\) => wavlakeGateRefusesNow\(\)/);
});
