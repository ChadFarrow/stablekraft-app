/**
 * Which value recipients get paid when a row says fee="true".
 *
 * StableKraft dropped every fee row ("Podcastindex.org fee injection"), so Wavlake's new naddr
 * feeds (2026-12), which declare the artist at 90 and wavlake@wavlake.com at 10 with fee="true",
 * paid the artist 100% and Wavlake nothing. Chad, 2026-12-07: when the splits add up to 100 and
 * one of them says fee, that row is inside the value block: treat it as a normal split. Every
 * other fee case stays as before (the fee row is not paid), and no fee-off-the-top math is built.
 *
 *   npx tsx --test lib/lightning/fee-recipients.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyFeeRule, isFeeRecipient, payableRecipients } from './fee-recipients';
import { ValueSplitsService } from './value-splits';

type Row = { name: string; type: string; address: string; split?: unknown; fee?: unknown };
const artist: Row = { name: 'Artist', type: 'lnaddress', address: 'artist@example.com', split: 90 };
const wavlakeFee: Row = { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: true };
const piFee: Row = { name: 'Podcastindex.org', type: 'lnaddress', address: 'podcastindex@getalby.com', split: 1, fee: true };

test('a fee row inside a block that adds up to 100 is paid as a normal split (Wavlake 90 + 10)', () => {
  const paid = payableRecipients([artist, wavlakeFee]);
  assert.deepEqual(paid.map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, undefined],
    ['wavlake@wavlake.com', 10, false],
  ]);
});

test('1000 sats on that block pay 900 to the artist and 100 to Wavlake', () => {
  const amounts = ValueSplitsService.calculateSplitAmounts(payableRecipients([artist, wavlakeFee]) as any, 1000);
  assert.deepEqual(amounts.map((a) => [a.recipient.address, a.amount]), [
    ['artist@example.com', 900],
    ['wavlake@wavlake.com', 100],
  ]);
});

test('a fee on top of 100 is still not paid (today\'s behaviour: the 1% Podcast Index fee)', () => {
  // 194 stored tracks on 2026-12-07 hold exactly this: 100 + a 1% fee row.
  const paid = payableRecipients([{ ...artist, split: 100 }, piFee]);
  assert.deepEqual(paid.map((r) => r.address), ['artist@example.com']);
});

test('Podcast Index adds its own 1% to the Wavlake block: 101, so the fee rows are not paid', () => {
  // What podcasts/byguid answered for a migrated Wavlake album on 2026-12-07. No subset math:
  // this case stays as before and is on Chad's note.
  const paid = payableRecipients([artist, wavlakeFee, piFee]);
  assert.deepEqual(paid.map((r) => r.address), ['artist@example.com']);
});

test('the fee flag may be the string "true" and splits may be strings', () => {
  const paid = payableRecipients([{ ...artist, split: '90' }, { ...wavlakeFee, split: '10', fee: 'true' }]);
  assert.deepEqual(paid.map((r) => [r.address, r.fee]), [
    ['artist@example.com', undefined],
    ['wavlake@wavlake.com', false],
  ]);
  assert.equal(isFeeRecipient({ fee: 'true' }), true);
  assert.equal(isFeeRecipient({ fee: true }), true);
  assert.equal(isFeeRecipient({ fee: 'false' }), false);
  assert.equal(isFeeRecipient({ fee: null }), false);
  assert.equal(isFeeRecipient({}), false);
});

test('a missing, zero or unreadable split keeps today\'s behaviour', () => {
  for (const bad of [undefined, 0, '0', 'ten', '', NaN]) {
    const paid = payableRecipients([{ ...artist, split: bad as any }, { ...wavlakeFee, split: 100 }]);
    assert.ok(paid.every((r) => !isFeeRecipient(r)), `split ${String(bad)} must not pay the fee row`);
    assert.ok(!paid.some((r) => r.address === 'wavlake@wavlake.com'), `split ${String(bad)}`);
  }
});

test('a block of fee rows only is not paid', () => {
  assert.deepEqual(payableRecipients([{ ...wavlakeFee, split: 100 }]), []);
  assert.deepEqual(payableRecipients([{ ...wavlakeFee, split: 60 }, { ...piFee, split: 40 }]), []);
});

test('a block with no fee row is returned as it is', () => {
  const rows: Row[] = [{ ...artist, split: 50 }, { ...artist, address: 'b@example.com', split: 50 }];
  assert.deepEqual(payableRecipients(rows), rows);
  assert.deepEqual(applyFeeRule(rows), rows);
});

test('applyFeeRule keeps a fee row it does not pay, so the stored block stays whole', () => {
  // The Podcast Index import paths store every destination; the readers drop fee rows.
  const kept = applyFeeRule([{ ...artist, split: 100 }, piFee]);
  assert.deepEqual(kept.map((r) => [r.address, r.fee]), [
    ['artist@example.com', undefined],
    ['podcastindex@getalby.com', true],
  ]);
  const paidAsSplit = applyFeeRule([artist, wavlakeFee]);
  assert.deepEqual(paidAsSplit.map((r) => [r.address, r.fee]), [
    ['artist@example.com', undefined],
    ['wavlake@wavlake.com', false],
  ]);
});

test('the input rows are not changed', () => {
  const fee: Row = { ...wavlakeFee };
  payableRecipients([artist, fee]);
  applyFeeRule([artist, fee]);
  assert.equal(fee.fee, true);
});

// Every place that stores or drops a parsed fee row goes through the rule. Before this, four
// filters in rss-parser-db.ts dropped fee rows on their own, and ten copies of
// `fee: r.fee || false` stored them as they came.
test('every parse path applies the one fee rule', () => {
  const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), 'utf8');
  const parser = read('lib/rss-parser-db.ts');
  assert.doesNotMatch(parser, /filter\(\s*r\s*=>\s*!r\.fee\s*\)/, 'rss-parser-db.ts drops fee rows outside payableRecipients');
  assert.doesNotMatch(parser, /rData\.fee !== 'true'/, 'rss-parser-db.ts drops fee rows outside payableRecipients');
  const uses = (parser.match(/payableRecipients\(/g) || []).length;
  assert.ok(uses >= 4, `rss-parser-db.ts: expected payableRecipients in all four value parsers, found ${uses}`);
  for (const p of [
    'lib/feed-parsing.ts',
    'lib/album-import.ts',
    'app/api/playlist/parse-feeds-stream/route.ts',
    'app/api/admin/feeds/import-from-pi/route.ts',
  ]) {
    const src = read(p);
    const copies = (src.match(/fee: r\.fee \|\| false/g) || []).length;
    const rules = (src.match(/applyFeeRule\(/g) || []).length;
    assert.ok(copies > 0, `${p}: the fee mapping moved; update this test`);
    assert.ok(rules >= copies, `${p}: ${copies} fee mappings, ${rules} applyFeeRule calls`);
  }
});
