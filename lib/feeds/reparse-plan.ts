/**
 * What the nightly bulk reparse (`POST /api/admin/reparse-feeds`) fetches, and in
 * what order. Pure and import-free so the rules are tested without a database.
 *
 * Two faults made that run useless for weeks (checked back to 2026-10-07, and
 * #287 saw the same back to 2026-09-19):
 *
 * 1. **HTTP 502 on about half the nights.** The whole catalog went through ONE
 *    request, and Railway's edge cuts any request at 300 s — every 502 arrived
 *    exactly 5:00 after the call. The server carried on in the background, so the
 *    workflow saw nothing of the result. Now a call stops starting work once its
 *    time budget is spent and reports `remaining`; the workflow calls again.
 *
 * 2. **~2,000 failures a night, nearly all Wavlake.** 3,309 of the 4,362 catalog
 *    feeds are on wavlake.com, and the run fetched every due one straight from
 *    Wavlake, five at a time — a burst Wavlake refuses with 429. CLAUDE.md's rule is
 *    to ask Podcast Index, not Wavlake. Wavlake feeds now leave the parallel lane:
 *    one PI batch call says which changed, and only those are fetched, one at a
 *    time with a pause between them.
 *
 * Non-Wavlake feeds keep the old rule exactly: due when not fetched within the
 * `maxAgeHours` window.
 */

/** Days a FAILED Wavlake feed stays eligible for a catch-up fetch after PI saw it change. */
export const WAVLAKE_LOOKBACK_DAYS_DEFAULT = 60;
/** Pause between two Wavlake fetches. */
export const WAVLAKE_SPACING_MS_DEFAULT = 1500;
/** Time after which a call starts no new feed. Railway cuts a request at 300 s; one more
 *  batch (fetch timeout 30 s + writes) must still fit under it. */
export const BUDGET_SECONDS_DEFAULT = 240;

/** Hosted on wavlake.com (dot-boundary, never a substring — `wavlake.com.evil.net` is not). */
export function isWavlakeFeedUrl(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return host === 'wavlake.com' || host.endsWith('.wavlake.com');
  } catch {
    return false;
  }
}

export interface WavlakeCandidate {
  id: string;
  guid: string | null;
  lastFetched: Date | null;
  lastError: string | null;
}

/**
 * Is this Wavlake feed due tonight? `piLastUpdateSec` is Podcast Index's
 * `lastUpdateTime` for the feed's `podcast:guid` (unix seconds) — the last time PI
 * saw its content change — or undefined when PI has no record of it.
 *
 * - Fetched (or tried) within the `maxAgeHours` window → not due. One attempt per
 *   window, success or failure, so repeated calls in one night always finish.
 * - Never fetched → due.
 * - PI saw a change after our last attempt → due.
 * - Our last attempt FAILED and PI saw a change within the lookback → due. This is the
 *   catch-up: a refusal writes `lastFetched` too (lib/feeds/refresh-failure.ts), so a
 *   feed that changed during the weeks every nightly fetch was refused has an attempt
 *   newer than its change but no data from it.
 * - Otherwise, including no PI record → not due. The podping consumer
 *   (`/api/feeds/refresh-by-url`) still refreshes it whenever Wavlake pings.
 */
export function wavlakeDue(
  c: WavlakeCandidate,
  piLastUpdateSec: number | undefined,
  nowMs: number,
  cutoffMs: number,
  lookbackMs: number,
): boolean {
  const last = c.lastFetched ? c.lastFetched.getTime() : null;
  if (last !== null && last >= cutoffMs) return false;
  if (last === null) return true;
  if (piLastUpdateSec === undefined || !Number.isFinite(piLastUpdateSec)) return false;
  const changedMs = piLastUpdateSec * 1000;
  if (changedMs > last) return true;
  return Boolean(c.lastError) && changedMs >= nowMs - lookbackMs;
}

export interface WavlakePlan<T extends WavlakeCandidate> {
  /** Due feeds, most recent PI change first (never-fetched ones first of all). */
  due: T[];
  /** Candidates with no `podcast:guid` stored, so PI cannot be asked about them. */
  noGuid: number;
  /** Candidates whose guid PI did not return. */
  notInPI: number;
}

export function planWavlakeLane<T extends WavlakeCandidate>(
  candidates: T[],
  piLastUpdateByGuid: Map<string, number>,
  nowMs: number,
  cutoffMs: number,
  lookbackMs: number,
): WavlakePlan<T> {
  let noGuid = 0;
  let notInPI = 0;
  const due: Array<{ c: T; changed: number }> = [];
  for (const c of candidates) {
    const guid = c.guid?.trim().toLowerCase() || '';
    if (!guid) noGuid++;
    const pi = guid ? piLastUpdateByGuid.get(guid) : undefined;
    if (guid && pi === undefined) notInPI++;
    if (wavlakeDue(c, pi, nowMs, cutoffMs, lookbackMs)) {
      due.push({ c, changed: c.lastFetched === null ? Number.POSITIVE_INFINITY : pi ?? 0 });
    }
  }
  due.sort((a, b) => b.changed - a.changed);
  return { due: due.map((d) => d.c), noGuid, notInPI };
}

/*
 * The weekly re-read (`wavlake=all`, `.github/workflows/reread-wavlake-weekly.yml`).
 *
 * The lane above trusts Podcast Index to say which Wavlake feeds changed, and the podping
 * consumer trusts Wavlake to ping. Neither holds: Wavlake sent no podping in a week of the
 * Hive chain (10-17 Dec 2026), and PI did not see its rebuilds — "Ganglio" moved to Lightning
 * address splits on 2026-12-16 while PI still showed one keysend node and a 2024 lastUpdate.
 * So once a week every Wavlake feed is read again, with no PI check, through the same parse.
 */

/** One request at a time, at least this far apart: Wavlake answers 429 to four at a time. */
export const WAVLAKE_REREAD_MIN_SPACING_MS = 1500;

/** The pause between two re-read fetches: what the caller asked, never under the minimum. */
export function rereadSpacingMs(requested: unknown): number {
  const n = Number(requested);
  return Number.isFinite(n) && n > WAVLAKE_REREAD_MIN_SPACING_MS ? n : WAVLAKE_REREAD_MIN_SPACING_MS;
}

export interface RereadCandidate {
  id: string;
  originalUrl: string;
  lastFetched: Date | null;
}

/**
 * Which feeds the re-read fetches, in order: every candidate on a wavlake.com host, never
 * fetched first, then the longest unread first. `lastFetched` is the cursor — a feed read in
 * this run is no longer due (the caller's `maxAgeHours` window), so the calls of one run
 * resume where the last one stopped, and a run cut short leaves the oldest for the next.
 * Sorted here, not in SQL: Postgres puts NULLs LAST on an ascending sort. `limit` > 0 caps it.
 */
export function planWavlakeReread<T extends RereadCandidate>(candidates: T[], limit = 0): T[] {
  const due = candidates
    .filter((c) => isWavlakeFeedUrl(c.originalUrl))
    .sort((a, b) => {
      const ta = a.lastFetched ? a.lastFetched.getTime() : Number.NEGATIVE_INFINITY;
      const tb = b.lastFetched ? b.lastFetched.getTime() : Number.NEGATIVE_INFINITY;
      return ta === tb ? a.id.localeCompare(b.id) : ta - tb;
    });
  return limit > 0 ? due.slice(0, limit) : due;
}

/**
 * The one album a re-read call is asked to read (`wavlakeAlbum=<uuid>`), lowercased, else null.
 * The UUID is the old album id in the row's `originalUrl` (`wavlake.com/feed/music/<uuid>`), which
 * is also the `d` tag of the album's kind-34139 event on Wavlake's relay and the id an naddr URL
 * decodes to (`wavlakeNaddrAlbumId`). So a later relay listener can refresh one album, through
 * the same path as the weekly run, with no new route. Anything but a UUID is refused.
 */
export function wavlakeAlbumUuid(value: string | null | undefined): string | null {
  const v = (value ?? '').trim().toLowerCase();
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(v) ? v : null;
}

/** Wavlake refusing us (429, or 503 under load) — not the feed failing. */
export function isWavlakeRefusal(error: string): boolean {
  const e = error.toLowerCase();
  return /\bhttp (429|503)\b/.test(e) || e.includes('too many requests') || e.includes('service unavailable');
}

/** Waits after the 1st and 2nd refused call in a row; the next refused call ends the run. */
export const WAVLAKE_REFUSAL_WAIT_SECONDS = [60, 180] as const;
export const WAVLAKE_REFUSED_CALLS_MAX = WAVLAKE_REFUSAL_WAIT_SECONDS.length + 1;

/**
 * What the run does after a call that Wavlake refused. `refusedCallsInARow` counts this call
 * (the workflow passes the earlier ones as `refusedCalls`). A call stops at the first refusal;
 * the workflow waits `waitSeconds` and calls again, and the third refused call in a row stops
 * the run — the next week starts with the same feeds, because a refusal writes no row.
 */
export function wavlakeRefusalPlan(refusedCallsInARow: number): { stopRun: boolean; waitSeconds: number } {
  const n = Math.max(1, Math.floor(Number(refusedCallsInARow) || 1));
  if (n >= WAVLAKE_REFUSED_CALLS_MAX) return { stopRun: true, waitSeconds: 0 };
  return { stopRun: false, waitSeconds: WAVLAKE_REFUSAL_WAIT_SECONDS[n - 1] };
}

/**
 * The `Feed.lastError` texts that say a feed URL is gone for good. `refreshSaysGone`
 * (`dead-feed-decision.ts`) reads the same two; `reparse-plan.test.ts` holds them together
 * for every status from 100 to 599.
 */
export const GONE_ERROR_MARKERS = ['HTTP 404', 'HTTP 410'] as const;

/**
 * Every row except a hidden one whose last refresh said its URL is gone. Spelled as an OR,
 * not a NOT: in SQL a NOT over a NULL `lastError` is NULL, which would also drop a hidden
 * row that never failed.
 */
function exceptHiddenAndGone(): Record<string, any> {
  return {
    OR: [
      { markedDead: false },
      { lastError: null },
      { NOT: { OR: GONE_ERROR_MARKERS.map((marker) => ({ lastError: { contains: marker } })) } },
    ],
  };
}

/**
 * Which feeds a nightly reparse of `type` covers. A hidden feed (`markedDead`) whose last
 * refresh answered 404 or 410 is not fetched: it is not shown, and the ~190 hidden RSS Blue
 * feeds answered 410 every night (Chad, 2026-12-06: "stop checking the RSS blue feeds that
 * we know fail"). A hidden feed that still answers IS fetched: the parse is what writes
 * `Feed.blocked`, and a hidden row still shows by album link and in playlists. A publisher
 * needs no tracks (a new one has none); every other type needs at least one (already
 * parsed). The dead-feed sweep's `hiddenOnly` run is what looks at gone hidden rows, for a
 * feed that moved.
 */
export function reparseBaseWhere(type: string): Record<string, any> {
  const base = { status: 'active', AND: [exceptHiddenAndGone()] };
  if (type === 'publisher') return { ...base, type: 'publisher' };
  if (type === 'all') {
    return {
      ...base,
      type: { in: ['album', 'music', 'publisher', 'podcast'] },
      OR: [{ type: 'publisher' }, { Track: { some: {} } }],
    };
  }
  return { ...base, type, Track: { some: {} } };
}

/** Error class for the run's summary. `HTTP 429` is the one that matters most here. */
export function categorizeReparseError(error: string): string {
  const e = error.toLowerCase();
  if (/\bhttp 429\b/.test(e) || e.includes('too many requests')) return 'RATE_LIMITED_429';
  // Before PARSE_ERROR: the parser wraps a fetch failure as "Failed to parse RSS feed: HTTP 503 …".
  if (/\bhttp 503\b/.test(e) || e.includes('service unavailable')) return 'UNAVAILABLE_503';
  if (/\bhttp 410\b/.test(e)) return 'GONE_410';
  if (e.includes('enotfound') || e.includes('getaddrinfo')) return 'DNS_LOOKUP_FAILED';
  if (e.includes('econnrefused')) return 'CONNECTION_REFUSED';
  if (e.includes('econnreset') || e.includes('socket hang up')) return 'CONNECTION_RESET';
  if (e.includes('etimedout') || e.includes('timeout') || e.includes('aborted')) return 'TIMEOUT';
  if (e.includes('404') || e.includes('not found')) return 'NOT_FOUND_404';
  if (e.includes('403') || e.includes('forbidden')) return 'FORBIDDEN_403';
  if (e.includes('500') || e.includes('internal server')) return 'SERVER_ERROR_5XX';
  if (e.includes('ssl') || e.includes('certificate') || e.includes('cert')) return 'SSL_ERROR';
  if (e.includes('parse') || e.includes('xml') || e.includes('invalid')) return 'PARSE_ERROR';
  if (e.includes('no items') || e.includes('empty')) return 'EMPTY_FEED';
  return 'OTHER';
}
