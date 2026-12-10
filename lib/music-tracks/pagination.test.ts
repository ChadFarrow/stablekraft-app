// Run: npx tsx --test lib/music-tracks/pagination.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parsePagination, DEFAULT_PAGE_SIZE, MAX_PAGE_SIZE, MAX_PAGE } from './pagination';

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
