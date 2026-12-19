/**
 * Did a reparse change who a feed or a track pays? (report only)
 *
 *   npx tsx --test lib/feeds/value-split-diff.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { splitKey, summarizeSplit, valueSplitChanged } from './value-split-diff';

const NODE = '02682b7c86f474d082fa9d274c3751291225448468691784c6f112187de975a8c2';
// GORILLA SATS as stored on 2026-12-17: customKey a number, keys in jsonb order.
const storedKeysend = {
  type: 'lightning',
  method: 'keysend',
  recipients: [{ fee: false, name: 'GORILLA SATS via Wavlake', type: 'node', split: 100, address: NODE, customKey: 16180339, customValue: 'ad3fe83d-c4dc-42bf-b678-58b07825888d' }],
};
// The same block as the parser writes it: customKey a string, other key order.
const parsedKeysend = {
  type: 'lightning',
  method: 'keysend',
  recipients: [{ name: 'Man Like Kweks via Wavlake', address: NODE, type: 'node', split: 100, fee: false, customKey: '16180339', customValue: 'ad3fe83d-c4dc-42bf-b678-58b07825888d' }],
};
// Ganglio's live block on 2026-12-17.
const naddrBlock = {
  type: 'lightning',
  method: 'keysend',
  recipients: [
    { name: 'Artist', type: 'lnaddress', address: 'emiliosbarra@coinos.io', split: 90, fee: false, customKey: null, customValue: null },
    { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: true, customKey: null, customValue: null },
  ],
};

test('the same rows are the same split: key order, a numeric customKey, a name or the method do not count', () => {
  assert.equal(valueSplitChanged(storedKeysend, parsedKeysend), false);
  assert.equal(valueSplitChanged({ ...naddrBlock, recipients: [...naddrBlock.recipients].reverse() }, naddrBlock), false, 'row order');
  assert.equal(valueSplitChanged({ ...naddrBlock, method: 'lnaddress' }, naddrBlock), false);
  const stringSplit = { ...naddrBlock, recipients: naddrBlock.recipients.map((r) => ({ ...r, split: String(r.split) })) };
  assert.equal(valueSplitChanged(stringSplit, naddrBlock), false, '"90" and 90');
  const upper = { ...naddrBlock, recipients: naddrBlock.recipients.map((r) => ({ ...r, address: r.address.toUpperCase() })) };
  assert.equal(valueSplitChanged(upper, naddrBlock), false, 'address case');
});

test('other rows are a change: the Wavlake move, a split, a fee flag, a customValue', () => {
  assert.equal(valueSplitChanged(storedKeysend, naddrBlock), true, 'keysend node -> lnaddress 90/10');
  const split = { ...naddrBlock, recipients: [{ ...naddrBlock.recipients[0], split: 95 }, { ...naddrBlock.recipients[1], split: 5 }] };
  assert.equal(valueSplitChanged(naddrBlock, split), true);
  const noFee = { ...naddrBlock, recipients: [naddrBlock.recipients[0], { ...naddrBlock.recipients[1], fee: false }] };
  assert.equal(valueSplitChanged(naddrBlock, noFee), true);
  const cv = { ...parsedKeysend, recipients: [{ ...parsedKeysend.recipients[0], customValue: 'other' }] };
  assert.equal(valueSplitChanged(parsedKeysend, cv), true);
});

test('a reset to no split is a change; no split stays no split', () => {
  assert.equal(valueSplitChanged(storedKeysend, null), true, 'the item-value reset (DbNull) clears a track split');
  assert.equal(valueSplitChanged(null, storedKeysend), true);
  assert.equal(valueSplitChanged(null, null), false);
  assert.equal(valueSplitChanged(undefined, { type: 'lightning', recipients: [] }), false, 'an empty block pays nobody');
  assert.equal(splitKey(null), null);
});

test('a stored value with no recipients (remote-item data) is compared whole, key order aside', () => {
  const a = { feedGuid: 'f', itemGuid: 'i', remoteStartTime: 3 };
  const b = { remoteStartTime: 3, itemGuid: 'i', feedGuid: 'f' };
  assert.equal(valueSplitChanged(a, b), false);
  assert.equal(valueSplitChanged(a, { ...a, itemGuid: 'j' }), true);
});

test('summarizeSplit: short, a node key cut to 8, the fee row marked', () => {
  assert.equal(summarizeSplit(storedKeysend), 'node 02682b7c… 100');
  assert.equal(summarizeSplit(naddrBlock), 'emiliosbarra@coinos.io 90, wavlake@wavlake.com 10 fee');
  assert.equal(summarizeSplit(null), 'none');
  assert.equal(summarizeSplit({ recipients: [] }), 'none');
});
