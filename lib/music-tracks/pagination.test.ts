// Run: npx tsx --test lib/music-tracks/pagination.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePagination, parseLimitOffset, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MAX_PAGE, MAX_DB_LIMIT, MAX_OFFSET } from './pagination';

const p = (q: string) => parsePagination(new URLSearchParams(q));

test('what the app sends passes unchanged', () => {
  // V4VMusicTrackList sends page and pageSize=20; MusicTrackList sends nothing.
  assert.deepEqual(p('page=3&pageSize=20'), { page: 3, pageSize: 20, skip: 40 });
  assert.deepEqual(p(''), { page: 1, pageSize: DEFAULT_PAGE_SIZE, skip: 0 });
});

test('pageSize is capped', () => {
  assert.equal(p('pageSize=1000000').pageSize, MAX_PAGE_SIZE);
  assert.equal(p(`pageSize=${MAX_PAGE_SIZE}`).pageSize, MAX_PAGE_SIZE);
  assert.equal(p(`pageSize=${MAX_PAGE_SIZE + 1}`).pageSize, MAX_PAGE_SIZE);
  assert.equal(p('pageSize=1e9').pageSize, 1, 'parseInt reads 1e9 as 1');
});

test('a page size or page out of range never reaches Prisma as NaN, zero or negative', () => {
  for (const q of ['pageSize=0', 'pageSize=-5', 'pageSize=abc', 'pageSize=']) {
    assert.equal(p(q).pageSize, DEFAULT_PAGE_SIZE, q);
  }
  for (const q of ['page=0', 'page=-5', 'page=abc', 'page=']) {
    const r = p(q);
    assert.equal(r.page, 1, q);
    assert.equal(r.skip, 0, q);
  }
});

test('skip stays inside a 32-bit Int', () => {
  const r = p(`page=99999999999999&pageSize=${MAX_PAGE_SIZE}`);
  assert.equal(r.page, MAX_PAGE);
  assert.ok(r.skip <= 2_147_483_647, `skip ${r.skip}`);
});

test('the app pages never ask for more than the cap', () => {
  const src = readFileSync(join(process.cwd(), 'components/V4VMusicTrackList.tsx'), 'utf8');
  const m = src.match(/const itemsPerPage = (\d+);/);
  assert.ok(m, 'V4VMusicTrackList: itemsPerPage not found; check what it sends as pageSize');
  assert.ok(Number(m[1]) <= MAX_PAGE_SIZE, `V4VMusicTrackList sends pageSize=${m[1]}, over the cap ${MAX_PAGE_SIZE}`);
});

test('local://database: limit is capped and never NaN, zero or negative; offset never negative', () => {
  const lo = (q: string) => parseLimitOffset(new URLSearchParams(q));
  assert.deepEqual(lo(''), { limit: MAX_DB_LIMIT, offset: 0 }, 'the old default, 100 from 0');
  assert.deepEqual(lo('limit=20&offset=40'), { limit: 20, offset: 40 });
  assert.equal(lo('limit=1000000').limit, MAX_DB_LIMIT);
  for (const q of ['limit=0', 'limit=-5', 'limit=abc']) assert.equal(lo(q).limit, MAX_DB_LIMIT, q);
  for (const q of ['offset=-5', 'offset=abc']) assert.equal(lo(q).offset, 0, q);
  assert.equal(lo('offset=99999999999999').offset, MAX_OFFSET);
  assert.ok(MAX_OFFSET <= 2_147_483_647);
});

test('the local://database branch reads limit and offset through parseLimitOffset', () => {
  const src = readFileSync(join(process.cwd(), 'app/api/music-tracks/route.ts'), 'utf8');
  const branch = src.slice(src.indexOf("if (feedUrl === 'local://database')"), src.indexOf('Validate URL for external feeds'));
  assert.match(branch, /const \{ limit, offset \} = parseLimitOffset\(searchParams\);/);
  assert.match(branch, /getUnifiedDatabaseTracks\(limit, offset\)/);
});
