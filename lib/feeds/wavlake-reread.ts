import { categorizeReparseError, wavlakeRefusalPlan } from './reparse-plan';

/**
 * One call of the weekly Wavlake re-read (`POST /api/admin/reparse-feeds?wavlake=all`): read the
 * planned feeds one at a time, `spacingMs` apart, until the list or the time budget ends, and stop
 * at the first refusal. `reparse-plan.ts` says why the re-read exists and which feeds it reads.
 *
 * The rules that keep Wavlake from refusing us, and keep a refusal from costing a feed its week:
 *   - one request at a time, and the next one starts `spacingMs` after the last one ENDED;
 *   - no new read once the deadline has passed (Railway cuts a request at 300 s);
 *   - a 429 or 503 ends the call at once, and `read` must NOT write that feed's row, so it stays
 *     first in line for the next call (`lastFetched` is the cursor). The workflow waits
 *     `waitSeconds` and calls again with `refusedCalls` + 1;
 *   - the third refused call in a row ends the run (`stopRun`). That one feed IS recorded as
 *     failed, so a feed Wavlake always refuses cannot block every later week at the same place.
 *
 * The database work is injected (`deps`), so the loop is tested without a network or a database.
 */

export interface RereadFeedResult {
  success: boolean;
  /** Wavlake refused (429/503). The reader wrote nothing on the row. */
  refused?: boolean;
  feedId: string;
  title: string;
  error: string;
  newTracks: number;
  /** The channel's value block pays other rows than the stored one. */
  feedSplitChanged?: boolean;
  /** Tracks whose value block now pays other rows (a reset to "no split" included). */
  trackSplitsChanged?: number;
  /** `summarizeSplit` of the stored and the new channel block, for the log. */
  splitFrom?: string;
  splitTo?: string;
  wouldMove?: boolean;
}

export interface RereadDeps<F> {
  read(feed: F): Promise<RereadFeedResult>;
  /** Write the refusal on the row: only for the refusal that ends the run. */
  recordRefusal(feed: F, error: string): Promise<void>;
  sleep(ms: number): Promise<void>;
  now(): number;
}

export interface RereadOptions {
  /** Epoch ms after which no new read starts. */
  deadlineAt: number;
  /** Pause from the end of one read to the start of the next (`rereadSpacingMs`). */
  spacingMs: number;
  /** Refused calls in a row before this one (the workflow's `refusedCalls`). */
  refusedCallsBefore: number;
  /** How many split changes to list by name. */
  maxSamples?: number;
}

export interface SplitChangeSample {
  id: string;
  title: string;
  from: string;
  to: string;
  tracks: number;
}

export interface RereadRun {
  /** Rows written: read, failed, or the refusal that ended the run. */
  processed: number;
  read: number;
  failed: number;
  rateLimited429: number;
  unavailable503: number;
  /** Read, and a split changed or a track was added. */
  changed: number;
  /** Read, and no split changed and no track was added. */
  unchanged: number;
  /** Feeds whose channel split or any track split changed. */
  splitsChanged: number;
  trackSplitsChanged: number;
  newTracks: number;
  wouldMove: number;
  stoppedFor?: 'budget' | 'rate-limited';
  waitSeconds: number;
  stopRun: boolean;
  splitChanges: SplitChangeSample[];
}

export async function runWavlakeReread<F>(due: F[], opts: RereadOptions, deps: RereadDeps<F>): Promise<RereadRun> {
  const run: RereadRun = {
    processed: 0, read: 0, failed: 0, rateLimited429: 0, unavailable503: 0, changed: 0, unchanged: 0,
    splitsChanged: 0, trackSplitsChanged: 0, newTracks: 0, wouldMove: 0, waitSeconds: 0, stopRun: false,
    splitChanges: [],
  };
  const maxSamples = opts.maxSamples ?? 25;

  for (let i = 0; i < due.length; i++) {
    if (deps.now() >= opts.deadlineAt) {
      run.stoppedFor = 'budget';
      break;
    }
    const feed = due[i];
    const r = await deps.read(feed);

    if (r.refused) {
      if (categorizeReparseError(r.error) === 'UNAVAILABLE_503') run.unavailable503++;
      else run.rateLimited429++;
      const plan = wavlakeRefusalPlan(opts.refusedCallsBefore + 1);
      if (plan.stopRun) {
        await deps.recordRefusal(feed, r.error);
        run.processed++;
      }
      run.stoppedFor = 'rate-limited';
      run.waitSeconds = plan.waitSeconds;
      run.stopRun = plan.stopRun;
      break;
    }

    run.processed++;
    if (r.success) {
      run.read++;
      run.newTracks += r.newTracks;
      run.trackSplitsChanged += r.trackSplitsChanged ?? 0;
      if (r.wouldMove) run.wouldMove++;
      const splitChanged = Boolean(r.feedSplitChanged) || (r.trackSplitsChanged ?? 0) > 0;
      if (splitChanged) {
        run.splitsChanged++;
        if (run.splitChanges.length < maxSamples) {
          run.splitChanges.push({
            id: r.feedId,
            title: r.title,
            from: r.splitFrom ?? '?',
            to: r.splitTo ?? '?',
            tracks: r.trackSplitsChanged ?? 0,
          });
        }
      }
      if (splitChanged || r.newTracks > 0) run.changed++;
      else run.unchanged++;
    } else {
      run.failed++;
    }

    if (i < due.length - 1) {
      if (deps.now() >= opts.deadlineAt) {
        run.stoppedFor = 'budget';
        break;
      }
      await deps.sleep(opts.spacingMs);
    }
  }
  return run;
}
