// Run: npm run test:one -- lib/catalog/one-tile-per-feed.test.ts
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { naddrEncode } from 'nostr-tools/nip19';
import { oneTilePerFeed } from './one-tile-per-feed';

const album = (id: string, feedUrl: string, trackCount: number, over: { title?: string; artist?: string } = {}) => ({
  id, title: 'Willow', artist: 'Saltbreaker', feedUrl, trackCount, ...over,
});
type Row = ReturnType<typeof album>;
const tiles = (rows: Row[], chosen: Array<[string, string]> = []) => oneTilePerFeed(rows, new Map(chosen)).map((a) => a.id);

const A = 'https://music.example.com/a.xml';
const B = 'https://other.example.net/b.xml';
const UUID = 'bf11ab8d-492a-4da3-b785-9bc19492e4e3';

test('two feeds with one title and artist both stay, however many songs each has', () => {
  assert.deepEqual(tiles([album('short', A, 1), album('long', B, 9)]), ['short', 'long']);
  assert.deepEqual(tiles([album('long', B, 9), album('short', A, 1)]), ['long', 'short']);
  assert.deepEqual(tiles([album('a', A, 3), album('b', B, 3), album('c', 'https://music.example.com/c.xml', 4)]), ['a', 'b', 'c']);
  const onWavlake = (n: number) => `https://wavlake.com/feed/music/${UUID.slice(0, -1)}${n}`;
  assert.deepEqual(tiles([album('single', onWavlake(1), 1), album('ep', onWavlake(2), 3)]), ['single', 'ep']);
});

test('two rows of one feed are one tile: the row with more songs, else the first', () => {
  for (const [one, two] of [
    [A, A],
    ['https://www.example.com/feed/music/', 'http://example.com/feed/music'],
    ['https://example.com/two words.xml', 'https://EXAMPLE.com/two%20words.xml'],
    [`https://wavlake.com/feed/music/${UUID}`, `https://www.wavlake.com/feed/${UUID.toUpperCase()}`],
  ]) {
    assert.deepEqual(tiles([album('1', one, 1), album('2', two, 6)]), ['2'], `${one} ${two}`);
    assert.deepEqual(tiles([album('1', one, 6), album('2', two, 1)]), ['1'], `${one} ${two}`);
    assert.deepEqual(tiles([album('1', one, 6), album('2', two, 6)]), ['1'], `${one} ${two}`);
  }
});

test('what looks like one feed and is not: both stay', () => {
  const naddr = naddrEncode({ identifier: UUID, pubkey: '1'.repeat(64), kind: 34139 });
  for (const [one, two] of [
    ['https://example.com/feed.xml', 'https://example.com/feed.xml?guid=2'],
    ['https://example.com/Feed.xml', 'https://example.com/feed.xml'],
    ['https://example.com/a.xml', 'https://example.com:8443/a.xml'],
    ['https://example.com/a/b.xml', 'https://example.com/a%2Fb.xml'],
    [`https://wavlake.com/feed/music/${UUID}`, `https://feeds.wavlake.com/v1/album/${naddr}`],
    ['', ''],
    ['not an address', 'no address'],
  ]) {
    assert.deepEqual(tiles([album('1', one, 1), album('2', two, 6)]), ['1', '2'], `${one} ${two}`);
  }
});

test('a very long address is compared at once', () => {
  const long = `https://example.com/${'/'.repeat(100_000)}x`;
  const start = performance.now();
  assert.deepEqual(tiles([album('1', long, 1), album('2', `${long}y`, 6)]), ['1', '2']);
  assert.ok(performance.now() - start < 500, `${Math.round(performance.now() - start)} ms`);
});

test('a copy without songs gives way to one with songs, and is shown when no copy has any', () => {
  assert.deepEqual(tiles([album('empty', A, 0), album('full', B, 1)]), ['full']);
  assert.deepEqual(tiles([album('1', A, 2), album('empty', 'https://x.example.com/', 0), album('2', B, 1)]), ['1', '2']);
  assert.deepEqual(tiles([album('first', A, 0), album('second', B, 0)]), ['first']);
  assert.deepEqual(tiles([album('only', A, 0)]), ['only']);
});

test('the copy that the shared rule chose is the only tile of its side', () => {
  const rows = [album('other', B, 9), album('chosen', A, 2)];
  assert.deepEqual(tiles(rows, [['hidden', 'chosen']]), ['chosen']);
  assert.deepEqual(tiles(rows, [['hidden', 'elsewhere']]), ['other', 'chosen']);
  assert.deepEqual(tiles([album('c1', A, 2), album('c2', B, 3)], [['x', 'c1'], ['y', 'c2']]), ['c2'], 'two chosen: the one with more songs');
});

test('Wavlake and the other hosts are compared apart', () => {
  const w = album('w', `https://wavlake.com/feed/music/${UUID}`, 0);
  assert.deepEqual(tiles([w, album('own', A, 5)]), ['w', 'own'], 'only the shared rule compares the two sides');
  assert.deepEqual(tiles([w, album('own', A, 5)], [['x', 'own']]), ['w', 'own']);
});

test('another title or artist is another album; case and outer spaces do not matter', () => {
  assert.deepEqual(tiles([album('1', A, 1), album('2', A, 2, { title: 'Willow II' }), album('3', A, 3, { artist: 'Someone' })]), ['1', '2', '3']);
  assert.deepEqual(tiles([album('1', A, 1), album('2', A, 2, { title: ' WILLOW ', artist: 'saltbreaker\n' })]), ['2']);
});

test('the order of the list stays', () => {
  const rows = [album('z', A, 1, { title: 'Z' }), album('1', A, 1), album('m', A, 1, { title: 'M' }), album('2', A, 6), album('a', B, 1, { title: 'A' })];
  assert.deepEqual(tiles(rows), ['z', 'm', '2', 'a']);
});

test('the titles that stood on one side more than once on 2026-12-22', () => {
  const W = 'https://wavlake.com/feed/music/';
  const RNR = 'https://rocknrollbreakheart.com/msp/';
  const MSP = 'https://msp.podtards.com/api/hosted/';
  /** Title, the two feeds with their songs, and the songs of each tile. One title each; the artist does not matter here. */
  const day: Array<[string, [string, number], [string, number], number[]]> = [
    ['The River', [`${W}ba9e1d9a-95cf-4a4a-818c-5a44a836935a`, 1], [`${W}d777e549-af78-404d-8efa-b846aff16094`, 6], [1, 6]],
    ["C'est La Vie", [`${W}02df540e-6f2e-4f5c-805b-a97007544c3d`, 1], [`${W}d1c11983-5347-416b-8474-0559ba786bb6`, 7], [1, 7]],
    ['Willow', [`${W}bf11ab8d-492a-4da3-b785-9bc19492e4e3`, 1], [`${W}2f450bd1-c131-4059-8e69-fc05359110be`, 3], [1, 3]],
    ['inpc', ['https://pirate.mxtthxw.art/@inpc/feed.xml?guid=20a6af46-84cc-52a8-99ee-974f53d14fd0', 4], ['https://pirate.mxtthxw.art/@inpc/feed.xml', 1], [4, 1]],
    ['test', [`${MSP}1bc61142-f816-4b12-84f5-1788f5b9a09c.xml`, 1], [`${MSP}a1bb2725-b82a-447f-87e6-d5a339b74b4f.xml`, 1], [1, 1]],
    ['Protologic Music', ['https://www.haciendoelsueco.com/feed/protologic/', 1], ['https://www.haciendoelsueco.com/feed/protologic', 6], [6]],
    ['Midnight Breakheart', [`${RNR}MidnightBreakheart/midnightbreakheart.xml`, 0], [`${RNR}MidnightBreakheart/midnight breakheart.xml`, 6], [6]],
    ["Rock'n'Roll Breakheart", [`${RNR}RNRBH/rocknrollbreakheart.xml`, 0], [`${RNR}RNRBH/rock'n'roll%20breakheart.xml`, 7], [7]],
    ['MSP 2.0 test album', [`${MSP}a8d0625c-c54b-46db-ba30-faee515b5279.xml`, 4], [`${MSP}de2ce8a1-29d7-4c95-9cfc-7fed65a0b787.xml`, 0], [4]],
    ['Come Back to Me', ['https://www.doerfelverse.com/feeds/come-back-to-me.xml', 1], ['https://doerfelverse.com/feeds/come-back-to-me.xml', 0], [1]],
    // Nine more were one feed under two spellings of its address, one row with no songs: the full row, as in the four above.
  ];
  const rows = day.flatMap(([title, ...rest]) => (rest.slice(0, 2) as Array<[string, number]>).map(([url, songs], n) => album(`${title} ${n}`, url, songs, { title })));
  for (const [title, , , expected] of day) {
    assert.deepEqual(oneTilePerFeed(rows, new Map()).filter((a) => a.title === title).map((a) => a.trackCount), expected, title);
  }
  // Both copies stand in the artist's own folder and have the same three songs: the shared rule chooses one of them.
  const crystal = [album('new', `${RNR}2CrystalBalls/2crystalballs.xml`, 3), album('old', `${RNR}2CrystalBalls/2 crystal balls.xml`, 3)];
  assert.deepEqual(tiles(crystal, [['6965111', 'old']]), ['old']);
});
