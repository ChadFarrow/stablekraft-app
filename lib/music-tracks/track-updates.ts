/**
 * The fields that POST /api/music-tracks/database `updateTrack` may change.
 *
 * The action handed the request's `updates` object to `prisma.track.update` as it
 * came, so an admin call could rewrite any column: `v4vValue` and `valueTimeSplits`
 * (who a boost pays), `feedId` (which album the track is on), `guid`, `status`, or the
 * row's `id`. No page of the app calls the action today. The last callers, two
 * resolver scripts removed in September 2025, sent the track's display metadata only:
 * `title`, `artist`, `duration`, `audioUrl` and `image`. Those five are allowed, each
 * checked for its column's type. Any other key refuses the whole request, so a
 * caller learns that a field was not written instead of reading a silent success.
 */

export const TRACK_UPDATE_FIELDS = ['title', 'artist', 'duration', 'audioUrl', 'image'] as const;

export interface TrackUpdate {
  title?: string;
  artist?: string | null;
  duration?: number | null;
  audioUrl?: string;
  image?: string | null;
}

export type TrackUpdateResult = { ok: true; data: TrackUpdate } | { ok: false; error: string };

const ALLOWED = new Set<string>(TRACK_UPDATE_FIELDS);
const MAX_TEXT = 1000;
const MAX_URL = 2048;

function isHttpUrl(v: string): boolean {
  try {
    const u = new URL(v);
    return u.protocol === 'https:' || u.protocol === 'http:';
  } catch {
    return false;
  }
}

export function pickTrackUpdates(raw: unknown): TrackUpdateResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'updates must be an object' };
  }
  const input = raw as Record<string, unknown>;
  const refused = Object.keys(input).filter((k) => !ALLOWED.has(k));
  if (refused.length > 0) {
    return {
      ok: false,
      error: `updates may set only ${TRACK_UPDATE_FIELDS.join(', ')}; refused: ${refused.join(', ')}`,
    };
  }

  const data: TrackUpdate = {};
  if ('title' in input) {
    const v = input.title;
    if (typeof v !== 'string' || v.trim() === '' || v.length > MAX_TEXT) {
      return { ok: false, error: 'title must be a non-empty string' };
    }
    data.title = v;
  }
  if ('artist' in input) {
    const v = input.artist;
    if (v !== null && (typeof v !== 'string' || v.length > MAX_TEXT)) {
      return { ok: false, error: 'artist must be a string or null' };
    }
    data.artist = v;
  }
  if ('duration' in input) {
    const v = input.duration;
    if (v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 2_147_483_647)) {
      return { ok: false, error: 'duration must be a number of seconds or null' };
    }
    // The column is an Int.
    data.duration = v === null ? null : Math.round(v);
  }
  if ('audioUrl' in input) {
    const v = input.audioUrl;
    if (typeof v !== 'string' || v.length > MAX_URL || !isHttpUrl(v)) {
      return { ok: false, error: 'audioUrl must be an http(s) URL' };
    }
    data.audioUrl = v;
  }
  if ('image' in input) {
    const v = input.image;
    if (v !== null && (typeof v !== 'string' || v.length > MAX_URL || !isHttpUrl(v))) {
      return { ok: false, error: 'image must be an http(s) URL or null' };
    }
    data.image = v;
  }

  if (Object.keys(data).length === 0) {
    return { ok: false, error: `updates must set at least one of ${TRACK_UPDATE_FIELDS.join(', ')}` };
  }
  return { ok: true, data };
}
