import type { PrismaClient } from '@prisma/client';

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
 * Record a failed refresh of `feedId` by the rule above.
 *
 * `keepStatus`: record the error and never hide the row. The weekly Wavlake re-read passes it
 * (lib/feeds/wavlake-reread.ts). It reads every active Wavlake publisher row each week, a
 * publisher never has tracks, and one failed fetch would hide it for good: no job reads an
 * `error` row again, and the nightly recovery step only revives a feed with tracks. 547 Wavlake
 * publisher rows were hidden that way in 2026.
 */
export async function recordRefreshFailure(
  db: Pick<PrismaClient, 'feed' | 'track'>,
  feedId: string,
  errorMessage: string,
  opts: { keepStatus?: boolean } = {}
): Promise<void> {
  const hasTracks = opts.keepStatus ? true : (await db.track.count({ where: { feedId } })) > 0;
  await db.feed.update({
    where: { id: feedId },
    data: refreshFailureData(errorMessage, hasTracks),
  });
}
