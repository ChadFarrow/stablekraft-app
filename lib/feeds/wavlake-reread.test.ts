/**
 * The weekly Wavlake re-read: which feeds, the spacing, the stop, and the counts.
 *
 *   npx tsx --test lib/feeds/wavlake-reread.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  WAVLAKE_REREAD_MIN_SPACING_MS,
  categorizeReparseError,
  isWavlakeRefusal,
  planWavlakeReread,
  rereadSpacingMs,
  wavlakeRefusalPlan,
} from './reparse-plan';
import { runWavlakeReread, type RereadFeedResult } from './wavlake-reread';

const row = (id: string, url: string, lastFetched: string | null) => ({
  id, originalUrl: url, lastFetched: lastFetched === null ? null : new Date(lastFetched),
});

test('planWavlakeReread: only wavlake.com hosts, never-read first, then the longest unread', () => {
  const plan = planWavlakeReread([
    row('b', 'https://wavlake.com/feed/music/b', '2026-12-10T00:00:00Z'),
    row('evil', 'https://wavlake.com.evil.net/feed/x', null),
    row('a', 'https://wavlake.com/feed/music/a', '2026-10-30T00:00:00Z'),
    row('new', 'https://feeds.wavlake.com/v1/album/naddr1x', null),
    row('self', 'https://example.com/feed.xml?from=wavlake.com', null),
    row('artist', 'https://wavlake.com/feed/artist/z', '2026-11-01T00:00:00Z'),
  ]);
  assert.deepEqual(plan.map((r) => r.id), ['new', 'a', 'artist', 'b']);
});

test('planWavlakeReread: equal times keep a stable order, and the limit caps the list', () => {
  const t = '2026-10-30T15:00:00Z';
  const rows = [row('c', 'https://wavlake.com/feed/c', t), row('a', 'https://wavlake.com/feed/a', t), row('b', 'https://wavlake.com/feed/b', t)];
  assert.deepEqual(planWavlakeReread(rows).map((r) => r.id), ['a', 'b', 'c']);
  assert.deepEqual(planWavlakeReread(rows, 2).map((r) => r.id), ['a', 'b']);
  assert.equal(planWavlakeReread(rows, 0).length, 3, '0 means no cap');
});

test('rereadSpacingMs: never under 1.5 s, whatever the caller asks', () => {
  assert.equal(WAVLAKE_REREAD_MIN_SPACING_MS, 1500);
  for (const v of [0, -5, 500, 1499, '', 'abc', null, undefined, NaN]) assert.equal(rereadSpacingMs(v), 1500, String(v));
  assert.equal(rereadSpacingMs(1500), 1500);
  assert.equal(rereadSpacingMs('3000'), 3000);
});

test('wavlakeAlbumUuid: one album UUID (a relay event d tag), lowercased; nothing else', async () => {
  const { wavlakeAlbumUuid } = await import('./reparse-plan');
  assert.equal(wavlakeAlbumUuid('37503721-4c31-4ada-8b5d-be9d06744ce7'), '37503721-4c31-4ada-8b5d-be9d06744ce7');
  assert.equal(wavlakeAlbumUuid(' 37503721-4C31-4ADA-8B5D-BE9D06744CE7 '), '37503721-4c31-4ada-8b5d-be9d06744ce7');
  for (const v of [null, undefined, '', 'wavlake.com', '%', '37503721-4c31-4ada-8b5d', '37503721-4c31-4ada-8b5d-be9d06744ce7x', "x' OR 1=1"]) {
    assert.equal(wavlakeAlbumUuid(v as string | null), null, String(v));
  }
});

test('route: wavlakeAlbum reads that album only, whatever its age, and refuses anything but a UUID', () => {
  assert.match(route, /const albumOrDue = albumUuid \? \{ originalUrl: \{ contains: albumUuid, mode: 'insensitive' as const \} \} : dueByAge;/);
  assert.match(route, /where: \{ AND: \[baseWhere, albumOrDue, onWavlake\] \}/, 'still Wavlake rows of the base set only');
  assert.match(route, /if \(albumParam !== null && !albumUuid\) \{\s*return NextResponse\.json\([^)]*\{ status: 400 \}\)/);
});

test('isWavlakeRefusal: 429 and 503 as the parser reports them, nothing else', () => {
  for (const e of [
    'Failed to parse RSS feed: HTTP 429 Too Many Requests',
    'Failed to parse RSS feed: HTTP 503 Service Unavailable',
    'HTTP 429',
    'HTTP 503',
  ]) assert.equal(isWavlakeRefusal(e), true, e);
  for (const e of [
    'Failed to parse RSS feed: HTTP 404 Not Found',
    'Failed to parse RSS feed: HTTP 500 Internal Server Error',
    'Failed to parse RSS feed: HTTP 410 Gone',
    'Failed to parse RSS feed: Feed fetch timeout after 30000 ms',
    'Unable to parse XML.',
    'HTTP 4290',
  ]) assert.equal(isWavlakeRefusal(e), false, e);
});

test('categorizeReparseError: a wrapped 503 is UNAVAILABLE_503, not PARSE_ERROR', () => {
  assert.equal(categorizeReparseError('Failed to parse RSS feed: HTTP 503 Service Unavailable'), 'UNAVAILABLE_503');
  assert.equal(categorizeReparseError('Failed to parse RSS feed: HTTP 429 Too Many Requests'), 'RATE_LIMITED_429');
  assert.equal(categorizeReparseError('Failed to parse RSS feed: Unable to parse XML.'), 'PARSE_ERROR');
});

test('wavlakeRefusalPlan: wait 60 s, then 180 s, and the third refused call in a row stops the run', () => {
  assert.deepEqual(wavlakeRefusalPlan(1), { stopRun: false, waitSeconds: 60 });
  assert.deepEqual(wavlakeRefusalPlan(2), { stopRun: false, waitSeconds: 180 });
  assert.deepEqual(wavlakeRefusalPlan(3), { stopRun: true, waitSeconds: 0 });
  assert.deepEqual(wavlakeRefusalPlan(9), { stopRun: true, waitSeconds: 0 });
  assert.deepEqual(wavlakeRefusalPlan(0), { stopRun: false, waitSeconds: 60 }, 'a call that is refused counts itself');
});

// --- runWavlakeReread, on a fake clock -------------------------------------------------

type Feed = { id: string };
const ok = (id: string, over: Partial<RereadFeedResult> = {}): RereadFeedResult => ({
  success: true, feedId: id, title: id, error: '', newTracks: 0, ...over,
});

function harness(results: Record<string, RereadFeedResult>, readMs = 400) {
  let clock = 0;
  let inFlight = 0;
  const starts: Array<[string, number]> = [];
  const recorded: string[] = [];
  const deps = {
    now: () => clock,
    sleep: async (ms: number) => { clock += ms; },
    read: async (f: Feed) => {
      inFlight++;
      assert.equal(inFlight, 1, 'one request at a time');
      starts.push([f.id, clock]);
      clock += readMs;
      inFlight--;
      return results[f.id] ?? ok(f.id);
    },
    recordRefusal: async (f: Feed) => { recorded.push(f.id); },
  };
  return { deps, starts, recorded, clockAt: () => clock };
}
const feeds = (...ids: string[]) => ids.map((id) => ({ id }));

test('runWavlakeReread: one at a time, each read starts at least the spacing after the last one ended', async () => {
  const h = harness({});
  const run = await runWavlakeReread(feeds('a', 'b', 'c', 'd'), { deadlineAt: 1e9, spacingMs: 1500, refusedCallsBefore: 0 }, h.deps);
  assert.deepEqual(h.starts.map(([id]) => id), ['a', 'b', 'c', 'd']);
  for (let i = 1; i < h.starts.length; i++) {
    assert.ok(h.starts[i][1] - h.starts[i - 1][1] >= 1500 + 400, `read ${i} started too soon`);
  }
  assert.equal(run.processed, 4);
  assert.equal(run.read, 4);
  assert.equal(run.stoppedFor, undefined);
  assert.equal(h.clockAt(), 4 * 400 + 3 * 1500, 'no pause after the last feed');
});

test('runWavlakeReread: no read starts after the deadline', async () => {
  const h = harness({});
  // a: 0-400, sleep to 1900, b: 1900-2300; the deadline at 2000 passed before c.
  const run = await runWavlakeReread(feeds('a', 'b', 'c'), { deadlineAt: 2000, spacingMs: 1500, refusedCallsBefore: 0 }, h.deps);
  assert.deepEqual(h.starts.map(([id]) => id), ['a', 'b']);
  assert.equal(run.stoppedFor, 'budget');
  assert.equal(run.processed, 2);
  assert.equal(h.clockAt(), 2300, 'no pause once the deadline has passed');
});

test('runWavlakeReread: a refusal ends the call at once and writes nothing; the workflow waits', async () => {
  const h = harness({ b: { ...ok('b'), success: false, refused: true, error: 'Failed to parse RSS feed: HTTP 429 Too Many Requests' } });
  const run = await runWavlakeReread(feeds('a', 'b', 'c'), { deadlineAt: 1e9, spacingMs: 1500, refusedCallsBefore: 0 }, h.deps);
  assert.deepEqual(h.starts.map(([id]) => id), ['a', 'b'], 'nothing after the refusal');
  assert.deepEqual(h.recorded, [], 'the refused feed keeps its row, so it is first in the next call');
  assert.equal(run.processed, 1, 'only a written row counts: `remaining` still holds the refused feed');
  assert.equal(run.rateLimited429, 1);
  assert.equal(run.failed, 0, 'a refusal is not a feed failure');
  assert.equal(run.stoppedFor, 'rate-limited');
  assert.equal(run.stopRun, false);
  assert.equal(run.waitSeconds, 60);
});

test('runWavlakeReread: the third refused call in a row stops the run and records that one feed', async () => {
  const h = harness({ a: { ...ok('a'), success: false, refused: true, error: 'Failed to parse RSS feed: HTTP 503 Service Unavailable' } });
  const run = await runWavlakeReread(feeds('a', 'b'), { deadlineAt: 1e9, spacingMs: 1500, refusedCallsBefore: 2 }, h.deps);
  assert.deepEqual(h.recorded, ['a'], 'recorded, so a feed Wavlake always refuses cannot block every later week');
  assert.equal(run.processed, 1);
  assert.equal(run.unavailable503, 1);
  assert.equal(run.rateLimited429, 0);
  assert.equal(run.stopRun, true);
  assert.deepEqual(h.starts.map(([id]) => id), ['a']);
});

test('runWavlakeReread: a feed that fails for another reason does not stop the call', async () => {
  const h = harness({ a: { ...ok('a'), success: false, error: 'Failed to parse RSS feed: HTTP 404 Not Found' } });
  const run = await runWavlakeReread(feeds('a', 'b'), { deadlineAt: 1e9, spacingMs: 1500, refusedCallsBefore: 1 }, h.deps);
  assert.equal(run.failed, 1);
  assert.equal(run.read, 1);
  assert.equal(run.processed, 2);
  assert.equal(run.stoppedFor, undefined);
});

test('runWavlakeReread: counts changed, unchanged, splits, new tracks and moves, and names the split changes', async () => {
  const h = harness({
    moved: ok('moved', { feedSplitChanged: true, trackSplitsChanged: 14, splitFrom: 'node 02682b7c… 100', splitTo: 'emiliosbarra@coinos.io 90, wavlake@wavlake.com 10 fee', wouldMove: true }),
    tracksOnly: ok('tracksOnly', { trackSplitsChanged: 2 }),
    grew: ok('grew', { newTracks: 3 }),
    same: ok('same'),
  });
  const run = await runWavlakeReread(feeds('moved', 'tracksOnly', 'grew', 'same'), { deadlineAt: 1e9, spacingMs: 1500, refusedCallsBefore: 0, maxSamples: 1 }, h.deps);
  assert.equal(run.read, 4);
  assert.equal(run.changed, 3);
  assert.equal(run.unchanged, 1);
  assert.equal(run.splitsChanged, 2);
  assert.equal(run.trackSplitsChanged, 16);
  assert.equal(run.newTracks, 3);
  assert.equal(run.wouldMove, 1);
  assert.deepEqual(run.splitChanges, [
    { id: 'moved', title: 'moved', from: 'node 02682b7c… 100', to: 'emiliosbarra@coinos.io 90, wavlake@wavlake.com 10 fee', tracks: 14 },
  ], 'capped at maxSamples');
});

// --- the route and the workflow -------------------------------------------------------

const route = readFileSync(new URL('../../app/api/admin/reparse-feeds/route.ts', import.meta.url), 'utf8');
const workflow = readFileSync(new URL('../../.github/workflows/reread-wavlake-weekly.yml', import.meta.url), 'utf8');

test('route: the re-read writes no row on a refusal, and asks no Podcast Index', () => {
  assert.match(route, /reparseSingleFeed\(feed, \{ keepRowOnRefusal: true \}\)/);
  const single = route.slice(route.indexOf('async function reparseSingleFeed('));
  const keep = single.indexOf('if (opts.keepRowOnRefusal && isWavlakeRefusal(errorMessage))');
  const write = single.indexOf('await recordRefreshFailure(prisma, feed.id, errorMessage');
  assert.ok(keep > 0 && keep < write, 'the refusal must return before the failure is written');
  assert.match(route, /if \(wavlakeMode === 'changed' && wavlakeCandidates\.length > 0\) \{/, 'PI is asked in the nightly mode only');
  assert.match(route, /rereadAll\s*\n?\s*\? rereadSpacingMs\(/, 'the re-read spacing is clamped');
  assert.match(route, /const hostsDueTotal = rereadAll \? 0 :/, 'the re-read skips lane 1');
  assert.match(route, /const hostFeeds = rereadAll \? \[\] :/, 'the re-read skips lane 1');
  assert.equal(/originalUrl:\s*(moved|to|parsedFeed\.finalUrl)/.test(route), false, 'a moved URL is never stored');
});

test('route: no failure in the re-read hides a row (a Wavlake publisher has no tracks)', () => {
  const calls = route.match(/recordRefreshFailure\(prisma, [^;]*;/g) ?? [];
  assert.ok(calls.length >= 3, 'the refusal stop and both failure paths of reparseSingleFeed');
  for (const c of calls) {
    assert.match(c, /keepStatus: (true|opts\.keepRowOnRefusal)/, `${c} must pass keepStatus`);
  }
});

test('workflow: weekly, away from the nightly and the Monday dead-feed check, and dispatchable', () => {
  const cron = workflow.match(/cron:\s*'([^']+)'/)![1].split(/\s+/);
  const [minute, hour, , , dow] = cron;
  assert.match(minute, /^\d+$/);
  assert.match(dow, /^[0-6]$/, 'one day a week');
  assert.notEqual(dow, '1', 'not Monday (the dead-feed check, 10:00 UTC)');
  const h = Number(hour);
  assert.ok(h >= 18 || h < 6, `hour ${h} UTC: the nightly (09:00) has started as late as 14:06 UTC`);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /max_feeds:/);
  assert.match(workflow, /concurrency:\s*\n\s*group:\s*wavlake-reread\s*\n\s*cancel-in-progress:\s*false/, 'never two runs at once');
});

test('workflow: each call asks for a re-read, keeps under Railway\'s 300 s, and obeys the refusal plan', () => {
  assert.match(workflow, /reparse-feeds\?[^"]*wavlake=all/);
  assert.match(workflow, /reparse-feeds\?[^"]*budgetSeconds=\d+/);
  const spacing = Number(workflow.match(/wavlakeSpacingMs=(\d+)/)![1]);
  assert.ok(spacing >= 1500, 'at least 1.5 s apart');
  const maxTime = Number(workflow.match(/--max-time\s+(\d+)/g)!.map((m) => m.split(/\s+/)[1]).find((n) => Number(n) > 100));
  assert.ok(maxTime < 300, `--max-time ${maxTime} must be under Railway's 300 s`);
  assert.match(workflow, /refusedCalls=\$\{REFUSED\}/, 'the loop passes the refused calls in a row');
  assert.match(workflow, /\.wavlake\.reread\.stopRun/);
  assert.match(workflow, /\.wavlake\.reread\.waitSeconds/);
  assert.match(workflow, /\.wavlake\.mode/, 'an older deploy that ignores wavlake=all must not run the nightly by mistake');
  assert.match(workflow, /\.remaining/);
  for (const label of ['feeds read', 'unchanged', 'changed', 'splits changed', 'new tracks', 'failed', '429s', '503s']) {
    assert.ok(workflow.includes(label), `the log prints "${label}"`);
  }
});
