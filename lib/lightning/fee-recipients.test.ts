/**
 * Which value recipients get paid when a row says fee="true".
 *
 * StableKraft dropped every fee row ("Podcastindex.org fee injection"), so Wavlake's new naddr
 * feeds (2026-12), which declare the artist at 90 and wavlake@wavlake.com at 10 with fee="true",
 * paid the artist 100% and Wavlake nothing. Chad, 2026-12-07: when the splits add up to 100 and
 * one of them says fee, that row is inside the value block: treat it as a normal split. Every
 * other fee case stays as before (the fee row is not paid), and no fee-off-the-top math is built.
 *
 * Chad, 2026-12-09 (Telegram 597, "Yes"): pay every split in the value block, also a fee-marked
 * split that a feed adds on top of 100 ("if it's a split in the value block, it doesn't matter what
 * it's called"). The one row not paid is the 1% that the Podcast Index API adds.
 *
 *   npx tsx --test lib/lightning/fee-recipients.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { applyFeeRule, isFeeRecipient, paidSplit, payableRecipients } from './fee-recipients';
import { ValueSplitsService } from './value-splits';
import { parseItemV4VFromXML, parseRSSFeed, parseV4VFromXML } from '../rss-parser-db';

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

test('the Podcast Index API\'s 1% on top of 100 is still not paid', () => {
  // 194 stored tracks on 2026-12-07 hold exactly this: 100 + a 1% fee row.
  const paid = payableRecipients([{ ...artist, split: 100 }, piFee]);
  assert.deepEqual(paid.map((r) => r.address), ['artist@example.com']);
});

test('Podcast Index adds its own 1% to the Wavlake block (101): Wavlake is paid, Podcast Index is not', () => {
  // What podcasts/byguid answered for a migrated Wavlake album on 2026-12-07. Chad, 2026-12-07:
  // the Podcast Index 1% is not paid; go with what the feed says, and the feed's block is 90 + 10.
  const paid = payableRecipients([artist, wavlakeFee, piFee]);
  assert.deepEqual(paid.map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, undefined],
    ['wavlake@wavlake.com', 10, false],
  ]);
  const stored = applyFeeRule([artist, wavlakeFee, piFee]);
  assert.deepEqual(stored.map((r) => [r.address, r.fee]), [
    ['artist@example.com', undefined],
    ['wavlake@wavlake.com', false],
    ['podcastindex@getalby.com', true],
  ]);
});

test('only Podcast Index\'s own address is set aside: another 1% fee row on top of the same block is paid', () => {
  const otherFee: Row = { name: 'Podcastindex.org', type: 'lnaddress', address: 'someone@example.com', split: 1, fee: true };
  const paid = payableRecipients([artist, wavlakeFee, otherFee]);
  assert.deepEqual(paid.map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, undefined],
    ['wavlake@wavlake.com', 10, false],
    ['someone@example.com', 1, false],
  ]);
});

test('a host fee on top of 100 is paid, next to the API\'s 1% that is not (blubrry 3, one stored track; Chad, 2026-12-09)', () => {
  const blubrry: Row = { name: 'blubrry', type: 'lnaddress', address: 'blubrry@getalby.com', split: 3, fee: true };
  const paid = payableRecipients([{ ...artist, split: 100 }, blubrry, piFee]);
  assert.deepEqual(paid.map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 100, undefined],
    ['blubrry@getalby.com', 3, false],
  ]);
  // Paid as a share of the 103 the block adds up to: 1030 sats give 1000 and 30.
  const amounts = ValueSplitsService.calculateSplitAmounts(paid as any, 1030);
  assert.deepEqual(amounts.map((a) => [a.recipient.address, a.amount]), [['artist@example.com', 1000], ['blubrry@getalby.com', 30]]);
  // Without the API row too.
  assert.deepEqual(payableRecipients([{ ...artist, split: 100 }, blubrry]).map((r) => r.address), ['artist@example.com', 'blubrry@getalby.com']);
});

test('Podcast Index\'s 1% as its node (the older API form) is set aside too: the one stored blubrry track', () => {
  // Production, 2026-12-09: Protologic Music "Silk road" stores artist 100 + blubrry 3 (fee) + Podcastindex.org 1
  // (fee) on Podcast Index's node, not its Lightning Address. Podcast Index's answer today carries the same block
  // with podcastindex@getalby.com instead, and the feed itself now answers a login page: the node row is the API's.
  const piNode: Row = { name: 'Podcastindex.org', type: 'node', address: '03AE9F91A0CB8FF43840E3C322C4C61F019D8C1C3CEA15A25CFC425AC605E61A4A', split: 1, fee: true };
  const blubrry: Row = { name: 'blubrry@getalby.com', type: 'node', address: '030a58b8', split: 3, fee: true };
  const artistNode: Row = { name: 'youngtree', type: 'node', address: '030a58b8', split: 100 };
  assert.deepEqual(payableRecipients([artistNode, blubrry, piNode]).map((r) => [r.name, r.split]), [['youngtree', 100], ['blubrry@getalby.com', 3]]);
  assert.deepEqual(payableRecipients([artistNode, blubrry, piNode], { podcastIndexFee: true }).map((r) => r.name), ['youngtree', 'blubrry@getalby.com', 'Podcastindex.org']);
  // Inside a block of 100 it is the feed's, as the Lightning Address form is.
  assert.deepEqual(payableRecipients([{ ...artistNode, split: 99 }, piNode]).map((r) => r.split), [99, 1]);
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

test('a block of fee rows only pays what is in it (Chad, 2026-12-08: "just pay what\'s in the block")', () => {
  assert.deepEqual(payableRecipients([{ ...wavlakeFee, split: 100 }]).map((r) => [r.address, r.split, r.fee]), [
    ['wavlake@wavlake.com', 100, false],
  ]);
  // Podcast Index at 40 inside a block of 100 is in the feed, so it is paid too.
  assert.deepEqual(payableRecipients([{ ...wavlakeFee, split: 60 }, { ...piFee, split: 40 }]).map((r) => [r.address, r.split]), [
    ['wavlake@wavlake.com', 60],
    ['podcastindex@getalby.com', 40],
  ]);
  // Only the 1% that the Podcast Index API adds: nothing from the feed, so nothing is paid.
  assert.deepEqual(payableRecipients([piFee]), []);
  // The 1% on top of a feed's fee-only block is the API's, so only the feed's row is paid.
  assert.deepEqual(payableRecipients([wavlakeFee, piFee]).map((r) => [r.address, r.split]), [['wavlake@wavlake.com', 10]]);
});

test('Podcast Index\'s own 1% is paid only on a live API answer (Chad, 2026-12-08: "if we\'re actually using the API in real time")', () => {
  const live = { podcastIndexFee: true };
  assert.deepEqual(payableRecipients([artist, wavlakeFee, piFee], live).map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 90, undefined],
    ['wavlake@wavlake.com', 10, false],
    ['podcastindex@getalby.com', 1, false],
  ]);
  assert.deepEqual(payableRecipients([{ ...artist, split: 100 }, piFee], live).map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 100, undefined],
    ['podcastindex@getalby.com', 1, false],
  ]);
  // 99 + 1 already pays the row: it is not paid twice.
  assert.deepEqual(payableRecipients([{ ...artist, split: 99 }, piFee], live).map((r) => [r.address, r.split]), [
    ['artist@example.com', 99],
    ['podcastindex@getalby.com', 1],
  ]);
  // The 1% goes beside what the boost pays, never alone: an answer with only that row pays nothing,
  // so the boost does not send 100% to Podcast Index.
  assert.deepEqual(payableRecipients([piFee], live), []);
  // A feed's own fee on top is paid as always; the live answer adds Podcast Index's row.
  const blubrry: Row = { name: 'blubrry', type: 'lnaddress', address: 'blubrry@getalby.com', split: 3, fee: true };
  assert.deepEqual(payableRecipients([{ ...artist, split: 100 }, blubrry, piFee], live).map((r) => r.address), [
    'artist@example.com',
    'blubrry@getalby.com',
    'podcastindex@getalby.com',
  ]);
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

// --- through the real parsers (review of #334: the helper tests alone never drove a parse) -----

const NS = 'xmlns:podcast="https://podcastindex.org/namespace/1.0"';
const WAVLAKE_BLOCK = `<podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Artist" type="lnaddress" address="artist@example.com" split="90"></podcast:valueRecipient>
      <podcast:valueRecipient name="Wavlake" type="lnaddress" address="wavlake@wavlake.com" split="10" fee="true"></podcast:valueRecipient>
    </podcast:value>`;
const ON_TOP_BLOCK = `<podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Artist" type="node" address="02aaaa" split="100"/>
      <podcast:valueRecipient name="Podcastindex.org" type="lnaddress" address="podcastindex@getalby.com" split="1" fee="true"/>
    </podcast:value>`;
// The shape of a Wavlake naddr album (Splinters, 2026-12-07): one channel block, items with
// none, plus a second item that carries its own block to reach the item-level parsers.
const feedXml = (channelBlock: string, itemBlock: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" ${NS}>
  <channel>
    <title>Splinters</title>
    <podcast:guid>164d8428-8ade-5317-b001-3aab2fbefd75</podcast:guid>
    <podcast:medium>music</podcast:medium>
    ${channelBlock}
    <item>
      <title>Track one</title>
      <guid isPermaLink="false">item-1</guid>
      <enclosure url="https://example.com/one.mp3" type="audio/mpeg" length="1"/>
    </item>
    <item>
      <title>Track two</title>
      <guid isPermaLink="false">item-2</guid>
      <enclosure url="https://example.com/two.mp3" type="audio/mpeg" length="1"/>
      ${itemBlock}
    </item>
  </channel>
</rss>`;

const rows = (recipients: any[] | undefined) => (recipients || []).map((r) => [r.address, Number(r.split), !!r.fee]);
const PAID_90_10 = [['artist@example.com', 90, false], ['wavlake@wavlake.com', 10, false]];

const HOST_ON_TOP_BLOCK = `<podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Artist" type="node" address="02aaaa" split="100"/>
      <podcast:valueRecipient name="blubrry" type="lnaddress" address="blubrry@getalby.com" split="3" fee="true"/>
    </podcast:value>`;

test('parseV4VFromXML pays the Wavlake fee row inside a block of 100, a host fee on top, and not the API\'s 1% on top', () => {
  assert.deepEqual(rows(parseV4VFromXML(feedXml(WAVLAKE_BLOCK, '')).value?.recipients), PAID_90_10);
  assert.deepEqual(rows(parseV4VFromXML(feedXml(ON_TOP_BLOCK, '')).value?.recipients), [['02aaaa', 100, false]]);
  assert.deepEqual(rows(parseV4VFromXML(feedXml(HOST_ON_TOP_BLOCK, '')).value?.recipients), [['02aaaa', 100, false], ['blubrry@getalby.com', 3, false]]);
});

test('parseItemV4VFromXML does the same for an item block', () => {
  assert.deepEqual(rows(parseItemV4VFromXML(feedXml('', WAVLAKE_BLOCK), 'Track two').value?.recipients), PAID_90_10);
  assert.deepEqual(rows(parseItemV4VFromXML(feedXml('', ON_TOP_BLOCK), 'Track two').value?.recipients), [['02aaaa', 100, false]]);
});

test('parseRSSFeed stores the 90/10 split on the feed and on an item, and a fee on top stays out', async () => {
  const url = 'https://feeds.example.com/v1/album/splinters';
  const paid = await parseRSSFeed(url, feedXml(WAVLAKE_BLOCK, WAVLAKE_BLOCK));
  assert.deepEqual(rows(paid.v4vValue?.recipients), PAID_90_10);
  const two = paid.items.find((i: any) => i.title === 'Track two');
  assert.deepEqual(rows(two?.v4vValue?.recipients), PAID_90_10);

  const onTop = await parseRSSFeed(url, feedXml(ON_TOP_BLOCK, ON_TOP_BLOCK));
  assert.deepEqual(rows(onTop.v4vValue?.recipients), [['02aaaa', 100, false]]);
  const twoOnTop = onTop.items.find((i: any) => i.title === 'Track two');
  assert.deepEqual(rows(twoOnTop?.v4vValue?.recipients), [['02aaaa', 100, false]]);
});

// Review of #339: the parsers turned split="0", a missing split or split="0.5" into 100 BEFORE the rule, so such a
// fee row on top of 100 looked like a valid split of 100 and took about half of every boost.
const badFeeBlock = (splitAttr: string) => `<podcast:value type="lightning" method="keysend">
      <podcast:valueRecipient name="Artist" type="node" address="02aaaa" split="100"/>
      <podcast:valueRecipient name="Host" type="lnaddress" address="host@example.com" ${splitAttr} fee="true"/>
    </podcast:value>`;

test('every parser hands the rule the raw split: a fee row with split 0, none or 0.5 is never paid as 100', async () => {
  const url = 'https://feeds.example.com/v1/album/splinters';
  for (const [attr, want] of [
    ['split="0"', [['02aaaa', 100, false]]],
    ['', [['02aaaa', 100, false]]],
    ['split="ten"', [['02aaaa', 100, false]]],
    ['split="0.5"', [['02aaaa', 100, false], ['host@example.com', 0.5, false]]],
  ] as const) {
    const block = badFeeBlock(attr);
    assert.deepEqual(rows(parseV4VFromXML(feedXml(block, '')).value?.recipients), want, `channel parser, ${attr || 'no split'}`);
    assert.deepEqual(rows(parseItemV4VFromXML(feedXml('', block), 'Track two').value?.recipients), want, `item parser, ${attr || 'no split'}`);
    const parsed = await parseRSSFeed(url, feedXml(block, block));
    assert.deepEqual(rows(parsed.v4vValue?.recipients), want, `parseRSSFeed channel, ${attr || 'no split'}`);
    assert.deepEqual(rows(parsed.items.find((i: any) => i.title === 'Track two')?.v4vValue?.recipients), want, `parseRSSFeed item, ${attr || 'no split'}`);
  }
});

test('paidSplit: a positive split as written, else the old default of 100', () => {
  assert.equal(paidSplit(90), 90);
  assert.equal(paidSplit('10'), 10);
  assert.equal(paidSplit('0.5'), 0.5);
  for (const bad of [undefined, null, 0, '0', '', 'ten', NaN, -5]) assert.equal(paidSplit(bad), 100, String(bad));
});

// --- what the rule pays besides Wavlake (review of #334: state it, do not leave it implied) ------

test('a 1% fee row inside a block of 100 is paid: the Fountain boostbot shape (theohm.art, 2026-12-07)', () => {
  const rows: Row[] = [
    { name: 'The Ohm', type: 'node', address: '02f1246b', split: 98 },
    { name: 'boostbot@fountain.fm', type: 'node', address: '03b6f613', split: 1, fee: true },
    { name: 'The Wolf', type: 'node', address: '02bbbb', split: 1 },
  ];
  assert.deepEqual(payableRecipients(rows).map((r) => [r.name, r.split]), [['The Ohm', 98], ['boostbot@fountain.fm', 1], ['The Wolf', 1]]);
  // The same amounts as the spec's fee-off-the-top math: 1% to the fee row, the rest 98:1.
  const amounts = ValueSplitsService.calculateSplitAmounts(payableRecipients(rows) as any, 1000);
  assert.deepEqual(amounts.map((a: any) => a.amount), [980, 10, 10]);
});

test('99 + a 1% Podcast Index fee row is a block of 100, so the rule pays it (Chad decides; none stored on 2026-12-07)', () => {
  const rows: Row[] = [{ ...artist, split: 99 }, piFee];
  assert.deepEqual(payableRecipients(rows).map((r) => [r.address, r.split, r.fee]), [
    ['artist@example.com', 99, undefined],
    ['podcastindex@getalby.com', 1, false],
  ]);
});
