// Run: npx tsx --test lib/music-tracks/database-route-get.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requiresAdminAuth } from '../admin-route-policy';

/**
 * GET /api/music-tracks/database is a read. The admin gate in middleware covers
 * only this path's write methods (lib/admin-route-policy.ts), so anything a GET
 * handler writes runs for every caller. Creating Feed and Track rows from a
 * caller's feed URL belongs to the POST `extractAndStore` action, which the
 * gate covers and which the page's "Extract & Store" button already calls.
 */

const ROUTE = 'app/api/music-tracks/database/route.ts';
const PATH = '/api/music-tracks/database';

function getHandlerSource(): string {
  const src = readFileSync(join(process.cwd(), ROUTE), 'utf8');
  const start = src.indexOf('export async function GET(');
  const end = src.indexOf('export async function POST(');
  assert.ok(start >= 0 && end > start, `${ROUTE}: expected a GET handler followed by a POST handler`);
  return src.slice(start, end);
}

test('the admin gate covers POST on this path and lets GET through', () => {
  const params = new URLSearchParams('extractFromFeed=https://example.com/feed.xml');
  assert.equal(requiresAdminAuth(PATH, 'POST', params), true);
  assert.equal(requiresAdminAuth(PATH, 'GET', params), false);
});

test('the GET handler writes nothing and fetches no feed', () => {
  const get = getHandlerSource();
  for (const [pattern, what] of [
    [/prisma\.\w+\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/, 'a Prisma write'],
    [/\$executeRaw/, 'a raw SQL write'],
    [/MusicTrackParser\./, 'a feed fetch through MusicTrackParser'],
    [/extractFromFeed/, 'the old extractFromFeed parameter'],
  ] as const) {
    assert.doesNotMatch(
      get,
      pattern,
      `GET ${PATH} contains ${what}. The admin gate lets GET through, so this runs for anyone — ` +
        'move it to the POST handler, which the gate covers.'
    );
  }
});

test('the GET handler clamps paging and passes the rate limiter', () => {
  const get = getHandlerSource();
  assert.match(get, /parsePagination\(searchParams\)/, 'GET must read page and pageSize through parsePagination');
  assert.doesNotMatch(get, /parseInt\(searchParams\.get\('page(Size)?'\)/, 'GET reads page or pageSize with a bare parseInt');
  assert.match(get, /enforceRateLimit\(limiter, request\.headers, 'music-tracks-database'\)/);
});

test('extraction is still there for the admin, on POST', () => {
  const src = readFileSync(join(process.cwd(), ROUTE), 'utf8');
  const post = src.slice(src.indexOf('export async function POST('));
  assert.match(post, /case 'extractAndStore':/);
  assert.match(post, /MusicTrackParser\.extractMusicTracks\(feedUrl\)/);
});
