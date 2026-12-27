import test from 'node:test';
import assert from 'node:assert/strict';
import { oneSongAlbum, songArtist, type SongRow } from './one-song-album';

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
