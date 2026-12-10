// Run: npx tsx --test lib/v4v-resolver.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { V4VResolver } from './v4v-resolver';

/**
 * `itemGuid` reaches findItemByGuid from the caller's feed (a valueTimeSplit's
 * remoteItem, GET /api/music-tracks?resolveV4V=true). It used to go into a RegExp
 * unescaped, so it was a pattern, not a guid.
 */

const FEED = `<rss><channel><title>Album</title>
<item><title>One</title><guid>aaa-111</guid></item>
<item><title>Two</title><guid>abc-222</guid></item>
</channel></rss>`;

test('finds the item that holds the guid, and only that item', () => {
  const m = V4VResolver.findItemByGuid(FEED, 'abc-222');
  assert.ok(m);
  assert.match(m[1], /<title>Two<\/title>/);
  assert.doesNotMatch(m[1], /One/, 'the match ran on from the first item into the second');
  assert.equal(V4VResolver.findItemByGuid(FEED, 'ABC-222')?.[1], m[1], 'the guid compares without case');
});

test('a guid is text, not a pattern', () => {
  assert.equal(V4VResolver.findItemByGuid(FEED, 'a.c-222'), null, '"." matched any character');
  assert.equal(V4VResolver.findItemByGuid(FEED, '.*'), null);
  assert.equal(V4VResolver.findItemByGuid(FEED, '(unclosed'), null);
  assert.equal(V4VResolver.findItemByGuid(FEED, ''), null);
});

test('a guid built to backtrack returns at once', { timeout: 5_000 }, () => {
  const xml = `<rss><channel>${'<item>' + 'a'.repeat(50_000) + '</item>'}</channel></rss>`;
  const started = Date.now();
  assert.equal(V4VResolver.findItemByGuid(xml, '(a+)+$b'), null);
  assert.ok(Date.now() - started < 1_000);
});
