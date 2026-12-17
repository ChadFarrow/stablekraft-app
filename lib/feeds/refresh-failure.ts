import type { PrismaClient } from '@prisma/client';
import { categorizeReparseError, isWavlakeRefusal } from './reparse-plan';
import { isGatedUrl } from '../wavlake-gate';

/**
 * What a failed refresh writes on a feed row.
 *
 * `status: 'error'` hides a feed from every listing — albums-fast, search and the
 * publisher pages all filter on `status: 'active'` — so it is kept for a feed that has
 * nothing to show. A feed that already has tracks keeps its status: its cached tracks
 * still play, and one refused fetch says nothing about the feed. This is the same rule
 * the nightly recovery step (`/api/admin/fix-feed-status`) applies after the fact, moved
 * to the moment of the failure, where it cannot lose a race with the reparse.
 *
 * Measured 2026-10-18: Wavlake refused the nightly reparse's burst for ~2,000 feeds a
 * night, each was marked error, and on nights the recovery step ran before the reparse
 * finished, about half the catalog stayed hidden until the next night.
 *
 * Hiding a feed that is really gone is `Feed.markedDead`'s job (the dead-feed sweep and
 * the admin "Hide Feed" card), not this status.
 */
export function refreshFailureData(errorMessage: string, hasTracks: boolean) {
  return {
    lastError: errorMessage,
    lastFetched: new Date(),
    ...(hasTracks ? {} : { status: 'error' as const }),
  };
}

/**
 * Errors that say nothing about the feed: the host was busy or slow. They never hide a row, with
 * or without tracks. A revived Wavlake publisher has no tracks, and one timeout or 502 must not
 * hide it again (2026-12-17).
 */
const TRANSIENT_ERROR_TYPES = new Set([
  'RATE_LIMITED_429',
  'UNAVAILABLE_503',
  'TIMEOUT',
  'CONNECTION_RESET',
  'CONNECTION_REFUSED',
  'SERVER_ERROR_5XX',
]);

/** A timeout, a dropped or refused connection, or any HTTP 5xx (`categorizeReparseError` files a 502 as OTHER). */
export function isTransientRefreshError(errorMessage: string): boolean {
  return /\bhttp 5\d\d\b/i.test(errorMessage) || TRANSIENT_ERROR_TYPES.has(categorizeReparseError(errorMessage));
}

/**
 * A refusal that stops a job and writes nothing: a 429 or 503 for a request to a Wavlake URL (or
 * the gate's own 429 for one, which only a Wavlake URL can get). From any other host a 429 or 503
 * is a transient error like a timeout: it is recorded, so the row moves to the back of every
 * oldest-first queue, and it never hides the row. The status text comes from the remote host, so
 * the host decides the message; the URL is what makes it Wavlake's (2026-12-17 review: one row on
 * a host that always answers 503 would otherwise stop nightly Step 5 at that row every night).
 */
export function isWavlakeRefusalFor(url: string | null | undefined, errorMessage: string): boolean {
  if (!url || !isWavlakeRefusal(errorMessage)) return false;
  try {
    return isGatedUrl(new URL(url));
  } catch {
    return false;
  }
}

/** What `recordRefreshFailure` did: nothing, recorded the error and kept the row visible, or hid it. */
export type RefreshFailureWrite = 'none' | 'kept' | 'hidden';

/**
 * Record a failed refresh of `feedId` by the rule above, with two more rules:
 *
 * - **A Wavlake refusal (429, or 503, for a Wavlake `url`: `isWavlakeRefusalFor`) writes NOTHING.** Wavlake refused us; the feed is as it was, and
 *   `lastFetched` must not move, or a job that reads the oldest first would skip the feed. Every
 *   Wavlake request goes through one gate (lib/wavlake-gate.ts) that answers 429 itself in a
 *   cool-off, so this is also what keeps a job that runs on after a refusal from writing a row.
 *   `recordRefusal` is the one exception: the weekly re-read records the feed of its third refused
 *   call in a row, so a feed Wavlake always refuses cannot block every later week. It never hides.
 * - **A transient error (timeout, connection reset or refused, 5xx) never hides a row.**
 *
 * `keepStatus`: record the error and never hide the row. The weekly Wavlake re-read passes it
 * (lib/feeds/wavlake-reread.ts). It reads every active Wavlake publisher row each week, a
 * publisher never has tracks, and one failed fetch would hide it for good: no job reads an
 * `error` row again, and the nightly recovery step only revives a feed with tracks. 547 Wavlake
 * publisher rows were hidden that way in 2026, most by a 429 body read as XML.
 */
export async function recordRefreshFailure(
  db: Pick<PrismaClient, 'feed' | 'track'>,
  feedId: string,
  errorMessage: string,
  opts: {
    keepStatus?: boolean;
    recordRefusal?: boolean;
    /** The URL that was read. Without it no failure counts as a Wavlake refusal. */
    url?: string | null;
  } = {}
): Promise<RefreshFailureWrite> {
  const refusal = isWavlakeRefusalFor(opts.url, errorMessage);
  if (refusal && !opts.recordRefusal) return 'none';
  const neverHide = opts.keepStatus || refusal || isTransientRefreshError(errorMessage);
  const hasTracks = neverHide ? true : (await db.track.count({ where: { feedId } })) > 0;
  await db.feed.update({
    where: { id: feedId },
    data: refreshFailureData(errorMessage, hasTracks),
  });
  return hasTracks ? 'kept' : 'hidden';
}
