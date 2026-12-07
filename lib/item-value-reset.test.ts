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
    // One helper builds the reset from the parsed feed: the channel check and the final URL
    // live there, so no route can hand-roll a `channelHasValue` that reads an item's split.
    assert.match(
      src,
      /applyParsedItemFields\(updateData, matchedItem, \{\s*resetStaleValue: staleValueResetFor\(\s*parsedFeed,\s*\w+(\.\w+)?,\s*track\.v4vValue,/,
      `${f} must pass resetStaleValue built by staleValueResetFor`
    );
    assert.doesNotMatch(src, /channelHasValue:/, `${f} must not hand-roll channelHasValue`);
    assert.match(src, /track\.findMany\(\{\s*where: \{ feedId: feed\.id \},\s*select: \{[^}]*v4vValue: true/, `${f} must select v4vValue`);
  }
  // The host check is about where the parsed XML CAME FROM. refresh-by-url is public and fetches the
  // caller's URL (resolvedUrl), which the ladder may map to a Wavlake row from any host (uuid-in-url).
  assert.match(
    read('app/api/feeds/refresh-by-url/route.ts'),
    /staleValueResetFor\(\s*parsedFeed,\s*resolvedUrl,/,
    'refresh-by-url must check the URL it fetched'
  );
  assert.doesNotMatch(read('app/api/feeds/route.ts'), /resetStaleValue/, 'creating a track has no stale split to reset');
});

// ── Final review, 2026-12-06 ────────────────────────────────────────────────────────────
// 1. "The channel has a split" read parsedFeed.v4vValue, which parseV4VFromXML takes from the
//    FIRST <podcast:value> in the document: an item's split when the channel has none. Then a
//    track whose item declares none was reset, and its boosts paid ANOTHER track's split.
// 2. The host check read the URL before redirects. A Wavlake URL that now redirects to another
//    host (41 albums PI lists on feeds.fountain.fm) would reset from that host's XML.
import { parseRSSFeedWithSegments, staleValueResetFor } from './rss-parser-db';
import { channelDeclaresValue } from './feeds/item-block';

const VAL = (name: string) =>
  `<podcast:value type="lightning" method="keysend"><podcast:valueRecipient name="${name}" type="lnaddress" address="${name}@x.com" split="100"/></podcast:value>`;

test('channelDeclaresValue reads the channel, never an item or a live item', () => {
  assert.equal(channelDeclaresValue(`<rss><channel><title>A</title><item><guid>g-1</guid>${VAL('One')}</item><item><guid>g-2</guid></item></channel></rss>`), false);
  assert.equal(channelDeclaresValue(`<rss><channel>${VAL('Chan')}<item><guid>g</guid></item></channel></rss>`), true);
  assert.equal(channelDeclaresValue(`<rss><channel><item><guid>g</guid></item>${VAL('Chan')}</channel></rss>`), true, 'after the items');
  assert.equal(
    channelDeclaresValue(`<rss><channel><podcast:liveItem status="live">${VAL('Live')}</podcast:liveItem><item><guid>g</guid></item></channel></rss>`),
    false
  );
  assert.equal(channelDeclaresValue(`<rss><channel><podcast:valueTimeSplit startTime="1" duration="2"/></channel></rss>`), false);
  assert.equal(channelDeclaresValue('not xml'), false);
});

const parsed = (over: Record<string, unknown> = {}) =>
  ({ title: 'A', v4vValue: { recipients: [{ name: 'One', address: 'one@x.com', split: 100 }] }, channelDeclaresValue: true, finalUrl: WAVLAKE, ...over }) as any;

test("no reset when the only split in the feed is another item's", () => {
  const update: any = {};
  applyParsedItemFields(update, item(), { resetStaleValue: staleValueResetFor(parsed({ channelDeclaresValue: false }), WAVLAKE, OLD_SPLIT, 't') });
  assert.equal('v4vValue' in update, false);
});

test('reset when the channel itself declares the split', () => {
  const update: any = {};
  applyParsedItemFields(update, item(), { resetStaleValue: staleValueResetFor(parsed(), WAVLAKE, OLD_SPLIT, 't') });
  assert.equal(update.v4vValue, Prisma.DbNull);
});

test('no reset when a Wavlake URL ended on another host', () => {
  const update: any = {};
  const off = parsed({ finalUrl: 'https://feeds.fountain.fm/abc' });
  applyParsedItemFields(update, item(), { resetStaleValue: staleValueResetFor(off, WAVLAKE, OLD_SPLIT, 't') });
  assert.equal('v4vValue' in update, false);
});

test('reset when a Wavlake URL ended on the new Wavlake host', () => {
  const update: any = {};
  const moved = parsed({ finalUrl: 'https://feeds.wavlake.com/v1/album/naddr1qq' });
  applyParsedItemFields(update, item(), { resetStaleValue: staleValueResetFor(moved, WAVLAKE, OLD_SPLIT, 't') });
  assert.equal(update.v4vValue, Prisma.DbNull);
});

// The parse sets both flags. Without this, deleting the line that sets declaresValue kept every
// test green while the reset silently stopped. An IP literal: no DNS (checks.sh blocks it).
test('the parser sets declaresValue per item and channelDeclaresValue for the feed', async () => {
  const xml = (channel: string) => `<?xml version="1.0"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel><title>Album</title>
<item><title>One</title><guid>g-1</guid><enclosure url="https://example.com/1.mp3" type="audio/mpeg" length="1"/>${VAL('One')}</item>
<item><title>Two</title><guid>g-2</guid><enclosure url="https://example.com/2.mp3" type="audio/mpeg" length="1"/></item>
${channel}</channel></rss>`;
  const original = globalThis.fetch;
  try {
    for (const [channel, expected] of [[VAL('Chan'), true], ['', false]] as const) {
      globalThis.fetch = (async () => new Response(xml(channel), { status: 200 })) as typeof fetch;
      const feed = await parseRSSFeedWithSegments('https://93.184.215.14/feed.xml');
      assert.equal(feed.channelDeclaresValue, expected, `channel split ${expected ? 'present' : 'absent'}`);
      const byGuid = new Map(feed.items.map((i) => [i.guid, i.declaresValue]));
      assert.equal(byGuid.get('g-1'), true);
      assert.equal(byGuid.get('g-2'), false);
    }
  } finally {
    globalThis.fetch = original;
  }
});
