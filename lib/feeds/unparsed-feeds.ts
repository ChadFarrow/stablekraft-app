/**
 * Which feeds nightly Step 4 (`POST /api/playlist/parse-feeds`) and the admin "Parse Missing
 * Tracks" (`/api/playlist/parse-feeds-stream`) read: active feeds that have no tracks yet.
 *
 * A publisher feed lists albums and never has tracks, so "no tracks" is true for every publisher,
 * always. Step 4 did not leave them out until 2026-12-19: it read each active publisher again in
 * each of its 10 passes a night. That was 23 s a pass with 80 active publishers, 183 s with 180,
 * and with 280 Railway cut the pass at 300 s (HTTP 502) while it went on in the server, next to
 * Step 5, and took the Wavlake gate from it (52 publishers read instead of 176). Step 5 reads the
 * publishers (`lib/feeds/publisher-parse-run.ts`).
 */
export const UNPARSED_FEEDS_WHERE = {
  status: 'active',
  type: { not: 'publisher' },
  Track: { none: {} },
} as const;

/**
 * Step 4 starts no new feed after this. The rest of the 300 s that Railway gives a request is for
 * the feed in hand and for the publisher discovery of the parsed albums (one more read each). The
 * workflow calls again, so the feeds left over go into the next pass.
 */
export const UNPARSED_FEEDS_BUDGET_MS = 120_000;
