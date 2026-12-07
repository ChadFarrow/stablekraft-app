/**
 * What `POST /api/feeds/refresh-by-url` reads, and which of its options only an admin may send.
 * Pure, so `refresh-target.test.ts` checks it without a server. Tests: that file.
 */

/**
 * The URL a refresh fetches. The caller's URL only FINDS the row (the lookup ladder in
 * `lib/feed-lookup.ts`, any rung); the content always comes from the row's own stored
 * `originalUrl`, as the nightly reparse does. A row moves to a new URL only through the
 * dead-feed sweep's proven relocation. With no row (an admin's test-feed mint, which needs
 * `feedId`), the caller's URL is all there is.
 */
export function refreshFetchUrl(feed: { originalUrl: string } | null, callerUrl: string): string {
  return feed ? feed.originalUrl : callerUrl;
}

/**
 * `feedId` mints or re-keys a row and `type` reclassifies it, so they are admin options. The
 * podping consumer sends `{ originalUrl }` only; the admin panel's test-feed buttons send them
 * through `adminFetch`. A null counts as not sent.
 */
export function sendsAdminOnlyOptions(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const b = body as Record<string, unknown>;
  return b.feedId != null || b.type != null;
}
