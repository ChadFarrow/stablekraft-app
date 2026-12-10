// Run: npx tsx --test lib/music-tracks/track-updates.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pickTrackUpdates, TRACK_UPDATE_FIELDS } from './track-updates';

test('the five display fields pass, each with its type', () => {
  const r = pickTrackUpdates({
    title: 'Song',
    artist: 'Artist',
    duration: 181.6,
    audioUrl: 'https://cdn.example/song.mp3',
    image: 'https://cdn.example/art.jpg',
  });
  assert.deepEqual(r, {
    ok: true,
    data: {
      title: 'Song',
      artist: 'Artist',
      duration: 182, // the column is an Int
      audioUrl: 'https://cdn.example/song.mp3',
      image: 'https://cdn.example/art.jpg',
    },
  });
  assert.deepEqual(pickTrackUpdates({ artist: null, image: null, duration: null }), {
    ok: true,
    data: { artist: null, image: null, duration: null },
  });
});

test('every other column is refused, and the whole request with it', () => {
  for (const key of [
    'v4vValue',
    'valueTimeSplits',
    'v4vRecipient',
    'feedId',
    'id',
    'guid',
    'status',
    'Feed',
    'SystemPlaylistTrack',
    'valueForValue',
    '__proto__',
    'constructor',
  ]) {
    const raw = JSON.parse(`{"title":"Song","${key}":{"x":1}}`);
    const r = pickTrackUpdates(raw);
    assert.equal(r.ok, false, `${key} was accepted`);
    if (!r.ok) assert.match(r.error, /refused/, key);
  }
});

test('a wrong type is refused', () => {
  for (const raw of [
    { title: '' },
    { title: '   ' },
    { title: 5 },
    { title: null },
    { artist: 5 },
    { duration: -1 },
    { duration: '180' },
    { duration: Number.NaN },
    { audioUrl: null },
    { audioUrl: 'javascript:alert(1)' },
    { audioUrl: 'not a url' },
    { image: 'data:image/png;base64,AAAA' },
    { image: 'file:///etc/passwd' },
  ]) {
    assert.equal(pickTrackUpdates(raw).ok, false, JSON.stringify(raw));
  }
});

test('not an object, or no field, is refused', () => {
  for (const raw of [null, undefined, 'title', 5, [], [{ title: 'x' }], {}]) {
    assert.equal(pickTrackUpdates(raw).ok, false, JSON.stringify(raw));
  }
});

test('the route writes the picked fields, never the request object', () => {
  const src = readFileSync(join(process.cwd(), 'app/api/music-tracks/database/route.ts'), 'utf8');
  const action = src.slice(src.indexOf("case 'updateTrack':"), src.indexOf('default:', src.indexOf("case 'updateTrack':")));
  assert.match(action, /pickTrackUpdates\(updates\)/, 'updateTrack must filter updates through pickTrackUpdates');
  assert.match(action, /data: \{ \.\.\.picked\.data/, 'updateTrack must write picked.data');
  assert.doesNotMatch(action, /data:\s*updates\b/, 'updateTrack hands the request object to Prisma');
  assert.deepEqual([...TRACK_UPDATE_FIELDS].sort(), ['artist', 'audioUrl', 'duration', 'image', 'title']);
});
