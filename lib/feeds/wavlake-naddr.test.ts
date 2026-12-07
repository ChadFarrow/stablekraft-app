/**
 * Wavlake moved its album feeds to `feeds.wavlake.com/v1/album/naddr1…` (seen 2026-12-06):
 * a NIP-19 address of a kind 34139 event whose `d` identifier is the album's old UUID.
 * The old `wavlake.com/feed/music/<uuid>` URL 302s there. No UUID shows in the new URL,
 * so the ladder's uuid-in-URL rung misses it; this decoder is what lets a podping or a
 * remoteItem that names the new URL find the row stored under the old one.
 *
 *   npx tsx --test lib/feeds/wavlake-naddr.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nip19 } from 'nostr-tools';
import { wavlakeNaddrAlbumId } from './wavlake-naddr';
import { isBlacklistedFeedUrl, isPlaylistSourceFeedUrl, PLAYLIST_SOURCE_FEED_URLS } from '../feed-exclusions';

// Splinters, by Sara Jade — the live naddr URL its old URL redirected to on 2026-12-06.
const SPLINTERS =
  'naddr1qqjr2dn9xd3kxdrr95cnqvtp956xvcee94skgveh94jxyvtzv5cnvv3hvvunwq3q7tc9tvnk0gcpgy8uerwk6vsxxd60lnlu93690hckwnqh68u3ffkqxpqqqzz4kt59l03';
const WAVLAKE_PUBKEY = 'f2f055b2767a301410f9c8dd6d3206337a7fcffc2c7457df16749a17d1f914a6';

const naddrFor = (identifier: string) =>
  nip19.naddrEncode({ kind: 34139, pubkey: WAVLAKE_PUBKEY, identifier });

test('decodes the album UUID from a Wavlake naddr URL', () => {
  assert.equal(
    wavlakeNaddrAlbumId(`https://feeds.wavlake.com/v1/album/${SPLINTERS}`),
    '56e3cc4c-101a-4fc9-ad37-db1be1627c97'
  );
});

test('lower-cases the UUID', () => {
  const url = `https://feeds.wavlake.com/v1/album/${naddrFor('56E3CC4C-101A-4FC9-AD37-DB1BE1627C97')}`;
  assert.equal(wavlakeNaddrAlbumId(url), '56e3cc4c-101a-4fc9-ad37-db1be1627c97');
});

test('null for another host, dot-boundary', () => {
  assert.equal(wavlakeNaddrAlbumId(`https://feeds.wavlake.com.evil.net/v1/album/${SPLINTERS}`), null);
  assert.equal(wavlakeNaddrAlbumId(`https://example.com/v1/album/${SPLINTERS}`), null);
  assert.equal(wavlakeNaddrAlbumId(`https://notwavlake.com/v1/album/${SPLINTERS}`), null);
});

test('null for a channel URL', () => {
  assert.equal(wavlakeNaddrAlbumId('https://feeds.wavlake.com/v1/channel/d115de299bf90e43a13a0252473237fa'), null);
});

test('null for a broken naddr, without a throw', () => {
  const broken = SPLINTERS.slice(0, -1) + (SPLINTERS.endsWith('3') ? '4' : '3');
  assert.equal(wavlakeNaddrAlbumId(`https://feeds.wavlake.com/v1/album/${broken}`), null);
  assert.equal(wavlakeNaddrAlbumId('not a url'), null);
});

test('null when the identifier is not a UUID', () => {
  assert.equal(wavlakeNaddrAlbumId(`https://feeds.wavlake.com/v1/album/${naddrFor('abc')}`), null);
});

test('null for an old-form URL (rung 3 already finds those)', () => {
  assert.equal(wavlakeNaddrAlbumId('https://wavlake.com/feed/music/56e3cc4c-101a-4fc9-ad37-db1be1627c97'), null);
});

test('a blacklisted album is blacklisted by its naddr URL too', () => {
  const url = `https://feeds.wavlake.com/v1/album/${naddrFor('9a5340e4-50ca-48c3-9b06-3f6b782b5131')}`;
  assert.equal(isBlacklistedFeedUrl(url), true);
});

test('an album that is not blacklisted stays allowed by its naddr URL', () => {
  assert.equal(isBlacklistedFeedUrl(`https://feeds.wavlake.com/v1/album/${SPLINTERS}`), false);
});

test('a Wavlake playlist source matches by its naddr URL too, when one exists', () => {
  const wavlakeSource = PLAYLIST_SOURCE_FEED_URLS.map((u) => u.match(/wavlake\.com\/feed\/(?:music\/)?([0-9a-f-]{36})/i)?.[1]).find(Boolean);
  if (!wavlakeSource) return; // no Wavlake playlist source today: nothing to keep in sync
  assert.equal(isPlaylistSourceFeedUrl(`https://feeds.wavlake.com/v1/album/${naddrFor(wavlakeSource)}`), true);
});

test('the lookup ladder has a naddr rung, after the uuid-in-url rung', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync(new URL('../feed-lookup.ts', import.meta.url), 'utf8');
  assert.match(src, /export type FeedUrlMatchKind = [^;]*'wavlake-naddr'/, 'FeedUrlMatchKind must name the rung');
  const uuidRung = src.indexOf("matchedVia: 'uuid-in-url'");
  const naddrRung = src.indexOf("matchedVia: 'wavlake-naddr'");
  assert.ok(uuidRung > 0 && naddrRung > uuidRung, 'rung order is load-bearing: exact, loose, uuid-in-url, then naddr');
  const rung = src.slice(src.indexOf('wavlakeNaddrAlbumId('), naddrRung);
  assert.match(rung, /contains: [a-zA-Z]+, mode: 'insensitive'/, 'the stored URL must contain the album id');
  assert.match(rung, /contains: 'wavlake\.com', mode: 'insensitive'/, 'and be a Wavlake URL, so a UUID elsewhere cannot match');
});
