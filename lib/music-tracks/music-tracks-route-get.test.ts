// Run: npx tsx --test lib/music-tracks/music-tracks-route-get.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { requiresAdminAuth } from '../admin-route-policy';

/**
 * GET /api/music-tracks is a read. The admin gate covers only this path's write
 * methods (lib/admin-route-policy.ts), so anything the GET writes runs for every
 * caller. Until 2026-12-10 the GET saved a Feed row ("Extracted Feed") and one
 * Track row per extracted segment for the caller's `feedUrl` unless the caller
 * sent `saveToDatabase=false`. The rows it made had no startTime, so they played
 * the whole episode; 131 of them sit under the ITDV feed (2026-09-14). The
 * /music-tracks list reads the database route, which the normal feed import fills.
 * The same rule for /api/music-tracks/database: database-route-get.test.ts.
 */

const ROUTE = 'app/api/music-tracks/route.ts';
const PATH = '/api/music-tracks';

test('the admin gate lets GET through on this path', () => {
  assert.equal(requiresAdminAuth(PATH, 'GET', new URLSearchParams('feedUrl=https://example.com/feed.xml')), false);
});

test('the route writes nothing to the database', () => {
  // The whole file, not only the GET body: the write lived in a helper that GET called.
  const src = readFileSync(join(process.cwd(), ROUTE), 'utf8');
  for (const [pattern, what] of [
    [/prisma\.\w+\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(/, 'a Prisma write'],
    [/\$executeRaw/, 'a raw SQL write'],
    [/saveToDatabase/, 'the old saveToDatabase parameter'],
    [/saveTracksToDatabase/, 'the old save helper'],
  ] as const) {
    assert.doesNotMatch(
      src,
      pattern,
      `${ROUTE} contains ${what}. GET ${PATH} is open, so a write there runs for anyone; ` +
        'a write belongs behind the admin gate.'
    );
  }
});
