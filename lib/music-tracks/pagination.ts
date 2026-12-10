/**
 * `page` and `pageSize` of GET /api/music-tracks/database, made safe to hand to Prisma.
 *
 * The route is open (the admin gate covers its POST only), and it read both numbers
 * with a bare `parseInt`: `pageSize=1000000` asked for a million rows, each with its
 * Feed, in one response, and `page=0`, `page=-5` or `page=abc` gave Prisma a negative
 * or NaN `skip`, which throws (a 500). The app's own pages send `pageSize=20`
 * (V4VMusicTrackList) or nothing (MusicTrackList), so the cap is far above any real
 * use. A value out of range is clamped, not refused; the response's `pagination`
 * block carries the numbers that were used.
 */

export const DEFAULT_PAGE_SIZE = 20;
export const MAX_PAGE_SIZE = 100;
/** Keeps `skip` inside Prisma's 32-bit Int (1e6 × 100 = 1e8). */
export const MAX_PAGE = 1_000_000;

function intParam(raw: string | null): number | null {
  if (raw === null) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

/** `limit` of `GET /api/music-tracks?feedUrl=local://database`: Prisma's `take`. Default 100, as before. */
export const MAX_DB_LIMIT = 100;
/** Keeps `skip` inside Prisma's 32-bit Int. */
export const MAX_OFFSET = 100_000_000;

/**
 * `limit` and `offset` of the open `GET /api/music-tracks?feedUrl=local://database`, which
 * hands them to Prisma as `take` and `skip`. The same hole as `pageSize` above: a bare
 * `parseInt` with no bound, and NaN or a negative number reached Prisma. No page of the app
 * calls this branch with a limit.
 */
export function parseLimitOffset(params: URLSearchParams): { limit: number; offset: number } {
  const rawLimit = intParam(params.get('limit'));
  const rawOffset = intParam(params.get('offset'));
  const limit = rawLimit === null || rawLimit < 1 ? MAX_DB_LIMIT : Math.min(rawLimit, MAX_DB_LIMIT);
  const offset = rawOffset === null || rawOffset < 0 ? 0 : Math.min(rawOffset, MAX_OFFSET);
  return { limit, offset };
}

export function parsePagination(params: URLSearchParams): { page: number; pageSize: number; skip: number } {
  const rawPage = intParam(params.get('page'));
  const rawSize = intParam(params.get('pageSize'));
  const page = rawPage === null || rawPage < 1 ? 1 : Math.min(rawPage, MAX_PAGE);
  const pageSize = rawSize === null || rawSize < 1 ? DEFAULT_PAGE_SIZE : Math.min(rawSize, MAX_PAGE_SIZE);
  return { page, pageSize, skip: (page - 1) * pageSize };
}
