import { fetchFeed, type FeedFetchOptions } from '../feed-fetch';
import { MAX_JSON_BYTES } from '../safe-fetch';
import type { ChapterData } from './types';

/**
 * The one fetch for a `<podcast:chapters url>` the music track parser meets.
 *
 * The URL comes from a feed, and the feed comes from the caller of the open
 * GET /api/music-tracks and GET /api/generate-playlist-rss routes. So it goes through
 * `fetchFeed`, the same guard as the feed itself: http(s) only, no private, loopback,
 * link-local or metadata address (by the resolved IP, on every redirect hop), one
 * deadline over the whole fetch and a byte cap on the body. The limits are the ones
 * `fetchChapters` in lib/rss-parser-db.ts uses for the same file.
 *
 * Null for every failure (refused, unreachable, not 2xx, not JSON, no `chapters`
 * array), so a caller reads one value and the parser carries on without chapters.
 * Server only: `fetchFeed` imports `node:dns`.
 */

/** Chapters JSON cap: the same 1 MiB as /api/chapters and lib/rss-parser-db.ts. */
export const MAX_CHAPTERS_BYTES = MAX_JSON_BYTES;

/** Total budget for one chapters file: DNS, every hop and the body. */
export const CHAPTERS_FETCH_TIMEOUT_MS = 10_000;

/** Test seams, and a shorter deadline for a test. */
export type ChaptersFetchOptions = Pick<FeedFetchOptions, 'fetchImpl' | 'lookup' | 'env' | 'timeoutMs'>;

export async function fetchChaptersJson(
  url: string,
  opts: ChaptersFetchOptions = {}
): Promise<ChapterData | null> {
  try {
    const response = await fetchFeed(url, {
      timeoutMs: CHAPTERS_FETCH_TIMEOUT_MS,
      ...opts,
      maxBytes: MAX_CHAPTERS_BYTES,
    });
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      console.warn(`⚠️ Chapters fetch: ${JSON.stringify(url)} answered ${response.status}`);
      return null;
    }
    const data: unknown = await response.json();
    if (!data || typeof data !== 'object' || !Array.isArray((data as ChapterData).chapters)) {
      console.warn(`⚠️ Chapters fetch: ${JSON.stringify(url)} has no chapters array`);
      return null;
    }
    return data as ChapterData;
  } catch (error) {
    // fetchFeed already warned with the reason for a refusal; this covers a body
    // past the cap and a body that is not JSON.
    // JSON.stringify: the URL comes from a feed, so a line break in it cannot start a false log line.
    console.warn(`⚠️ Chapters fetch: ${JSON.stringify(url)} failed: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}
