/**
 * npx tsx --test lib/favorites/shared-track-match.test.ts
 *
 * The inbound reconcile matches a track by the (feed, item) PAIR whenever the
 * entry names its feed — feed-first or item-first. An item guid is unique
 * only inside its feed.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { matchSharedTracks } from './shared-track-match';

const FEED_A = '9b024349-ccf0-5f69-a609-6b82873eab3c';
const FEED_B = 'c31ad2f6-1b7e-5b34-a2a4-6b06d5b0b4e2';

test('an entry that names its feed matches only a track of that feed', () => {
  // This database holds item `x` under FEED_A. The list names `x` under FEED_B.
  const rows = [{ id: 'track-a', guid: 'x', feedGuid: FEED_A }];
  const r = matchSharedTracks([{ itemGuid: 'x', feedGuid: FEED_B }], rows);
  assert.equal(r.trackIdByGuid.size, 0, 'a track of another feed was matched by its item guid alone');
  assert.deepEqual(r.unresolvedItemGuids, ['x']);

  const ok = matchSharedTracks([{ itemGuid: 'x', feedGuid: FEED_A }], rows);
  assert.equal(ok.trackIdByGuid.get('x'), 'track-a');
  assert.deepEqual(ok.unresolvedItemGuids, []);
});

test('a feed guid compares without letter case; an item guid with it', () => {
  const rows = [{ id: 'track-a', guid: 'Ep-1', feedGuid: FEED_A }];
  assert.equal(
    matchSharedTracks([{ itemGuid: 'Ep-1', feedGuid: FEED_A.toUpperCase() }], rows).trackIdByGuid.get('Ep-1'),
    'track-a'
  );
  assert.equal(matchSharedTracks([{ itemGuid: 'ep-1', feedGuid: FEED_A }], rows).trackIdByGuid.size, 0);
});

test('a track whose feed has no guid cannot match a pair', () => {
  const rows = [{ id: 'track-a', guid: 'x', feedGuid: null }];
  assert.equal(matchSharedTracks([{ itemGuid: 'x', feedGuid: FEED_A }], rows).trackIdByGuid.size, 0);
});

test('an entry that names no feed keeps the item-guid match it always had', () => {
  const rows = [{ id: 'track-a', guid: 'x', feedGuid: FEED_A }];
  assert.equal(matchSharedTracks([{ itemGuid: 'x' }], rows).trackIdByGuid.get('x'), 'track-a');
});
