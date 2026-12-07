/**
 * `podcasts/batch/byguid` answers at most 25 feeds per call, whatever the request
 * size or a `max` parameter (measured 2026-12-06: 10 → 10, 50/100/200/1000 → 25,
 * `allFound: false`). The nightly Wavlake lane sent 1,000 guids per call, so PI
 * "knew" ~100 of 3,443 feeds and the lane fetched nothing for five weeks.
 *
 *   npx tsx --test lib/podcast-index-batch.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getPodcastIndexLastUpdateByGuid, PI_BATCH_BYGUID_MAX } from './podcast-index-api';

process.env.PODCAST_INDEX_API_KEY ||= 'test-key';
process.env.PODCAST_INDEX_API_SECRET ||= 'test-secret';

const guids = (n: number) => Array.from({ length: n }, (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`);

/** Answers each POST with its own chunk as found feeds, after the scripted statuses. */
function stubPI(statuses: Array<{ status: number; retryAfter?: string }> = []) {
  const bodies: string[][] = [];
  const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
    const chunk = JSON.parse(String(init?.body)) as string[];
    bodies.push(chunk);
    const scripted = statuses.shift();
    if (scripted && scripted.status !== 200) {
      const headers: Record<string, string> = scripted.retryAfter ? { 'retry-after': scripted.retryAfter } : {};
      return new Response('{}', { status: scripted.status, headers });
    }
    const feeds = chunk.map((g) => ({ podcastGuid: g, lastUpdateTime: 1700000000 }));
    return new Response(JSON.stringify({ status: 'true', feeds }), { status: 200 });
  }) as typeof fetch;
  return { fetchImpl, bodies };
}

const sleeps: number[] = [];
const sleep = async (ms: number) => {
  sleeps.push(ms);
};

test('sends at most 25 guids per POST', async () => {
  const pi = stubPI();
  await getPodcastIndexLastUpdateByGuid(guids(60), { fetchImpl: pi.fetchImpl, sleep });
  assert.equal(PI_BATCH_BYGUID_MAX, 25);
  assert.deepEqual(pi.bodies.map((b) => b.length), [25, 25, 10]);
});

test('merges every chunk', async () => {
  const pi = stubPI();
  const map = await getPodcastIndexLastUpdateByGuid(guids(60), { fetchImpl: pi.fetchImpl, sleep });
  assert.equal(map.size, 60);
  assert.equal(map.get(guids(60)[59]), 1700000000);
});

test('retries a 429 once after Retry-After', async () => {
  sleeps.length = 0;
  const pi = stubPI([{ status: 429, retryAfter: '3' }]);
  const map = await getPodcastIndexLastUpdateByGuid(guids(10), { fetchImpl: pi.fetchImpl, sleep });
  assert.ok(sleeps.includes(3000), `slept ${JSON.stringify(sleeps)}`);
  assert.equal(pi.bodies.length, 2);
  assert.equal(map.size, 10);
});

test('caps a long Retry-After at 10 s', async () => {
  sleeps.length = 0;
  const pi = stubPI([{ status: 503, retryAfter: '120' }]);
  await getPodcastIndexLastUpdateByGuid(guids(5), { fetchImpl: pi.fetchImpl, sleep });
  assert.ok(sleeps.includes(10000), `slept ${JSON.stringify(sleeps)}`);
});

test('throws when the retry fails too', async () => {
  const pi = stubPI([{ status: 503 }, { status: 503 }]);
  await assert.rejects(
    getPodcastIndexLastUpdateByGuid(guids(5), { fetchImpl: pi.fetchImpl, sleep }),
    /batch\/byguid: HTTP 503/
  );
});

test('a 404 is not retried', async () => {
  const pi = stubPI([{ status: 404 }]);
  await assert.rejects(getPodcastIndexLastUpdateByGuid(guids(5), { fetchImpl: pi.fetchImpl, sleep }), /HTTP 404/);
  assert.equal(pi.bodies.length, 1);
});

test('pauses spacingMs between chunks, and not after the last', async () => {
  sleeps.length = 0;
  const pi = stubPI();
  await getPodcastIndexLastUpdateByGuid(guids(60), { fetchImpl: pi.fetchImpl, sleep });
  assert.deepEqual(sleeps, [250, 250]);
});

// Final review, 2026-12-06: the cold lookup runs BEFORE lane 1 and asks ~134 chunks in a
// row. With no deadline of its own, a slow PI (each chunk may take 30 s, plus a retry)
// could hold call 1 past Railway's 300 s cut, and the workflow's 502 then ends the whole
// night's reparse, lane 1 included. A deadline throws instead: piError is set, lane 1 runs.
test('stops before the next chunk once the deadline has passed', async () => {
  const pi = stubPI();
  let clock = 0;
  const slowFetch = (async (url: unknown, init?: RequestInit) => {
    clock += 50_000; // each answer takes 50 s
    return pi.fetchImpl(url as string, init);
  }) as typeof fetch;
  await assert.rejects(
    getPodcastIndexLastUpdateByGuid(guids(100), { fetchImpl: slowFetch, sleep, now: () => clock, deadlineAt: 120_000 }),
    /deadline/
  );
  assert.equal(pi.bodies.length, 3, 'chunks 1-3 start before 120 s; chunk 4 would start at 150 s');
});

test('no deadline is checked when none is given', async () => {
  const pi = stubPI();
  let clock = 0;
  const slowFetch = (async (url: unknown, init?: RequestInit) => {
    clock += 50_000;
    return pi.fetchImpl(url as string, init);
  }) as typeof fetch;
  const map = await getPodcastIndexLastUpdateByGuid(guids(100), { fetchImpl: slowFetch, sleep, now: () => clock });
  assert.equal(map.size, 100);
});

test('the deadline also stops the retry of a refused chunk', async () => {
  const pi = stubPI([{ status: 503 }]);
  let clock = 0;
  const slowFetch = (async (url: unknown, init?: RequestInit) => {
    clock += 50_000;
    return pi.fetchImpl(url as string, init);
  }) as typeof fetch;
  await assert.rejects(
    getPodcastIndexLastUpdateByGuid(guids(10), { fetchImpl: slowFetch, sleep, now: () => clock, deadlineAt: 40_000 }),
    /deadline/
  );
  assert.equal(pi.bodies.length, 1, 'no retry after the deadline');
});

test('the nightly reparse gives the PI lookup a deadline inside its budget', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../app/api/admin/reparse-feeds/route.ts', import.meta.url), 'utf8');
  assert.match(src, /getPodcastIndexLastUpdateByGuid\(guids, \{ deadlineAt: piDeadlineAt \}\)/);
  assert.match(src, /const piDeadlineAt = startTime \+ Math\.floor\(budgetMs \/ 2\)/);
});
