/**
 * What /api/lightning/value-splits answers: the rows a VTS segment or a remote item boost pays.
 *
 * The route set `fee: false` on every stored row, so a VTS boost paid the 1% Podcast Index fee
 * that 194 stored tracks carry on top of 100, while album and track boosts dropped it. Chad,
 * 2026-12-07: the Podcast Index 1% is not paid; go with what the feed says. So the route pays
 * the rows of the one fee rule (lib/lightning/fee-recipients.ts), like every other boost path.
 *
 *   npx tsx --test lib/lightning/value-split-recipients.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { valueSplitRecipients } from './value-split-recipients';

const artist = { name: 'Artist', type: 'lnaddress', address: 'artist@example.com', split: 100 };
const piFee = { name: 'Podcastindex.org', type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1, fee: true };
const wavlakeFee = { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: true };

test('the Podcast Index 1% on top of 100 is not paid (the shape of 194 stored tracks)', () => {
  assert.deepEqual(valueSplitRecipients([artist, piFee], 'Fallback').map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 100, false],
  ]);
});

test('a stored host fee on top of 100 is paid (blubrry 3; Chad, 2026-12-09)', () => {
  const blubrry = { name: 'blubrry', type: 'lnaddress', address: 'blubrry@getalby.com', split: 3, fee: true };
  assert.deepEqual(valueSplitRecipients([artist, blubrry, piFee], 'Fallback').map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 100, false],
    ['blubrry@getalby.com', 3, false],
  ]);
});

test('a split below 1 is paid as written, not as 100 (review of #339)', () => {
  const tiny = { name: 'Host', type: 'lnaddress', address: 'host@example.com', split: '0.5', fee: true };
  assert.deepEqual(valueSplitRecipients([artist, tiny], 'Fallback').map((r) => [r.address, r.split]), [
    ['artist@example.com', 100],
    ['host@example.com', 0.5],
  ]);
});

test('the Podcast Index episode answer for a Wavlake naddr album pays the artist 90 and Wavlake 10', () => {
  const rows = [{ ...artist, split: 90 }, wavlakeFee, piFee];
  assert.deepEqual(valueSplitRecipients(rows, 'Fallback').map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, false],
    ['wavlake@wavlake.com', 10, false],
  ]);
});

test('a block of fee rows only pays what is in it; the API\'s 1% alone gives no recipient, so the route tries its next source', () => {
  assert.deepEqual(valueSplitRecipients([{ ...wavlakeFee, split: 100 }], 'Fallback').map((r) => [r.address, r.split, r.fee]), [
    ['wavlake@wavlake.com', 100, false],
  ]);
  assert.deepEqual(valueSplitRecipients([piFee], 'Fallback'), []);
  assert.deepEqual(valueSplitRecipients(undefined, 'Fallback'), []);
  assert.deepEqual(valueSplitRecipients({ recipients: [artist] }, 'Fallback'), []);
});

test('a live Podcast Index answer pays its 1% too (Chad, 2026-12-08)', () => {
  const rows = [{ ...artist, split: 90 }, wavlakeFee, piFee];
  assert.deepEqual(valueSplitRecipients(rows, 'Fallback', { podcastIndexFee: true }).map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, false],
    ['wavlake@wavlake.com', 10, false],
    ['podcastindex@getalby.com', 1, false],
  ]);
  assert.deepEqual(valueSplitRecipients([piFee], 'Fallback', { podcastIndexFee: true }), [], 'the 1% alone is not a boost to Podcast Index');
});

test('the routing TLV, the fallback name and the type from the address survive', () => {
  const fountain = { address: '03b6f613' + '0'.repeat(58), split: '100', type: 'lnaddress', customKey: '906608', customValue: 'abc' };
  assert.deepEqual(valueSplitRecipients([fountain], 'Fallback'), [
    { name: 'Fallback', type: 'node', address: fountain.address, split: 100, fee: false, customKey: '906608', customValue: 'abc' },
  ]);
});

test('the value-splits route maps every source through valueSplitRecipients', () => {
  const src = readFileSync(new URL('../../app/api/lightning/value-splits/route.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /function mapRecipients/, 'value-splits maps rows outside the fee rule again');
  const uses = (src.match(/valueSplitRecipients\(/g) || []).length;
  assert.ok(uses >= 3, `value-splits: expected the track, the feed and the Podcast Index source, found ${uses}`);
  // Only the live Podcast Index lookup pays the API's 1%; the stored track and feed blocks do not.
  assert.match(src, /valueSplitRecipients\(episode\?\.value\?\.destinations, fallbackName, \{ podcastIndexFee: true \}\)/,
    'value-splits: the live Podcast Index answer must pay its 1% (podcastIndexFee: true)');
  assert.equal((src.match(/podcastIndexFee: true/g) || []).length, 1, 'value-splits: a stored block pays the Podcast Index API 1%');
});
