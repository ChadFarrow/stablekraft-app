/**
 * What `POST /api/feeds/refresh-by-url` reads, and which of its options only an admin may send.
 *
 *   npx tsx --test lib/feeds/refresh-target.test.ts
 *
 * The caller's URL only FINDS the row (the lookup ladder, any rung). The content of a refresh
 * always comes from the row's own stored `originalUrl`, as the nightly reparse does. A row moves
 * to a new URL only through the dead-feed sweep's proven relocation. `feedId` (mint or re-key a
 * row) and `type` (reclassify it) are admin options: the podping consumer sends `{ originalUrl }`
 * only, and the admin panel's test-feed buttons send them through `adminFetch`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { refreshFetchUrl, sendsAdminOnlyOptions } from './refresh-target';

const STORED = 'https://serve.podhome.fm/rss/3aebb7a8-5942-5ee7-a148-8bdc14f1f3d4';

test('a refresh of a known row reads its stored URL, whatever URL found it', () => {
  const row = { originalUrl: STORED };
  assert.equal(refreshFetchUrl(row, STORED), STORED);
  assert.equal(refreshFetchUrl(row, 'https://SERVE.podhome.fm/rss/3aebb7a8-5942-5ee7-a148-8bdc14f1f3d4'), STORED);
  assert.equal(refreshFetchUrl(row, 'https://example.com/3aebb7a8-5942-5ee7-a148-8bdc14f1f3d4.xml'), STORED);
});

test('with no row (an admin test-feed mint), the caller URL is all there is', () => {
  assert.equal(refreshFetchUrl(null, 'https://example.com/new.xml'), 'https://example.com/new.xml');
});

test('feedId and type are admin-only options', () => {
  assert.equal(sendsAdminOnlyOptions({ originalUrl: STORED }), false);
  assert.equal(sendsAdminOnlyOptions({ url: STORED }), false);
  assert.equal(sendsAdminOnlyOptions({ originalUrl: STORED, feedId: 'lnurl-test-feed' }), true);
  assert.equal(sendsAdminOnlyOptions({ originalUrl: STORED, type: 'podcast' }), true);
  assert.equal(sendsAdminOnlyOptions({ originalUrl: STORED, feedId: '' }), true);
  assert.equal(sendsAdminOnlyOptions({ originalUrl: STORED, feedId: null, type: null }), false);
  assert.equal(sendsAdminOnlyOptions(null), false);
  assert.equal(sendsAdminOnlyOptions('x'), false);
});

// --- the route uses both, in the right place ---------------------------------------------------

const ROUTE = readFileSync(new URL('../../app/api/feeds/refresh-by-url/route.ts', import.meta.url), 'utf8');
const code = ROUTE.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');

test('the route refuses admin-only options from a non-admin before it looks anything up', () => {
  const gate = code.indexOf('sendsAdminOnlyOptions(body) && !(await isAuthenticatedAdmin(request))');
  assert.ok(gate > 0, 'POST must gate feedId/type on isAuthenticatedAdmin (secret set AND matched)');
  const after = code.slice(gate, gate + 300);
  // 401, not 403: adminFetch signs in again on a 401 only, so an expired admin session recovers.
  assert.match(after, /status: 401/, 'a refused option answers 401, never a silent ignore');
  assert.ok(gate < code.indexOf('findFeedIdByUrl('), 'the gate runs before the lookup');
});

test('refreshFeed reads refreshFetchUrl, and nothing else reads the caller URL', () => {
  assert.match(code, /const resolvedUrl = refreshFetchUrl\(ctx\.feed, ctx\.resolvedUrl\);/);
  assert.equal((code.match(/ctx\.resolvedUrl/g) || []).length, 1, 'one read of the caller URL inside refreshFeed');
  assert.doesNotMatch(code, /const \{[^}]*\bresolvedUrl\b[^}]*\} = ctx;/, 'no destructured caller URL');
  const derive = code.indexOf('refreshFetchUrl(ctx.feed');
  assert.ok(derive > 0 && derive < code.indexOf('parseRSSFeedWithSegments(resolvedUrl)'), 'derived before the parse');
});
