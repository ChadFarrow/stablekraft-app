/**
 * npx tsx --test lib/downloads/download-group-album.test.ts
 *
 * The album the Downloads page hands the player. On 2026-12-11 a listener's Boost sheet said
 * "Boosting O Come, O Come by Unknown Artist" and "No V4V payment info available for this track"
 * for a song whose feed, row and API all carry the artist and a 6-row value block: the page built
 * the album from the download records alone. Reproduced by `npm run e2e:downloads-boost` (case B).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  downloadGroupToAlbum,
  resolveDownloadTracks,
  resolvedTrackFromApi,
  type DownloadGroup,
  type ResolvedDownloadTrack,
} from './download-group-album';
import type { DownloadRecord } from './downloads-db';
import { formatValueSplitsForBoost, getPrimaryRecipient } from '../v4v-utils';

const FEED_ID = 'middle-season-ep-reflexiones-de-fin-de-ao';
const FEED_GUID = '79b38f23-e459-45d9-a10b-4ce52432de58';
const FEED_URL = 'https://www.doerfelverse.com/artists/middleseason/ep-reflexiones.xml';
const ITEM_GUID = '244fa292-9a46-4170-a9f2-f0f468708b87';
const TRACK_ID = `${FEED_ID}-${ITEM_GUID}`;
const PERSONS = [{ name: 'Middle Season', role: 'band', group: 'music' }];
const VALUE = {
  type: 'lightning',
  method: 'lnaddress',
  recipients: [
    { fee: false, name: 'Middle Season', type: 'lnaddress', split: 90, address: 'middleseasonmusic@fountain.fm' },
    { fee: false, name: 'MSP 2.0', type: 'lnaddress', split: 3, address: 'chadf@getalby.com' },
    { fee: false, name: 'Podcastindex.org', type: 'lnaddress', split: 1, address: 'podcastindex@getalby.com' },
    { fee: false, name: 'DV Media', type: 'lnaddress', split: 4, address: 'sirtjthewrathful@getalby.com' },
    { fee: false, name: 'v4vmusic.com', type: 'lnaddress', split: 1, address: 'kolomona@getalby.com' },
    { fee: false, name: 'BoostrBot', type: 'lnaddress', split: 1, address: 'boostr@getalby.com' },
  ],
};

/** What `/api/music-tracks/[id]` answered for the reported track on 2026-12-11 (trimmed). */
const apiBody = (id = TRACK_ID) => ({
  success: true,
  data: {
    id,
    title: 'O Come, O Come',
    artist: 'Middle Season',
    feedUrl: FEED_URL,
    feedId: FEED_ID,
    feedGuid: FEED_GUID,
    guid: ITEM_GUID,
    v4vValue: VALUE,
    v4vRecipient: 'middleseasonmusic@fountain.fm',
    Feed: { id: FEED_ID, title: 'EP Reflexiones de Fin de año', artist: 'Middle Season', guid: FEED_GUID, persons: PERSONS },
  },
});

/** The records an album download from the album page writes: that page's tracks carry no artist. */
const albumRecords = (): DownloadRecord[] => [
  {
    key: 'https://www.doerfelverse.com/artists/middleseason/01-y-tu.mp3',
    trackId: `${FEED_ID}-36469211-9674-48f2-ab44-681345e18309`,
    trackGuid: '36469211-9674-48f2-ab44-681345e18309',
    title: 'Y Tú',
    albumId: FEED_ID,
    albumTitle: 'EP Reflexiones de Fin de año',
    sizeBytes: 1,
    durationSecs: 94,
    trackOrder: 0,
    createdAt: 1,
    refs: [`album:${FEED_ID}`],
    mediaType: 'audio',
  },
  {
    key: 'https://www.doerfelverse.com/artists/middleseason/02-o-come-o-come.mp3',
    trackId: TRACK_ID,
    trackGuid: ITEM_GUID,
    title: 'O Come, O Come',
    albumId: FEED_ID,
    albumTitle: 'EP Reflexiones de Fin de año',
    sizeBytes: 1,
    durationSecs: 220,
    trackOrder: 1,
    createdAt: 1,
    refs: [`album:${FEED_ID}`],
    mediaType: 'audio',
  },
];
const albumGroup = (): DownloadGroup => ({
  id: FEED_ID,
  kind: 'album',
  title: 'EP Reflexiones de Fin de año',
  records: albumRecords(),
});

const resolvedOf = (...bodies: Array<{ data: { id: string } }>) =>
  new Map(bodies.map((b) => [b.data.id, resolvedTrackFromApi(b, b.data.id)!] as const));

/**
 * The props `components/NowPlayingScreen.tsx` hands `BoostButton` for a track with no VTS, written
 * out from its call site: the same expressions, the same fallbacks.
 */
function nowPlayingBoostProps(album: any, index: number) {
  const currentTrack = album.tracks[index];
  return {
    trackId: currentTrack.id,
    feedId: album.feedId || album.id,
    artistName: currentTrack.artist || album.artist || 'Unknown Artist',
    lightningAddress: getPrimaryRecipient(currentTrack) || getPrimaryRecipient(album),
    valueSplits:
      formatValueSplitsForBoost(currentTrack, album.artist) || formatValueSplitsForBoost(album, album.artist) || [],
    feedUrl: album.feedUrl || album.link,
    episodeGuid: currentTrack.v4vValue?.itemGuid || currentTrack.guid,
    remoteFeedGuid: currentTrack.v4vValue?.feedGuid || album.feedGuid,
    albumName: currentTrack.feedTitle || currentTrack.albumTitle || album.title,
    persons: [...(currentTrack.persons || []), ...(album.persons || [])],
  };
}

test('the reported track: before a lookup the sheet has no artist and nothing to pay', () => {
  // The old builder's output, kept as the offline result: it shows why the sheet said what it said.
  const album = downloadGroupToAlbum(albumGroup(), new Map());
  const props = nowPlayingBoostProps(album, 1);
  assert.equal(props.artistName, 'Unknown Artist');
  assert.deepEqual(props.valueSplits, []);
  assert.equal(props.lightningAddress, undefined);
});

test('the reported track, looked up: the artist and all six recipients reach the Boost sheet', () => {
  const album = downloadGroupToAlbum(albumGroup(), resolvedOf(apiBody()));
  const props = nowPlayingBoostProps(album, 1);
  assert.equal(props.artistName, 'Middle Season');
  assert.equal(props.valueSplits.length, 6);
  assert.deepEqual(
    props.valueSplits.map((s) => [s.name, s.address, s.split, s.type]),
    VALUE.recipients.map((r) => [r.name, r.address, r.split, r.type])
  );
  assert.equal(props.lightningAddress, 'middleseasonmusic@fountain.fm');
  assert.equal(props.trackId, TRACK_ID);
  assert.equal(props.feedId, FEED_ID);
  assert.equal(props.feedUrl, FEED_URL);
  assert.equal(props.remoteFeedGuid, FEED_GUID);
  assert.equal(props.episodeGuid, ITEM_GUID);
  assert.deepEqual(props.persons, PERSONS);
});

test('the sheet gets the same props from /downloads as from the album page', () => {
  // The album page's album (`/api/albums/[slug]`, 2026-12-11, trimmed to what Now Playing reads):
  // the artist and feed identity on the album, the split on each track, no artist on a track.
  const albumPage = {
    id: 'ep-reflexiones-de-fin-de-ao-middle',
    feedId: FEED_ID,
    title: 'EP Reflexiones de Fin de año',
    artist: 'Middle Season',
    feedUrl: FEED_URL,
    feedGuid: FEED_GUID,
    persons: PERSONS,
    v4vValue: VALUE,
    v4vRecipient: 'middleseasonmusic@fountain.fm',
    tracks: albumRecords().map((r) => ({
      id: r.trackId,
      guid: r.trackGuid,
      title: r.title,
      url: r.key,
      v4vValue: VALUE,
      v4vRecipient: 'middleseasonmusic@fountain.fm',
    })),
  };
  const downloads = downloadGroupToAlbum(
    albumGroup(),
    resolvedOf(apiBody(), apiBody(albumRecords()[0].trackId!))
  );
  for (const i of [0, 1]) {
    assert.deepEqual(nowPlayingBoostProps(downloads, i), nowPlayingBoostProps(albumPage, i), `track ${i}`);
  }
});

test('playback data stays as it was: the cached key is the URL, the record order is kept', () => {
  const album = downloadGroupToAlbum(albumGroup(), resolvedOf(apiBody())) as any;
  assert.deepEqual(
    album.tracks.map((t: any) => [t.url, t.guid, t.title, t.duration]),
    albumRecords().map((r) => [r.key, r.trackGuid, r.title, String(r.durationSecs)])
  );
  assert.equal(album.title, 'EP Reflexiones de Fin de año');
});

test('a record that names its artist keeps it while offline; a lookup never blanks it', () => {
  const group = albumGroup();
  group.records = group.records.map((r) => ({ ...r, artist: 'Middle Season' }));
  const offline = downloadGroupToAlbum(group, new Map()) as any;
  assert.equal(offline.artist, 'Middle Season');
  assert.equal(offline.tracks[1].artist, 'Middle Season');
  assert.equal(offline.tracks[1].id, TRACK_ID);

  const noArtist = apiBody();
  (noArtist.data as any).artist = null;
  (noArtist.data.Feed as any).artist = null;
  const looked = downloadGroupToAlbum(group, resolvedOf(noArtist)) as any;
  assert.equal(looked.tracks[1].artist, 'Middle Season');
  assert.equal(looked.artist, 'Middle Season');
});

test('individually saved tracks from different feeds: each keeps its own feed, none is the album\'s', () => {
  const other = {
    success: true,
    data: {
      id: 'loose-prober-loose-probe-single-x1',
      artist: 'Loose Prober',
      feedId: 'loose-prober-loose-probe-single',
      feedUrl: 'https://example.com/single.xml',
      feedGuid: '88888888-8888-4888-8888-888888888888',
      v4vValue: { recipients: [{ name: 'Loose Prober', type: 'lnaddress', split: 100, address: 'loose@example.com' }] },
      v4vRecipient: 'loose@example.com',
      persons: [{ name: 'A Guest', role: 'guest' }],
      Feed: { id: 'loose-prober-loose-probe-single', title: 'Loose Probe Single', artist: 'Loose Prober', persons: [{ name: 'Loose Prober', role: 'band' }] },
    },
  };
  const records: DownloadRecord[] = [
    { ...albumRecords()[1], albumId: undefined, albumTitle: undefined, trackOrder: undefined, refs: ['track'] },
    {
      key: 'https://example.com/loose.mp3',
      trackId: other.data.id,
      trackGuid: 'x1',
      title: 'Loose Song',
      sizeBytes: 1,
      createdAt: 2,
      refs: ['track'],
      mediaType: 'audio',
    },
  ];
  const album = downloadGroupToAlbum(
    { id: 'loose', kind: 'loose', title: 'Individual tracks', records },
    resolvedOf(apiBody(), other)
  ) as any;
  // No album-wide feed: a mixed list has none, and naming the first track's would put the wrong
  // feed on the other's boost (docs/boost-notes.md, #259 to #264).
  assert.equal(album.feedId, undefined);
  assert.equal(album.feedUrl, undefined);
  assert.equal(album.feedGuid, undefined);
  assert.equal(album.persons, undefined);

  const a = nowPlayingBoostProps(album, 0);
  assert.equal(a.artistName, 'Middle Season');
  assert.equal(a.albumName, 'EP Reflexiones de Fin de año');
  assert.equal(a.valueSplits.length, 6);
  assert.deepEqual(a.persons, PERSONS);
  const b = nowPlayingBoostProps(album, 1);
  assert.equal(b.artistName, 'Loose Prober');
  assert.equal(b.albumName, 'Loose Probe Single');
  assert.deepEqual(b.valueSplits.map((s) => s.address), ['loose@example.com']);
  assert.deepEqual(b.persons.map((p: any) => p.name), ['A Guest', 'Loose Prober']);
});

test('an album group whose rows name two feeds gets no album-wide feed', () => {
  const second = apiBody(albumRecords()[0].trackId!);
  second.data.feedId = 'some-other-feed';
  const album = downloadGroupToAlbum(albumGroup(), resolvedOf(apiBody(), second)) as any;
  assert.equal(album.feedId, undefined);
  assert.equal(album.feedGuid, undefined);
});

test('resolvedTrackFromApi takes only an answer for the id it asked about', () => {
  assert.equal(resolvedTrackFromApi(apiBody(), 'another-id'), null);
  assert.equal(resolvedTrackFromApi({ success: false, error: 'Track not found' }, TRACK_ID), null);
  assert.equal(resolvedTrackFromApi(null, TRACK_ID), null);
  assert.equal(resolvedTrackFromApi('<html>', TRACK_ID), null);
  const odd = apiBody();
  (odd.data as any).artist = 42;
  (odd.data as any).v4vValue = 'not a block';
  (odd.data.Feed as any).persons = 'not a list';
  const r = resolvedTrackFromApi(odd, TRACK_ID)!;
  assert.equal(r.artist, undefined);
  assert.equal(r.v4vValue, undefined);
  assert.equal(r.feedPersons, undefined);
  assert.equal(r.feedArtist, 'Middle Season');
});

test('resolveDownloadTracks: one lookup per id, a few at a time, failures skipped', async () => {
  const asked: string[] = [];
  let running = 0;
  let peak = 0;
  const fetchJson = async (url: string): Promise<unknown> => {
    asked.push(url);
    running++;
    peak = Math.max(peak, running);
    await new Promise((r) => setTimeout(r, 5));
    running--;
    const id = decodeURIComponent(url.split('/').pop()!);
    if (id === 'broken') throw new Error('500');
    if (id === 'gone') return { success: false };
    return apiBody(id);
  };
  const ids = ['a', 'b', 'a', 'broken', 'gone', 'c', 'd', 'e', 'f'];
  const found = await resolveDownloadTracks(ids, fetchJson, { concurrency: 3 });
  assert.equal(asked.length, 8, 'the repeated id is asked once');
  assert.ok(peak <= 3, `at most 3 at a time (peak ${peak})`);
  assert.deepEqual([...found.keys()].sort(), ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.ok(asked.every((u) => u.startsWith('/api/music-tracks/')));
});

test('resolveDownloadTracks: an id is sent encoded, and a slow lookup is dropped at its timeout', async () => {
  const asked: string[] = [];
  const fetchJson = (url: string, signal: AbortSignal) =>
    new Promise<unknown>((resolve, reject) => {
      asked.push(url);
      if (url.endsWith('fast')) return resolve(apiBody('fast'));
      signal.addEventListener('abort', () => reject(new Error('aborted')));
    });
  const found = await resolveDownloadTracks(['a/b?c', 'fast'], fetchJson, { timeoutMs: 20 });
  assert.equal(asked[0], '/api/music-tracks/a%2Fb%3Fc');
  assert.deepEqual([...found.keys()], ['fast']);
});

test('resolveDownloadTracks: a stopped page asks nothing more', async () => {
  const stop = new AbortController();
  let asked = 0;
  const fetchJson = async (url: string) => {
    asked++;
    stop.abort();
    return apiBody(decodeURIComponent(url.split('/').pop()!));
  };
  const found = await resolveDownloadTracks(['a', 'b', 'c', 'd'], fetchJson, { concurrency: 1, signal: stop.signal });
  assert.equal(asked, 1);
  assert.equal(found.size, 0, 'an answer that lands after the stop is not used');
});

test('a group with no records still builds', () => {
  const album = downloadGroupToAlbum({ id: 'x', kind: 'album', title: 'Empty', records: [] }, new Map()) as any;
  assert.deepEqual(album.tracks, []);
  assert.equal(album.artist, 'Unknown Artist');
});

// Keep the type import used: the map the page holds is keyed by track id.
const _typed: Map<string, ResolvedDownloadTrack> = new Map();
void _typed;
