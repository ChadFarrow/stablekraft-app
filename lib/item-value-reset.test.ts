/**
 * A reparse must follow a value split that a feed REMOVES from an item, not only one it adds.
 *
 * Wavlake's naddr feeds (2026-12) carry the split once, on the channel (artist 90%,
 * wavlake@wavlake.com 10% fee); their items carry none. A track reparsed from such a feed
 * kept its old item split — the keysend node of Wavlake's old feed — because
 * `applyParsedItemFields` wrote `v4vValue` only when the item had one, and every boost
 * path prefers the track's split to the album's. So boosts kept paying the old route.
 *
 * Money depends on this, so the reset needs POSITIVE proof: the item found BY GUID in the
 * raw XML, with no `<podcast:value` inside. "The parser found no split" is not proof: the
 * value parser finds its item by title, and a title it cannot match (the pc2.basspistol.com
 * apostrophe case) reads as "no split" for a track that has one. Wavlake only, for now.
 *
 *   npx tsx --test lib/item-value-reset.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { applyParsedItemFields, type ParsedItem } from './rss-parser-db';
import { itemDeclaresValue } from './feeds/item-block';
import { Prisma } from '@prisma/client';

const WAVLAKE = 'https://wavlake.com/feed/music/56e3cc4c-101a-4fc9-ad37-db1be1627c97';
const OLD_SPLIT = {
  type: 'lightning',
  method: 'keysend',
  recipients: [{ name: 'Sara Jade', address: '02682b7c00000000', type: 'node', split: 90, customKey: '16180339', customValue: 'abc' }],
};

const item = (over: Partial<ParsedItem> = {}): ParsedItem =>
  ({ guid: 'item-1', title: 'Splinters', audioUrl: 'https://stream.wavlake.com/a.mp3', declaresValue: false, ...over }) as ParsedItem;

const reset = (over: Partial<{ feedUrl: string; channelHasValue: boolean; storedValue: unknown }> = {}) => ({
  resetStaleValue: { feedUrl: WAVLAKE, channelHasValue: true, storedValue: OLD_SPLIT, ...over },
});

test('resets a Wavlake track when its item declares no value and the channel has one', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), reset());
  // A Json? column takes Prisma.DbNull, never a bare null (Prisma rejects that at run time).
  // DbNull is what a track that never had a split holds.
  assert.equal(update.v4vValue, Prisma.DbNull);
  assert.equal(update.v4vRecipient, null);
});

test('keeps the split on a title miss: the item declares a value the parser did not read', () => {
  const update: any = {};
  applyParsedItemFields(update, item({ declaresValue: true }), reset());
  assert.equal('v4vValue' in update, false);
  assert.equal('v4vRecipient' in update, false);
});

test('keeps the split when nothing proved the item declares none', () => {
  const update: any = {};
  applyParsedItemFields(update, item({ declaresValue: undefined }), reset());
  assert.equal('v4vValue' in update, false);
});

test('keeps the split for a feed that is not on Wavlake', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), reset({ feedUrl: 'https://example.com/feed.xml' }));
  assert.equal('v4vValue' in update, false);
  const lookalike: any = {};
  applyParsedItemFields(lookalike, item(), reset({ feedUrl: 'https://wavlake.com.evil.net/feed/music/x' }));
  assert.equal('v4vValue' in lookalike, false);
});

test('resets a track on the new naddr host too', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), reset({ feedUrl: 'https://feeds.wavlake.com/v1/album/naddr1qq' }));
  assert.equal(update.v4vValue, Prisma.DbNull);
});

test('keeps the split when the channel has none: nothing would pay instead', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), reset({ channelHasValue: false }));
  assert.equal('v4vValue' in update, false);
});

test('keeps a stored value that carries remote-item data', () => {
  for (const extra of [{ itemGuid: 'x' }, { feedGuid: 'y' }, { remoteStartTime: 12 }]) {
    const update: any = {};
    applyParsedItemFields(update, item(), reset({ storedValue: { ...OLD_SPLIT, ...extra } }));
    assert.equal('v4vValue' in update, false, JSON.stringify(extra));
  }
});

test('does nothing when the track has no split stored', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), reset({ storedValue: null }));
  assert.equal('v4vValue' in update, false);
});

test('no option passed (the create path): no reset', () => {
  const update: any = {};
  applyParsedItemFields(update, item());
  assert.equal('v4vValue' in update, false);
});

test('an item with its own split writes that split', () => {
  const own = { type: 'lightning', method: 'lnaddress', recipients: [{ address: 'a@b.c', split: 100 }] };
  const update: any = {};
  applyParsedItemFields(update, item({ declaresValue: true, v4vValue: own, v4vRecipient: 'a@b.c' }), reset());
  assert.deepEqual(update.v4vValue, own);
  assert.equal(update.v4vRecipient, 'a@b.c');
});

// ── itemDeclaresValue: positive proof from the raw XML, by guid ─────────────────

const feed = (items: string) => `<rss><channel><podcast:value type="lightning" method="lightning"/>${items}</channel></rss>`;

test('an item with <podcast:value> declares a value', () => {
  const xml = feed('<item><guid>item-1</guid><title>A</title><podcast:value type="lightning" method="keysend"><podcast:valueRecipient address="x" split="100"/></podcast:value></item>');
  assert.equal(itemDeclaresValue(xml, 'item-1'), true);
});

test('an item without <podcast:value> declares none', () => {
  const xml = feed('<item><guid isPermaLink="false">item-1</guid><title>A</title></item><item><guid>item-2</guid><podcast:value/></item>');
  assert.equal(itemDeclaresValue(xml, 'item-1'), false);
});

test('a fee-only item still declares a value (the tag is there)', () => {
  const xml = feed('<item><guid>item-1</guid><podcast:value type="lightning" method="lightning"><podcast:valueRecipient address="wavlake@wavlake.com" split="10" fee="true"/></podcast:value></item>');
  assert.equal(itemDeclaresValue(xml, 'item-1'), true);
});

test('a guid in CDATA or with spaces is found', () => {
  const xml = feed('<item><guid><![CDATA[ item-1 ]]></guid><title>A</title></item>');
  assert.equal(itemDeclaresValue(xml, 'item-1'), false);
});

test('no proof means "declares": a missing guid, an unknown guid, or two items with one guid', () => {
  const xml = feed('<item><guid>item-1</guid></item><item><guid>item-1</guid></item>');
  assert.equal(itemDeclaresValue(xml, undefined), true);
  assert.equal(itemDeclaresValue(xml, 'nope'), true);
  assert.equal(itemDeclaresValue(xml, 'item-1'), true);
});

test('a <podcast:valueTimeSplit> alone is not a value tag', () => {
  const vtsOnly = feed('<item><guid>item-1</guid><podcast:valueTimeSplit startTime="1" duration="2" remotePercentage="90"/></item>');
  assert.equal(itemDeclaresValue(vtsOnly, 'item-1'), false);
});

test('the three reparse paths pass the reset, with the stored value selected; the create path does not', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (f: string) => readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  for (const f of ['app/api/admin/reparse-feeds/route.ts', 'app/api/admin/feeds/[id]/reparse/route.ts', 'app/api/feeds/refresh-by-url/route.ts']) {
    const src = read(f);
    assert.match(src, /applyParsedItemFields\(updateData, matchedItem, \{\s*resetStaleValue:/, `${f} must pass resetStaleValue`);
    assert.match(src, /storedValue: track\.v4vValue/, `${f} must hand over the stored split`);
    assert.match(src, /track\.findMany\(\{\s*where: \{ feedId: feed\.id \},\s*select: \{[^}]*v4vValue: true/, `${f} must select v4vValue`);
  }
  // The host check is about where the parsed XML CAME FROM. refresh-by-url is public and fetches the
  // caller's URL (resolvedUrl), which the ladder may map to a Wavlake row from any host (uuid-in-url).
  assert.match(read('app/api/feeds/refresh-by-url/route.ts'), /feedUrl: resolvedUrl,/, 'refresh-by-url must check the URL it fetched');
  assert.doesNotMatch(read('app/api/feeds/route.ts'), /resetStaleValue/, 'creating a track has no stale split to reset');
});
