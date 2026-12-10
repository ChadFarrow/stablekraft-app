// Run: npx tsx --test lib/music-tracks/database-stats.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildDatabaseStats, createTtlMemo, recentSince, RECENT_WINDOW_MS, STATS_TTL_MS } from './database-stats';

/**
 * /music-tracks crashed on every load: `V4VMusicTrackList` called
 * `Object.entries(databaseStats.segmentsBySource)` on a `statistics` block that
 * had no such field. The page renamed its fields to "segments" in 1966906e
 * while the API kept `tracksBySource`, and the move to Prisma (ac4ab9bd) then
 * dropped the breakdown altogether. These tests hold the API to the shape the
 * page reads, so the two cannot drift apart unnoticed again.
 */

const PAGE = 'components/V4VMusicTrackList.tsx';
const ROUTE = 'app/api/music-tracks/database/route.ts';

const read = (rel: string) => readFileSync(join(process.cwd(), rel), 'utf8');

/** The fields of the page's `DatabaseStats` interface, with their declared types. */
function pageStatsFields(): Array<{ name: string; type: string }> {
  const src = read(PAGE);
  const body = src.match(/interface DatabaseStats \{([^}]*)\}/);
  assert.ok(body, `${PAGE} no longer declares "interface DatabaseStats" — update this test to read the new type`);
  return body[1]
    .split('\n')
    .map((line) => line.trim().match(/^(\w+)\??:\s*([^;]+);/))
    .filter((m): m is RegExpMatchArray => m !== null)
    .map((m) => ({ name: m[1], type: m[2].trim() }));
}

const SAMPLE = { totalTracks: 120, totalFeeds: 7, tracksWithV4V: 95, recentTracks: 4 };

test('the API sends every statistics field the /music-tracks page reads, with its type', () => {
  const fields = pageStatsFields();
  assert.ok(fields.length >= 7, `read only ${fields.length} fields from DatabaseStats`);
  const stats = buildDatabaseStats(SAMPLE) as Record<string, unknown>;

  for (const { name, type } of fields) {
    assert.ok(
      name in stats,
      `${PAGE} reads statistics.${name}, but buildDatabaseStats does not send it — ` +
        'the page then renders a blank value or, for an object, throws in its error boundary'
    );
    if (type === 'number') {
      assert.equal(typeof stats[name], 'number', `statistics.${name} must be a number`);
      assert.ok(Number.isFinite(stats[name]), `statistics.${name} must be finite`);
    } else if (type.startsWith('Record<')) {
      const v = stats[name];
      assert.ok(v !== null && typeof v === 'object' && !Array.isArray(v), `statistics.${name} must be a plain object`);
    } else {
      assert.fail(`no check for DatabaseStats.${name}: ${type} — add one here`);
    }
  }
});

test('Object.entries on the source breakdown works — the call that crashed the page', () => {
  const stats = buildDatabaseStats(SAMPLE);
  assert.deepEqual(Object.entries(stats.segmentsBySource), []);
});

test('the counts land in the fields the page labels with them', () => {
  const stats = buildDatabaseStats(SAMPLE);
  assert.equal(stats.totalSegments, 120);
  assert.equal(stats.segmentsWithV4V, 95);
  assert.equal(stats.recentSegments, 4);
  assert.equal(stats.totalFeeds, 7);
  // Fields other readers of this route already had stay as they were.
  assert.equal(stats.totalTracks, 120);
  assert.equal(stats.totalEpisodes, 120);
});

test('"Recent (7d)" means created in the last seven days', () => {
  assert.equal(RECENT_WINDOW_MS, 7 * 24 * 60 * 60 * 1000);
  assert.equal(recentSince(Date.UTC(2026, 11, 10)).toISOString(), '2026-12-03T00:00:00.000Z');
});

test('the route builds both statistics blocks from the helper', () => {
  const src = read(ROUTE);
  assert.equal(
    (src.match(/await readDatabaseStats\(/g) || []).length,
    2,
    'GET and POST must both build `statistics` with readDatabaseStats()'
  );
  assert.match(src, /stats = await readDatabaseStats\(\)/);
  assert.match(src, /statistics: stats\b/);
  // POST runs right after an extraction, so it counts again.
  assert.match(src, /statistics: await readDatabaseStats\(\{ fresh: true \}\)/);
  assert.match(src, /const readDatabaseStats = createTtlMemo\(/);
  assert.match(src, /buildDatabaseStats\(/);
});

test('the "V4V Segments" count uses the same where clause as the "V4V Only" filter', () => {
  const src = read(ROUTE);
  // One definition, read by the filter and by the count, so the tile and the
  // filtered list cannot disagree.
  assert.match(src, /const HAS_V4V_WHERE = \{ v4vValue: \{ not: Prisma\.JsonNull \} \}/);
  assert.match(src, /Object\.assign\(where, HAS_V4V_WHERE\)/);
  assert.match(src, /prisma\.track\.count\(\{ where: HAS_V4V_WHERE \}\)/);
});

test('the statistics are counted at most once per STATS_TTL_MS', async () => {
  assert.equal(STATS_TTL_MS, 60_000);
  let t = 1_000;
  let loads = 0;
  const memo = createTtlMemo(async () => ++loads, 60_000, () => t);
  assert.equal(await memo(), 1);
  t += 59_999;
  assert.equal(await memo(), 1, 'a GET inside the window reuses the stored count');
  t += 1;
  assert.equal(await memo(), 2, 'the window has passed: count again');
});

test('fresh: true counts again and stores the new value', async () => {
  let loads = 0;
  const memo = createTtlMemo(async () => ++loads, 60_000, () => 0);
  assert.equal(await memo(), 1);
  assert.equal(await memo({ fresh: true }), 2);
  assert.equal(await memo(), 2);
});

test('callers that arrive while a count runs share it', async () => {
  let loads = 0;
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const memo = createTtlMemo(async () => { loads++; await gate; return loads; }, 60_000, () => 0);
  const a = memo();
  const b = memo();
  release();
  assert.deepEqual(await Promise.all([a, b]), [1, 1]);
  assert.equal(loads, 1);
});

test('a failed count is not kept: the next call counts again', async () => {
  let loads = 0;
  const memo = createTtlMemo(async () => { loads++; if (loads === 1) throw new Error('db down'); return loads; }, 60_000, () => 0);
  await assert.rejects(memo(), /db down/);
  assert.equal(await memo(), 2);
});
