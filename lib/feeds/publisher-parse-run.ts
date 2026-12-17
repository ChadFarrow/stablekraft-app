import { isWavlakeRefusal } from './reparse-plan';

/**
 * Nightly Step 5 (`POST /api/parse-feeds?action=parse-publishers`, `parseExistingPublishers`):
 * read each active publisher feed and link the albums its `<podcast:remoteItem>`s name.
 *
 * Until 2026-12-17 it read every publisher in one request, straight from Wavlake, 100 ms apart,
 * and never stopped. That was fine for 12 Wavlake publishers and is not for the ~560 that a
 * revive brings back (the 429 burst pattern, and Railway cuts a request at 300 s). Now:
 *  - the oldest `lastFetched` first, so a call cut short by the budget leaves the oldest for
 *    the next night, and a feed that keeps failing moves to the back instead of the front;
 *  - no feed starts after `budgetMs`;
 *  - the first refusal (429/503, from Wavlake or from the gate in its cool-off) ends the run
 *    and writes nothing on that row;
 *  - the pace comes from the one Wavlake gate (lib/wavlake-gate.ts), not from here.
 */

export interface PublisherRow {
  id: string;
  title: string | null;
  originalUrl: string | null;
  lastFetched: Date | null;
}

export interface PublisherParseDeps<P extends PublisherRow> {
  /** The feed XML, or a throw whose message says why (`HTTP 429 ...`, a timeout, ...). */
  fetchXml: (url: string) => Promise<string>;
  /** Link the albums the XML names; returns how many were linked. */
  link: (publisher: P, xml: string) => Promise<number>;
  /** A good read: set `lastFetched`. */
  markRead: (publisher: P) => Promise<void>;
  /** A failed read that is not a refusal: record the error, never hide the row. */
  markFailed: (publisher: P, error: string) => Promise<void>;
  now: () => number;
}

export interface PublisherParseResult {
  total: number;
  parsed: number;
  linked: number;
  failed: number;
  /** Publishers not read in this call (budget or refusal). */
  remaining: number;
  stoppedFor?: 'budget' | 'rate-limited';
  refusal?: string;
}

/** Oldest `lastFetched` first, never-read before all; ties by id, so the order is stable. */
export function orderPublishersOldestFirst<P extends PublisherRow>(rows: P[]): P[] {
  return [...rows].sort((a, b) => {
    const ta = a.lastFetched ? a.lastFetched.getTime() : Number.NEGATIVE_INFINITY;
    const tb = b.lastFetched ? b.lastFetched.getTime() : Number.NEGATIVE_INFINITY;
    return ta === tb ? a.id.localeCompare(b.id) : ta - tb;
  });
}

export async function runPublisherParse<P extends PublisherRow>(
  rows: P[],
  opts: { budgetMs: number },
  deps: PublisherParseDeps<P>
): Promise<PublisherParseResult> {
  const ordered = orderPublishersOldestFirst(rows);
  const deadline = deps.now() + opts.budgetMs;
  const result: PublisherParseResult = { total: rows.length, parsed: 0, linked: 0, failed: 0, remaining: 0 };
  let i = 0;
  for (; i < ordered.length; i++) {
    if (deps.now() >= deadline) {
      result.stoppedFor = 'budget';
      break;
    }
    const publisher = ordered[i];
    if (!publisher.originalUrl) {
      result.failed++;
      continue;
    }
    let xml: string;
    try {
      xml = await deps.fetchXml(publisher.originalUrl);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isWavlakeRefusal(message)) {
        result.stoppedFor = 'rate-limited';
        result.refusal = message;
        break;
      }
      result.failed++;
      await deps.markFailed(publisher, message);
      continue;
    }
    try {
      result.linked += await deps.link(publisher, xml);
      await deps.markRead(publisher);
      result.parsed++;
    } catch (err) {
      // A database error on one publisher is not a reason to stop the others.
      console.error(`❌ Publisher ${publisher.id}: ${err instanceof Error ? err.message : String(err)}`);
      result.failed++;
    }
  }
  result.remaining = ordered.length - i;
  return result;
}
