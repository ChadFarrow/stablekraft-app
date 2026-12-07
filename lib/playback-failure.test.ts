import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { afterUnplayableTrack, classifyPlaybackFailure } from './playback-failure';

// What the browsers say when a track's file is gone (403/404/410 at the host):
// Chrome "NotSupportedError: Failed to load because no supported source was found.",
// measured on stablekraft.app on 2026-12-07 for a Wavlake 403 and an RSS Blue 410.
test('a track whose every attempt says NotSupportedError is unplayable', () => {
  assert.equal(classifyPlaybackFailure(['NotSupportedError']), 'unplayable');
  assert.equal(classifyPlaybackFailure(['NotSupportedError', 'NotSupportedError', 'NotSupportedError']), 'unplayable');
});

test('an autoplay block wins: the file may play on the next tap', () => {
  // The phone toast "Tap the play button once more" is right only for this case.
  assert.equal(classifyPlaybackFailure(['NotAllowedError']), 'blocked');
  assert.equal(classifyPlaybackFailure(['NotSupportedError', 'NotAllowedError']), 'blocked');
});

test('an AbortError neither proves nor disproves a dead file', () => {
  // A new load() interrupting an attempt rejects its play() with AbortError.
  assert.equal(classifyPlaybackFailure(['AbortError', 'NotSupportedError']), 'unplayable');
  assert.equal(classifyPlaybackFailure(['AbortError']), 'unknown');
});

test('no errors, or an error we cannot read, is unknown (the old behaviour stays)', () => {
  assert.equal(classifyPlaybackFailure([]), 'unknown');
  assert.equal(classifyPlaybackFailure(['Unknown']), 'unknown');
  assert.equal(classifyPlaybackFailure(['NotSupportedError', 'TypeError']), 'unknown');
});

test('after a dead track the player skips, until every track of the list has failed in a row', () => {
  assert.equal(afterUnplayableTrack(1, 10), 'skip');
  assert.equal(afterUnplayableTrack(9, 10), 'skip');
  // Ten failures in a row on a ten-track list: nothing in it plays. Stop instead of looping
  // (repeat-all, repeat-one and the end-of-album wrap would otherwise retry it forever).
  assert.equal(afterUnplayableTrack(10, 10), 'stop');
  assert.equal(afterUnplayableTrack(11, 10), 'stop');
});

test('a one-track list has nothing to skip to', () => {
  assert.equal(afterUnplayableTrack(1, 1), 'stop');
  assert.equal(afterUnplayableTrack(1, 0), 'stop');
});

// The wiring in AudioContext. It is not unit-testable without a browser, so pin its shape:
// before this, a dead track advanced only when a media `error` event happened to start the
// 300 ms auto-skip, and a dead track in a background tab (the locked-screen code path), or a
// tap on a dead track, stopped the player.
test('AudioContext skips an unplayable track on purpose, and keeps the phone toast for a block', () => {
  const src = readFileSync(new URL('../contexts/AudioContext.tsx', import.meta.url), 'utf8');
  const playAlbum = src.slice(src.indexOf('const playAlbum = async'), src.indexOf('// Play shuffled track function'));
  assert.ok(playAlbum.length > 1000, 'playAlbum not found');
  // Both failure exits of playAlbum (background transition and full playback) go through the skip.
  const skips = playAlbum.match(/skipUnplayableTrack\(/g) || [];
  assert.ok(skips.length >= 2, `expected the skip in both failure exits of playAlbum, found ${skips.length}`);
  assert.match(playAlbum, /classifyPlaybackFailure\(/);
  // "Tap the play button once more" must not show for a dead file.
  const tapAgain = playAlbum.indexOf('Tap the play button once more');
  assert.ok(tapAgain > 0, 'the autoplay toast is gone');
  const before = playAlbum.slice(Math.max(0, tapAgain - 600), tapAgain);
  assert.match(before, /unplayable/, 'the autoplay toast is not gated on the failure kind');
  // Every attempt function records its error name for the classification.
  for (const fn of ['const attemptAudioPlayback', 'const attemptSeamlessPlayback', 'const attemptPingPongPlayback']) {
    const start = src.indexOf(fn);
    assert.ok(start > 0, `${fn} not found`);
    const body = src.slice(start, start + 9000);
    assert.match(body, /recordPlaybackError\(/, `${fn} does not record its error names`);
  }
});
