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

test('with repeat-one on, a dead track stops at once: the repeat would only retry the same file', () => {
  // Before: a 300-track playlist with repeat-one retried the same dead URL 300 times.
  assert.equal(afterUnplayableTrack(1, 300, true), 'stop');
  assert.equal(afterUnplayableTrack(1, 300, false), 'skip');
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
  // Both failure exits of playAlbum (background transition and full playback) go through the check
  // that tells a dead file from a lost signal (docs/signal-wait.md), and a dead file is skipped.
  const exits = playAlbum.match(/await afterFailedAttempts\(/g) || [];
  assert.ok(exits.length >= 2, `expected the check in both failure exits of playAlbum, found ${exits.length}`);
  const check = src.slice(src.indexOf('const afterFailedAttempts = async'), src.indexOf('const attemptAudioPlayback'));
  assert.match(check, /classifyPlaybackFailure\(/);
  const dead = src.slice(src.indexOf('const signalDead = '), src.indexOf('const holdPlace = '));
  assert.match(dead, /skipUnplayableTrack\(/, 'a dead file is no longer skipped');
  // "Tap the play button once more" must not show for a dead file.
  const tapAgain = playAlbum.indexOf('Tap the play button once more');
  assert.ok(tapAgain > 0, 'the autoplay toast is gone');
  const before = playAlbum.slice(Math.max(0, tapAgain - 600), tapAgain);
  assert.match(before, /outcome !== 'blocked'\) return/, 'the autoplay toast is not gated on the failure kind');
  // Every attempt function records its error name for the classification.
  for (const fn of ['const attemptAudioPlayback', 'const attemptSeamlessPlayback', 'const attemptPingPongPlayback']) {
    const start = src.indexOf(fn);
    assert.ok(start > 0, `${fn} not found`);
    const end = src.indexOf('\n  const ', start + 1);
    const body = src.slice(start, end > start ? end : undefined);
    assert.match(body, /recordPlaybackError\(/, `${fn} does not record its error names`);
  }
});

// Review of #333, round 1: the skip flag stayed set when playNextTrack did not reach playAlbum
// (a dead LAST track with repeat off, the offline gate), so the next tap kept a stale count and
// showed no toast; and the older error-event skip in handleError reset the count, so an all-dead
// list could still loop in the foreground.
test('every failed-track skip counts toward the same stop, and the skip flag never outlives its skip', () => {
  const src = readFileSync(new URL('../contexts/AudioContext.tsx', import.meta.url), 'utf8');
  assert.match(
    src,
    /\.finally\(\(\) => \{\s*skippingUnplayableRef\.current = false;/,
    'the skip flag must be cleared when the skip\'s playNextTrack ends'
  );
  const handleError = src.slice(src.indexOf('const handleError = (event: Event)'), src.indexOf('// iOS-specific: Handle stalled event'));
  assert.ok(handleError.length > 500, 'handleError not found');
  // The error event has no skip of its own any more: it goes through the same check, and signalDead
  // (above) skips and counts.
  assert.match(handleError, /signalActionsRef\.current\?\.lost\(/, 'the error event does not reach the check');
  assert.doesNotMatch(handleError, /playNextTrackRef/, 'a second skip would not count toward the stop');
  const skip = src.slice(src.indexOf('const skipUnplayableTrack'), src.indexOf('const attemptAudioPlayback'));
  assert.match(skip, /playbackSessionRef\.current !== sessionId\) return/, 'a stale playAlbum must not count or cancel the new session\'s skip');
  // The stop ends the play session, like cueTrackPaused: else the other skip (a pending
  // handleError timer, or playAlbum's own failure exit) counts the same track again and the
  // stop toasts twice (seen in the browser with repeat-one, 2026-12-07).
  const counter = src.slice(src.indexOf('const countFailedTrack'), src.indexOf('const skipToNextAfterFailure'));
  assert.ok(counter.length > 200, 'countFailedTrack not found');
  assert.match(counter, /\+\+playbackSessionRef\.current;/, 'the stop must end the play session');
  assert.match(counter, /cancelPendingAutoSkip\(\)/, 'the stop must cancel a pending skip');
  // A stop is "stopped on purpose", as at the end of an album: else the foreground-return net
  // (paused && src && !userInitiatedPause) resumes the dead file on the next app switch.
  assert.match(counter, /userInitiatedPauseRef\.current = true;/, 'the stop must not be resumed by the foreground-return net');
  assert.match(counter, /getActiveAudioEl\(\)\?\.pause\(\)/, 'the stop must pause the active element');
  assert.match(counter, /getIdleAudioEl\(\)\?\.pause\(\)/, 'the stop must pause the idle element');
  const playNext = src.slice(src.indexOf('const playNextTrack = useCallback'), src.indexOf('const playPreviousTrack = useCallback'));
  assert.ok(playNext.length > 1000, 'playNextTrack not found');
  assert.match(playNext, /consecutiveUnplayableRef\.current = 0/, 'the end of the album must clear the failure count');
});
