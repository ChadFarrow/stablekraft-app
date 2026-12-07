/**
 * When a Wavlake feed moved, which URL would we store? Chad, 2026-12-06: a URL that answers
 * 200 stays; check for redirects; when a feed URL changes, StableKraft must follow. This PR
 * only REPORTS a move (`[feed-moved] would move …`); the write waits for Chad.
 *
 * Only on the strongest evidence: the redirect's final URL equals the feed's own
 * `<atom:link rel="self">`, the feed's podcast:guid equals the row's, and both URLs are
 * on Wavlake. A www-to-apex redirect whose self link names another form is churn, not a move.
 *
 *   npx tsx --test lib/feeds/moved-feed-url.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { movedFeedUrl, parseAtomSelfLink } from './moved-feed-url';

const SPLINTERS_OLD = 'https://wavlake.com/feed/music/56e3cc4c-101a-4fc9-ad37-db1be1627c97';
const SPLINTERS_NEW =
  'https://feeds.wavlake.com/v1/album/naddr1qqjr2dn9xd3kxdrr95cnqvtp956xvcee94skgveh94jxyvtzv5cnvv3hvvunwq3q7tc9tvnk0gcpgy8uerwk6vsxxd60lnlu93690hckwnqh68u3ffkqxpqqqzz4kt59l03';
const SPLINTERS_GUID = '164d8428-8ade-5317-b001-3aab2fbefd75';

test('adopts a naddr move', () => {
  assert.equal(
    movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID }, { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID }),
    SPLINTERS_NEW
  );
});

test('adopts a channel move', () => {
  const next = 'https://feeds.wavlake.com/v1/channel/d115de299bf90e43a13a0252473237fa';
  const guid = 'a8ad6318-0000-4000-8000-000000000000';
  assert.equal(
    movedFeedUrl({ originalUrl: 'https://wavlake.com/feed/artist/a8ad6318-0000-4000-8000-000000000000', guid }, { finalUrl: next, selfUrl: next, podcastGuid: guid }),
    next
  );
});

test('guids compare trimmed and case-blind', () => {
  assert.equal(
    movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID.toUpperCase() }, { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: ` ${SPLINTERS_GUID} ` }),
    SPLINTERS_NEW
  );
});

test('ignores www to apex: the self link names another form', () => {
  const www = 'https://www.wavlake.com/feed/56e3cc4c-101a-4fc9-ad37-db1be1627c97';
  const apex = 'https://wavlake.com/feed/56e3cc4c-101a-4fc9-ad37-db1be1627c97';
  assert.equal(movedFeedUrl({ originalUrl: www, guid: SPLINTERS_GUID }, { finalUrl: apex, selfUrl: SPLINTERS_OLD, podcastGuid: SPLINTERS_GUID }), null);
});

test('null when the guid differs, or the row or the feed has none', () => {
  const parsed = { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID };
  assert.equal(movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: 'another-guid' }, parsed), null);
  assert.equal(movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: null }, parsed), null);
  assert.equal(movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID }, { ...parsed, podcastGuid: null }), null);
});

test('null when the self link differs from the final URL, or is missing', () => {
  const row = { originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID };
  assert.equal(movedFeedUrl(row, { finalUrl: SPLINTERS_NEW, selfUrl: 'https://feeds.wavlake.com/v1/album/other', podcastGuid: SPLINTERS_GUID }), null);
  assert.equal(movedFeedUrl(row, { finalUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID }), null);
});

test('null when either URL is not on wavlake.com (dot-boundary)', () => {
  const evil = 'https://feeds.wavlake.com.evil.net/v1/album/x';
  assert.equal(movedFeedUrl({ originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID }, { finalUrl: evil, selfUrl: evil, podcastGuid: SPLINTERS_GUID }), null);
  assert.equal(
    movedFeedUrl({ originalUrl: 'https://example.com/feed.xml', guid: SPLINTERS_GUID }, { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID }),
    null
  );
});

test('null when the final URL is the stored one (no redirect)', () => {
  assert.equal(
    movedFeedUrl({ originalUrl: SPLINTERS_NEW, guid: SPLINTERS_GUID }, { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID }),
    null
  );
});

test('parseAtomSelfLink reads the channel self link, in any attribute order, and not an item link', () => {
  const xml = `<rss xmlns:atom="http://www.w3.org/2005/Atom"><channel>
    <item><atom:link rel="self" href="https://item.example/x"/></item>
    <atom:link type="application/rss+xml" href="${SPLINTERS_NEW}" rel="self"/>
  </channel></rss>`;
  assert.equal(parseAtomSelfLink(xml), SPLINTERS_NEW);
  assert.equal(parseAtomSelfLink('<rss><channel><atom:link rel="hub" href="https://hub.example"/></channel></rss>'), null);
  assert.equal(parseAtomSelfLink(`<rss><channel><atom:link rel='self' href='https://a.example/f?x=1&amp;y=2'/></channel></rss>`), 'https://a.example/f?x=1&y=2');
});

// ── reportMovedFeed: what the reparse routes call. It reads and logs; it never writes. ──

import { reportMovedFeed } from './moved-feed-url';

function stubDb(heldBy: string | null) {
  const calls: string[] = [];
  const db = {
    feed: {
      findUnique: async (args: { where: { originalUrl: string } }) => {
        calls.push(`findUnique ${args.where.originalUrl}`);
        return heldBy ? { id: heldBy } : null;
      },
      update: async () => {
        calls.push('update');
        throw new Error('reportMovedFeed must not write');
      },
    },
  };
  return { db, calls };
}

const parsedMove = { finalUrl: SPLINTERS_NEW, selfUrl: SPLINTERS_NEW, podcastGuid: SPLINTERS_GUID };

test('reportMovedFeed reports a move, and writes nothing', async () => {
  const { db, calls } = stubDb(null);
  const out = await reportMovedFeed(db, { id: 'splinters', originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID }, parsedMove);
  assert.deepEqual(out, { to: SPLINTERS_NEW, heldBy: null });
  assert.deepEqual(calls, [`findUnique ${SPLINTERS_NEW}`]);
});

test('reportMovedFeed names a row that already holds the new URL', async () => {
  const { db } = stubDb('other-row');
  const out = await reportMovedFeed(db, { id: 'splinters', originalUrl: SPLINTERS_OLD, guid: SPLINTERS_GUID }, parsedMove);
  assert.deepEqual(out, { to: SPLINTERS_NEW, heldBy: 'other-row' });
});

test('reportMovedFeed asks nothing when there is no move', async () => {
  const { db, calls } = stubDb(null);
  const out = await reportMovedFeed(db, { id: 'x', originalUrl: SPLINTERS_NEW, guid: SPLINTERS_GUID }, parsedMove);
  assert.equal(out, null);
  assert.deepEqual(calls, []);
});

test('both reparse routes report moves, and neither writes originalUrl from it', async () => {
  const { readFileSync } = await import('node:fs');
  for (const f of ['app/api/admin/reparse-feeds/route.ts', 'app/api/admin/feeds/[id]/reparse/route.ts']) {
    const src = readFileSync(new URL(`../../${f}`, import.meta.url), 'utf8');
    assert.match(src, /reportMovedFeed\(prisma, feed, parsedFeed\)/, `${f} must report a moved feed`);
    assert.match(src, /wouldMove/, `${f} must count it in its answer`);
    assert.doesNotMatch(src, /originalUrl: (moved|next|wouldMove)/, `${f} must not store the new URL yet (Chad decides)`);
  }
});
