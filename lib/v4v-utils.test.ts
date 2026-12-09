/**
 * The boost readers of stored value blocks (lib/v4v-utils.ts) apply the one fee rule at read time
 * (lib/lightning/fee-recipients.ts), so a stored row is paid by today's rule without a reparse.
 * They used to drop every row with fee: true, so a stored host fee on top of 100 (blubrry 3, one
 * track on 2026-12-09) stayed unpaid on album and track boosts after Chad's 2026-12-09 "Yes".
 *
 *   npx tsx --test lib/v4v-utils.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatValueSplitsForBoost, getPrimaryRecipient, getPrimaryRecipientObject, getV4VRecipients, hasV4V } from './v4v-utils';

const artist = { name: 'Artist', type: 'node', address: '02aaaa', split: 100, customKey: '696969', customValue: 'acct' };
const blubrry = { name: 'blubrry', type: 'lnaddress', address: 'blubrry@getalby.com', split: 3, fee: true };
const piFee = { name: 'Podcastindex.org', type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1, fee: true };
const item = (recipients: any[]) => ({ v4vValue: { type: 'lightning', method: 'keysend', recipients } });

test('a stored host fee on top of 100 is paid; the API\'s 1% is not', () => {
  assert.deepEqual(getV4VRecipients(item([artist, blubrry, piFee])).map((r) => [r.address, r.split]), [['02aaaa', 100], ['blubrry@getalby.com', 3]]);
  assert.deepEqual(formatValueSplitsForBoost(item([artist, blubrry, piFee]), 'X')?.map((r) => r.address), ['02aaaa', 'blubrry@getalby.com']);
});

test('the routing key survives the reader', () => {
  const [row] = getV4VRecipients(item([artist]));
  assert.equal(row.customKey, '696969');
  assert.equal(row.customValue, 'acct');
});

test('a stored Wavlake block written before #334 (fee row still fee: true) is paid 90/10', () => {
  const rows = [{ ...artist, split: 90 }, { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: true }];
  assert.deepEqual(getV4VRecipients(item(rows)).map((r) => [r.address, r.split]), [['02aaaa', 90], ['wavlake@wavlake.com', 10]]);
});

test('a stored split below 1 is paid as written, not as 100 (review of #339)', () => {
  const tiny = { ...blubrry, split: '0.5' };
  assert.deepEqual(getV4VRecipients(item([artist, tiny])).map((r) => [r.address, r.split]), [['02aaaa', 100], ['blubrry@getalby.com', 0.5]]);
});

test('a stored numeric split keeps its value, 0 included, as before', () => {
  const zero = { name: 'Zero', type: 'node', address: '02bbbb', split: 0 };
  assert.deepEqual(getV4VRecipients(item([artist, zero])).map((r) => r.split), [100, 0]);
});

test('a block of only the API\'s 1% has no recipient', () => {
  assert.deepEqual(getV4VRecipients(item([piFee])), []);
  assert.equal(hasV4V(item([piFee])), false);
  assert.equal(getPrimaryRecipient(item([piFee])), undefined);
  assert.equal(getPrimaryRecipientObject(item([piFee])), undefined);
});

test('the primary recipient is the first paid row, and the destinations key works too', () => {
  assert.equal(getPrimaryRecipient(item([piFee, artist])), '02aaaa');
  assert.equal(getPrimaryRecipientObject({ v4vValue: { destinations: [piFee, artist] } })?.address, '02aaaa');
  assert.equal(hasV4V({ v4vValue: { destinations: [blubrry] } }), true);
});

test('a reader in v4v-utils.ts never filters fee rows on its own', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('./v4v-utils.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /!r\.fee|r\.fee !== true|r\.fee !== 'true'/, 'v4v-utils.ts drops fee rows outside payableRecipients');
});
