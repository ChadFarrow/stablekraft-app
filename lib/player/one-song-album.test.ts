import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { oneSongAlbum, payableSongAlbum, songArtist, type PayableSongRow, type SongRow } from './one-song-album';
import { albumSessionKey } from '../playback-state';

const row: SongRow = {
  title: 'Plain Song', artist: null, album: null, audioUrl: 'https://example.com/1.mp3', image: null, startTime: null, endTime: null,
  Feed: { id: 'plain-album', title: 'Plain Album', artist: 'Plain Band', image: 'https://example.com/cover.jpg' },
};

test('the names of a song come from its row, else from its feed', () => {
  const album = oneSongAlbum(row);
  assert.deepEqual([album.title, album.artist, album.coverArt, album.feedId], ['Plain Album', 'Plain Band', 'https://example.com/cover.jpg', 'plain-album']);
  assert.deepEqual([album.tracks[0].title, album.tracks[0].artist, album.tracks[0].image], ['Plain Song', 'Plain Band', 'https://example.com/cover.jpg']);

  const own = oneSongAlbum({ ...row, artist: 'Guest', image: 'https://example.com/song.jpg' });
  assert.equal(own.tracks[0].artist, 'Guest');
  assert.equal(own.tracks[0].image, 'https://example.com/song.jpg');
  assert.equal(own.artist, 'Plain Band', 'the album keeps the artist of the feed');
});

test('a row with no feed still has a name everywhere', () => {
  const album = oneSongAlbum({ title: 'Lost Song', audioUrl: 'https://example.com/2.mp3' });
  assert.deepEqual([album.title, album.artist, album.tracks[0].title, album.tracks[0].artist], ['Lost Song', 'Unknown Artist', 'Lost Song', 'Unknown Artist']);
  assert.equal(songArtist({ title: 'x', audioUrl: 'y', Feed: { id: 'f' } }), 'Unknown Artist');
});

test('a part of a file keeps its start and its end', () => {
  const [part] = oneSongAlbum({ ...row, startTime: 60, endTime: 120 }).tracks;
  assert.deepEqual([part.startTime, part.endTime], [60, 120]);
  assert.deepEqual([oneSongAlbum(row).tracks[0].startTime, oneSongAlbum({ ...row, startTime: 0 }).tracks[0].startTime], [undefined, 0]);
});

test('names only: a row with a value block hands no payee to the player', () => {
  const album = oneSongAlbum({ ...row, id: 'song-1', v4vValue: { recipients: [] }, v4vRecipient: 'a@example.com' } as SongRow);
  assert.equal(album.tracks[0].id, undefined);
  for (const at of [album, album.tracks[0]]) assert.ok(!('v4vValue' in at) && !('v4vRecipient' in at));
});

const split = (address: string) => ({ type: 'lightning', method: 'keysend', recipients: [{ name: address, type: 'node', address, split: 100, customKey: '696969', customValue: 'acct' }] });
const full: PayableSongRow = {
  ...row, id: 'song-1', guid: 'item-1', v4vValue: split('own'), v4vRecipient: null, persons: [{ name: 'Guest' }],
  valueTimeSplits: [{ startTime: 0, duration: 5, remotePercentage: 90 }], chapters: [{ title: 'One', startTime: 0 }], chaptersUrl: 'https://example.com/chapters.json',
  mediaType: 'video', alternateEnclosures: [{ type: 'video/mp4' }],
  Feed: { ...row.Feed!, guid: 'feed-guid', originalUrl: 'https://example.com/feed.xml', v4vValue: split('album'), v4vRecipient: 'band@example.com', persons: [{ name: 'Band' }] },
};

test('a payable song: its own split on the song, the split of its feed on the album, never mixed', () => {
  const album = payableSongAlbum(full) as any;
  assert.deepEqual(album.tracks[0].v4vValue, split('own'));
  assert.deepEqual(album.v4vValue, split('album'));
  assert.equal(album.v4vRecipient, 'band@example.com');
  assert.equal(album.tracks.length, 1);

  // With no split of its own the song says so. The player then takes that of the album.
  const plain = payableSongAlbum({ ...full, v4vValue: null }) as any;
  assert.equal(plain.tracks[0].v4vValue, undefined);
  assert.equal(plain.tracks[0].v4vRecipient, undefined);
  assert.deepEqual(plain.v4vValue, split('album'));

  // The album keeps its own block also when only the song has one: nobody else's stands in for it.
  const songOnly = payableSongAlbum({ ...full, Feed: row.Feed }) as any;
  assert.equal(songOnly.v4vValue, undefined);
  assert.equal(songOnly.v4vRecipient, undefined);
});

test('a payable song carries what a boost names, its time splits and its chapters', () => {
  const album = payableSongAlbum(full) as any;
  assert.deepEqual([album.feedId, album.feedGuid, album.feedUrl, album.persons], ['plain-album', 'feed-guid', 'https://example.com/feed.xml', [{ name: 'Band' }]]);
  const [song] = album.tracks;
  assert.deepEqual([song.id, song.guid, song.persons], ['song-1', 'item-1', [{ name: 'Guest' }]]);
  assert.deepEqual([song.valueTimeSplits, song.chapters, song.chaptersUrl], [full.valueTimeSplits, full.chapters, full.chaptersUrl]);
  assert.deepEqual([song.mediaType, song.alternateEnclosures], ['video', full.alternateEnclosures]);
  assert.deepEqual([album.title, album.artist, song.title, song.artist], ['Plain Album', 'Plain Band', 'Plain Song', 'Plain Band'], 'the names stay as they are');
});

test('a value block that is stored as text is read, and a broken one pays nobody', () => {
  const text = payableSongAlbum({ ...full, v4vValue: JSON.stringify(split('own')) }) as any;
  assert.deepEqual(text.tracks[0].v4vValue, split('own'));
  for (const bad of ['{', '"x"', 'null', 7, []]) assert.equal((payableSongAlbum({ ...full, v4vValue: bad }) as any).tracks[0].v4vValue, undefined, String(bad));
});

test('two songs of one feed are two albums for the player', () => {
  // The player tells a new song by this id. With one id for both, the time split of the first episode
  // is paid when the second one starts, and a kept place moves from one song to the other.
  const [a, b] = ['song-1', 'song-2'].map((id) => payableSongAlbum({ ...full, id }));
  assert.notEqual(a.id, b.id);
  assert.notEqual(albumSessionKey(a), albumSessionKey(b));
});

test('/library hands over the payable song, /music-tracks names only, and the API returns what the first one reads', () => {
  const read = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), 'utf8');
  assert.match(read('components/DatabaseMusicPlayer.tsx'), /playAlbum\(payableSongAlbum\(/);
  const segments = read('app/music-tracks/page.tsx');
  assert.match(segments, /playAlbum\(oneSongAlbum\(/);
  assert.doesNotMatch(segments, /payableSongAlbum/);
  const list = read('app/api/tracks/route.ts').split('export async function POST')[0];
  for (const field of ['guid', 'originalUrl', 'v4vValue', 'v4vRecipient', 'persons']) assert.match(list, new RegExp(`\\b${field}: true`), field);
});
