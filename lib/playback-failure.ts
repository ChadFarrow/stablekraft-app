/**
 * Why did every playback attempt of a track fail, and what does the player do next?
 *
 * `contexts/AudioContext.tsx` tries each track on up to three paths (Android ping-pong,
 * seamless src swap, full load), each over its proxied and direct URL. When all of them
 * fail, the browser's error names tell a dead file from an autoplay block:
 *
 * - `NotSupportedError` — the host answered with no audio (a 403, 404 or 410). Chrome says
 *   "Failed to load because no supported source was found." Measured on stablekraft.app on
 *   2026-12-07 for a Wavlake 403 and an RSS Blue 410.
 * - `NotAllowedError` — the browser refused to start audio without a gesture (a phone in the
 *   background, an old tab). The file may well play on the next tap.
 * - `AbortError` — a new `load()` interrupted an attempt. It says nothing about the file.
 *
 * Before this, a dead track in a playlist advanced only when a media `error` event happened to
 * start the 300 ms auto-skip in `handleError`. On the full-load path those events are swallowed
 * (`isRetryingRef`), so a dead track in a background tab — the code path of a locked phone —
 * and a tap on a dead track stopped the player.
 */

export type PlaybackFailureKind = 'unplayable' | 'blocked' | 'unknown';

/** Classify a failed track from the error names of all its attempts. */
export function classifyPlaybackFailure(errorNames: readonly string[]): PlaybackFailureKind {
  if (errorNames.includes('NotAllowedError')) return 'blocked';
  const telling = errorNames.filter((name) => name !== 'AbortError');
  if (telling.length > 0 && telling.every((name) => name === 'NotSupportedError')) return 'unplayable';
  return 'unknown';
}

/**
 * After an unplayable track: skip to the next one, or stop because every track of the list has
 * now failed in a row (`consecutiveFailures` counts this one). The stop keeps repeat-all and the
 * end-of-album wrap from retrying a dead list forever. With repeat-one on, "the next track" is the
 * same dead file again, so it stops at once.
 */
export function afterUnplayableTrack(consecutiveFailures: number, trackCount: number, repeatOne = false): 'skip' | 'stop' {
  if (repeatOne || trackCount <= 1) return 'stop';
  return consecutiveFailures >= trackCount ? 'stop' : 'skip';
}
