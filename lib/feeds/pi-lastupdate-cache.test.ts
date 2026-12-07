/**
 * The nightly reparse is up to 12 calls of one route in one night, and each call
 * planned its Wavlake lane with a fresh Podcast Index lookup. At 25 guids per call
 * (lib/podcast-index-batch.test.ts) that lookup is ~140 requests and ~60 s, so it
 * runs once a night and the later calls reuse it.
 *
 *   npx tsx --test lib/feeds/pi-lastupdate-cache.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLastUpdateCache } from './pi-lastupdate-cache';

const HOUR = 60 * 60 * 1000;

function countingLookup(answer: (guids: string[]) => Map<string, number> = (g) => new Map(g.map((x) => [x, 100]))) {
  const calls: string[][] = [];
  const lookup = async (guids: string[]) => {
    calls.push(guids);
    return answer(guids);
  };
  return { lookup, calls };
}

test('a second call inside the TTL does not look up again', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup();
  await cache.get(['a', 'b'], pi.lookup, 0);
  const map = await cache.get(['a', 'b'], pi.lookup, HOUR);
  assert.equal(pi.calls.length, 1);
  assert.equal(map.get('a'), 100);
});

test('asks only for guids it has not asked before', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup();
  await cache.get(['a', 'b'], pi.lookup, 0);
  const map = await cache.get(['a', 'b', 'c'], pi.lookup, HOUR);
  assert.deepEqual(pi.calls, [['a', 'b'], ['c']]);
  assert.deepEqual([...map.keys()].sort(), ['a', 'b', 'c']);
});

test('a guid PI does not know is remembered as asked', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup(() => new Map([['a', 100]]));
  await cache.get(['a', 'gone'], pi.lookup, 0);
  const map = await cache.get(['a', 'gone'], pi.lookup, HOUR);
  assert.equal(pi.calls.length, 1);
  assert.equal(map.has('gone'), false);
});

test('refetches everything after the TTL', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup();
  await cache.get(['a', 'b'], pi.lookup, 0);
  await cache.get(['a', 'b'], pi.lookup, 3 * HOUR + 1);
  assert.deepEqual(pi.calls, [['a', 'b'], ['a', 'b']]);
});

test('a failed lookup is not cached', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  let fail = true;
  const calls: string[][] = [];
  const lookup = async (guids: string[]) => {
    calls.push(guids);
    if (fail) {
      fail = false;
      throw new Error('Podcast Index batch/byguid: HTTP 503');
    }
    return new Map(guids.map((g) => [g, 100] as [string, number]));
  };
  await assert.rejects(cache.get(['a'], lookup, 0), /HTTP 503/);
  const map = await cache.get(['a'], lookup, 1);
  assert.equal(calls.length, 2);
  assert.equal(map.get('a'), 100);
});

test('compares guids trimmed and lower-cased', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup();
  await cache.get([' ABC '], pi.lookup, 0);
  const map = await cache.get(['abc'], pi.lookup, 1);
  assert.equal(pi.calls.length, 1);
  assert.deepEqual(pi.calls[0], ['abc']);
  assert.equal(map.get('abc'), 100);
});

test('answers only the guids that were asked for', async () => {
  const cache = createLastUpdateCache(3 * HOUR);
  const pi = countingLookup();
  await cache.get(['a', 'b'], pi.lookup, 0);
  const map = await cache.get(['a'], pi.lookup, 1);
  assert.deepEqual([...map.keys()], ['a']);
});
