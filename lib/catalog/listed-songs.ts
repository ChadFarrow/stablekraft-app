import type { Prisma } from '@prisma/client';
import { BLACKLISTED_FEED_URLS, getBlacklistedFeedIds } from '../feed-exclusions';
import { PLAYABLE_TRACK_WHERE } from './album-shape';

/**
 * The songs that a list of songs may show (/library, its filters, track search): none of an album that
 * every list of albums leaves out, by the same conditions, and nothing of its own. Pass
 * `hiddenCopyIds()` (lib/fuzzy-search.ts), the hidden copies of an album that is on two hosts.
 *
 * "Not in a list" is not "gone": do not ask this for one named feed (`?feedId=`: the heart page and
 * a download), an album link, a playlist or a boost.
 */
export function listedSongWhere(hiddenCopies: readonly string[]) {
  return {
    ...PLAYABLE_TRACK_WHERE,
    Feed: { status: 'active', markedDead: false, blocked: false, originalUrl: { notIn: BLACKLISTED_FEED_URLS } },
    feedId: { notIn: [...getBlacklistedFeedIds(), ...hiddenCopies] },
  } satisfies Prisma.TrackWhereInput;
}

/** The most songs in one answer of GET /api/tracks: what the heart page and a download ask for. */
export const MAX_SONGS_PER_PAGE = 500;

/** `?limit=`: 50 when it is no number. Never below 0, because Prisma reads a negative `take` from the end. */
export function songsPerPage(limit: string | null): number {
  const asked = parseInt(limit ?? '', 10);
  return Number.isNaN(asked) ? 50 : Math.max(0, Math.min(asked, MAX_SONGS_PER_PAGE));
}
