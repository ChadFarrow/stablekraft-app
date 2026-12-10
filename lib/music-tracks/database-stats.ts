/**
 * The `statistics` block of `/api/music-tracks/database`.
 *
 * WHY THIS IS ITS OWN MODULE: the /music-tracks page (`V4VMusicTrackList`)
 * renders this block field by field, and the route had stopped sending most of
 * those fields. `segmentsBySource` was the one that hurt: the page calls
 * `Object.entries` on it, so `undefined` threw and the error boundary caught
 * every load. Pure and dependency-free, so `database-stats.test.ts` can hold it
 * to the page's `DatabaseStats` type without a database.
 */

/** "Recent (7d)" on the page. */
export const RECENT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export function recentSince(nowMs: number): Date {
  return new Date(nowMs - RECENT_WINDOW_MS);
}

export interface MusicTracksDatabaseCounts {
  totalTracks: number;
  totalFeeds: number;
  /** Tracks the "V4V Only" filter shows. */
  tracksWithV4V: number;
  /** Tracks created since `recentSince(now)`. */
  recentTracks: number;
}

export function buildDatabaseStats(c: MusicTracksDatabaseCounts) {
  return {
    totalTracks: c.totalTracks,
    totalFeeds: c.totalFeeds,
    // There is no episode table; a track row is the closest count (unchanged).
    totalEpisodes: c.totalTracks,

    // The page calls a track row a "segment".
    totalSegments: c.totalTracks,
    segmentsWithV4V: c.tracksWithV4V,
    recentSegments: c.recentTracks,

    // Neither is recorded since the move to Prisma: `Track` has no source
    // column, and extraction runs are not stored (see the POST handler). An
    // empty breakdown and a zero say exactly that.
    segmentsBySource: {} as Record<string, number>,
    totalExtractions: 0,
  };
}

/**
 * One count of the catalog serves every GET for this long. The route has no
 * rate limit, and the counts scan whole tables; the numbers on the page do not
 * need to be newer than a minute.
 */
export const STATS_TTL_MS = 60_000;

/**
 * A value loaded at most once per `ttlMs`. Callers that arrive while a load
 * runs share it. A failed load is not kept, so the next call tries again.
 * `fresh: true` loads again and stores the result.
 */
export function createTtlMemo<T>(load: () => Promise<T>, ttlMs: number, now: () => number = Date.now) {
  let entry: { at: number; value: Promise<T> } | null = null;
  return (opts: { fresh?: boolean } = {}): Promise<T> => {
    const t = now();
    if (!opts.fresh && entry && t - entry.at < ttlMs) return entry.value;
    const mine = { at: t, value: load() };
    entry = mine;
    mine.value.catch(() => {
      if (entry === mine) entry = null;
    });
    return mine.value;
  };
}
