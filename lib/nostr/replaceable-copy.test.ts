/**
 * npx tsx --test lib/nostr/replaceable-copy.test.ts
 *
 * The two rules of PC20-Nostr spec vector 33: which copy of a replaceable
 * event IS the list, and the `created_at` to sign the next one with.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isNewerCopy, newestCopy, nextCreatedAt } from './replaceable-copy';
import { preferAuthoredEvent } from './relay-read';

const ID = (c: string) => c.repeat(64);

test('the highest created_at wins; on a tie the lowest id, whatever arrived first', () => {
  const older = { id: ID('0'), created_at: 100 };
  const newer = { id: ID('c'), created_at: 200 };
  const tieLow = { id: ID('a'), created_at: 200 };
  assert.equal(newestCopy([older, newer]), newer);
  assert.equal(newestCopy([newer, older]), newer);
  assert.equal(newestCopy([newer, tieLow]), tieLow, 'a tie went to the higher id');
  assert.equal(newestCopy([tieLow, newer]), tieLow, 'a tie went to the first to arrive');
  assert.equal(newestCopy([]), null);
  assert.equal(isNewerCopy(newer, null), true);
});

test('the relay read applies the same tie rule to every copy it is sent', () => {
  const PK = 'f'.repeat(64);
  const ev = (id: string, created_at: number) => ({ id, created_at, pubkey: PK }) as any;
  let best = null;
  best = preferAuthoredEvent(best, ev(ID('c'), 200), PK);
  best = preferAuthoredEvent(best, ev(ID('a'), 200), PK);
  best = preferAuthoredEvent(best, ev(ID('b'), 200), PK);
  assert.equal(best?.id, ID('a'), 'the first copy to arrive won a tie');
});

test('the next created_at is later than the copy read, always', () => {
  assert.equal(nextCreatedAt(500, 100), 501, 'a slow clock signed an event older than the read');
  assert.equal(nextCreatedAt(500, 500), 501, 'an equal clock signed a tie with the read');
  assert.equal(nextCreatedAt(500, 9000), 9000, 'a correct clock was not used');
  assert.equal(nextCreatedAt(null, 9000), 9000, 'with nothing read, now is the time');
});
