/**
 * npx tsx --test lib/nostr/replaceable-copy.test.ts
 *
 * The rules of PC20-Nostr spec vectors 33 and 35: which copy of a replaceable
 * event IS the list, the `created_at` to sign the next one with, and which
 * relays get the newest copy back, unchanged.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isNewerCopy, newestCopy, nextCreatedAt, resendPlan, resendTargets, resentKey } from './replaceable-copy';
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

test('an older copy on a relay gets the newest event back, unchanged (vector 35)', () => {
  const oldest = { id: ID('0'), created_at: 100, sig: 'a'.repeat(128), tags: [['i', 'x']], content: '' };
  const tieHigh = { id: ID('d'), created_at: 200, sig: 'b'.repeat(128), tags: [['i', 'y']], content: '' };
  const best = { id: ID('c'), created_at: 200, sig: 'c'.repeat(128), tags: [['i', 'x'], ['i', 'y']], content: 'opaque' };
  const bytes = JSON.stringify(best);

  const out = resendPlan([
    { relay: 'wss://stale.example', event: oldest, cleared: true },
    { relay: 'wss://current.example', event: best, cleared: true },
    { relay: 'wss://tie.example', event: tieHigh, cleared: true },
  ]);
  assert.equal(out.event, best, 'the event sent back is not the one read');
  assert.equal(JSON.stringify(best), bytes, 'the read event was changed');
  assert.deepEqual([...out.relays].sort(), ['wss://stale.example', 'wss://tie.example']);

  const reversed = resendPlan([
    { relay: 'wss://tie.example', event: tieHigh, cleared: true },
    { relay: 'wss://current.example', event: best, cleared: true },
    { relay: 'wss://stale.example', event: oldest, cleared: true },
  ]);
  assert.equal(reversed.event, best, 'the first copy to arrive was sent');
  assert.deepEqual([...reversed.relays].sort(), ['wss://stale.example', 'wss://tie.example']);

  // Every relay current, or no copy at all: nothing is sent.
  assert.deepEqual(
    resendPlan([
      { relay: 'wss://one.example', event: best, cleared: true },
      { relay: 'wss://two.example', event: { ...best }, cleared: true },
    ]).relays,
    []
  );
  assert.deepEqual(resendPlan([]), { event: null, relays: [] });

  // A relay listed twice is sent once.
  assert.deepEqual(
    resendPlan([
      { relay: 'wss://stale.example', event: oldest, cleared: true },
      { relay: 'wss://stale.example', event: oldest, cleared: true },
      { relay: 'wss://current.example', event: best, cleared: true },
    ]).relays,
    ['wss://stale.example']
  );

  // Only over a copy the app's own check cleared on this read. No answer is a no.
  const three = (...cleared: (boolean | undefined)[]) =>
    resendPlan([
      { relay: 'wss://stale.example', event: oldest, cleared: cleared[0] },
      { relay: 'wss://tie.example', event: tieHigh, cleared: cleared[1] },
      { relay: 'wss://current.example', event: best },
    ]).relays;
  assert.deepEqual(three(), [], 'a copy that no check compared was written over');
  assert.deepEqual(three(false, false), []);
  assert.deepEqual(three(false, true), ['wss://tie.example']);
});

test('only a device that writes the list sends, only its own event, and each relay once', () => {
  const PK = 'f'.repeat(64);
  const plan = { event: { id: ID('c'), pubkey: PK }, relays: ['wss://a.example', 'wss://b.example'] };
  const none = new Set<string>();
  assert.deepEqual(resendTargets({ plan, pubkey: PK, writes: true, sent: none }), plan.relays);
  // Another account signed in meanwhile, or the mode changed: nothing.
  assert.deepEqual(resendTargets({ plan, pubkey: PK, writes: false, sent: none }), []);
  // Another key's event: nothing.
  assert.deepEqual(resendTargets({ plan, pubkey: 'e'.repeat(64), writes: true, sent: none }), []);
  // A pair already sent in this page is not sent again; another event to it is.
  const sent = new Set([resentKey('wss://a.example', ID('c'))]);
  assert.deepEqual(resendTargets({ plan, pubkey: PK, writes: true, sent }), ['wss://b.example']);
  assert.deepEqual(
    resendTargets({ plan: { ...plan, event: { ...plan.event, id: ID('b') } }, pubkey: PK, writes: true, sent }),
    plan.relays
  );
  assert.deepEqual(resendTargets({ plan: null, pubkey: PK, writes: true, sent: none }), []);
});
