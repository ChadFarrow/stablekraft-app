import { prisma } from '../prisma';
import { supersededCopiesCache } from '../caches/albums-fast-cache';
import { PLAYABLE_TRACK_WHERE } from './album-shape';
import { supersededCopies, type SupersededCopies } from './self-hosted-first';

/**
 * The rows the rule (./self-hosted-first.ts) can have an answer for: the visible albums of each
 * artist who has one on Wavlake and one on another host. The artist key in SQL is `artistKey` (./copy-keys.ts).
 * Two small reads: 13 of ~1,500 artists had such albums on 2026-12-21.
 */
async function loadSupersededCopies(): Promise<SupersededCopies> {
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>`
    WITH albums AS (
      SELECT id,
        lower(trim(coalesce(nullif(artist, ''), title))) AS artist_key,
        "originalUrl" ~* '^https?://([a-z0-9-]+[.])*wavlake[.]com(:[0-9]+)?(/|$)' AS on_wavlake
      FROM "Feed"
      WHERE status = 'active' AND "markedDead" = false AND "blocked" = false
        AND type IN ('album', 'music')
    )
    SELECT id FROM albums
    WHERE artist_key IN (
      SELECT artist_key FROM albums GROUP BY artist_key
      HAVING bool_or(on_wavlake) AND bool_or(NOT on_wavlake)
    )`;
  if (candidates.length === 0) return new Map();
  const rows = await prisma.feed.findMany({
    where: { id: { in: candidates.map((c) => c.id) }, status: 'active', markedDead: false, blocked: false },
    select: {
      id: true,
      title: true,
      artist: true,
      originalUrl: true,
      createdAt: true,
      v4vRecipient: true,
      v4vValue: true,
      Track: {
        where: PLAYABLE_TRACK_WHERE,
        select: { title: true, audioUrl: true, v4vRecipient: true, v4vValue: true, valueTimeSplits: true },
      },
    },
  });
  const { hidden, unconfirmed } = supersededCopies(rows.map(({ Track, ...feed }) => ({ ...feed, songs: Track })));
  if (unconfirmed.length > 0) {
    console.warn(
      `[superseded-copies] both copies are shown, because nobody confirmed the other host ` +
        `(lib/catalog/self-hosted-artists.ts), ${unconfirmed.length} in all: ${JSON.stringify(unconfirmed.slice(0, 20))}`
    );
  }
  return hidden;
}

/**
 * The album copies that no list shows, cached with the catalog (same fingerprint, same
 * invalidation). A failed read hides nothing: a list with a double album is better than no list.
 */
export async function getSupersededCopies(): Promise<SupersededCopies> {
  try {
    return await supersededCopiesCache.get(loadSupersededCopies);
  } catch (error) {
    console.warn('[superseded-copies] read failed; the lists show both copies:', error);
    return new Map();
  }
}
