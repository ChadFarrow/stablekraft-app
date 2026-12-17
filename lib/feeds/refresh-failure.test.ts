// Run: npx tsx --test lib/feeds/refresh-failure.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isWavlakeRefusalFor, recordRefreshFailure, refreshFailureData } from './refresh-failure';

test('a failed refresh of a feed with tracks records the error and leaves the feed visible', () => {
  const data = refreshFailureData('HTTP 429 Too Many Requests', true);
  assert.equal(data.lastError, 'HTTP 429 Too Many Requests');
  assert.ok(data.lastFetched instanceof Date);
  assert.equal('status' in data, false);
});

test('a failed refresh of a feed with no tracks marks it error, as before', () => {
  const data = refreshFailureData('Unable to parse XML.', false);
  assert.equal(data.status, 'error');
  assert.equal(data.lastError, 'Unable to parse XML.');
});

function recordingDb(trackCount: number) {
  const writes: Array<{ where: unknown; data: Record<string, unknown> }> = [];
  let counted = 0;
  const db = {
    track: {
      count: async (args: { where: { feedId: string } }) => {
        assert.deepEqual(args.where, { feedId: 'feed-1' });
        counted++;
        return trackCount;
      },
    },
    feed: {
      update: async (args: { where: unknown; data: Record<string, unknown> }) => {
        writes.push(args);
        return {};
      },
    },
  };
  return { db: db as any, writes, counted: () => counted };
}

test('recordRefreshFailure counts the tracks of THAT feed and writes the matching shape', async () => {
  const withTracks = recordingDb(12);
  assert.equal(await recordRefreshFailure(withTracks.db, 'feed-1', 'Failed to parse RSS feed: HTTP 404 Not Found'), 'kept');
  const without = recordingDb(0);
  assert.equal(await recordRefreshFailure(without.db, 'feed-1', 'Failed to parse RSS feed: HTTP 404 Not Found'), 'hidden');
  assert.deepEqual(withTracks.writes[0].where, { id: 'feed-1' });
  assert.equal('status' in withTracks.writes[0].data, false);
  assert.equal(without.writes[0].data.status, 'error');
});

const WAVLAKE_URL = 'https://wavlake.com/feed/artist/82a5dd44-8338-4764-ac86-2c243e43779e';

test('a Wavlake 429 or 503 writes NOTHING, with or without tracks: Wavlake refused, the feed is as it was', async () => {
  for (const msg of [
    'Failed to parse RSS feed: HTTP 429 Too Many Requests',
    'HTTP 429',
    'Failed to parse RSS feed: HTTP 503 Service Unavailable',
    'Too Many Requests (StableKraft Wavlake gate: queue full)',
  ]) {
    for (const tracks of [0, 5]) {
      const r = recordingDb(tracks);
      assert.equal(await recordRefreshFailure(r.db, 'feed-1', msg, { url: WAVLAKE_URL }), 'none', msg);
      assert.equal(r.writes.length, 0, `${msg}: no write, so lastFetched does not move`);
    }
  }
});

test("another host's 429 or 503 is recorded and never hides: the row moves to the back of every queue", async () => {
  // 2026-12-17 review: with "any 429/503 writes nothing", one row on a host that always answers
  // 503 kept its lastFetched and stopped nightly Step 5 at that row every night.
  for (const url of ['https://example.com/publisher.xml', 'https://wavlake.com.evil.example/feed', undefined, null]) {
    for (const msg of ['Failed to parse RSS feed: HTTP 429 Too Many Requests', 'HTTP 503 Service Unavailable']) {
      const r = recordingDb(0);
      assert.equal(await recordRefreshFailure(r.db, 'feed-1', msg, { url }), 'kept', `${url}: ${msg}`);
      assert.equal(r.writes.length, 1);
      assert.equal('status' in r.writes[0].data, false, 'never hidden');
      assert.ok(r.writes[0].data.lastFetched instanceof Date, 'the row moves back');
    }
  }
});

test('isWavlakeRefusalFor: a 429/503 text AND a Wavlake URL', () => {
  assert.equal(isWavlakeRefusalFor(WAVLAKE_URL, 'HTTP 429 Too Many Requests'), true);
  assert.equal(isWavlakeRefusalFor('https://feeds.wavlake.com/v1/album/naddr1x', 'HTTP 503 Service Unavailable'), true);
  assert.equal(isWavlakeRefusalFor(WAVLAKE_URL, 'HTTP 404 Not Found'), false);
  assert.equal(isWavlakeRefusalFor('https://example.com/f.xml', 'HTTP 429 Too Many Requests'), false);
  assert.equal(isWavlakeRefusalFor('https://example.com/f.xml', 'HTTP 404 Service Unavailable'), false, 'the host writes the status text');
  assert.equal(isWavlakeRefusalFor(null, 'HTTP 429'), false);
  assert.equal(isWavlakeRefusalFor('::not a url', 'HTTP 429'), false);
});

test('every recordRefreshFailure call passes the URL it read, so a Wavlake refusal is known by its host', () => {
  const sites = [
    'app/api/admin/reparse-feeds/route.ts',
    'app/api/admin/refresh-all-feeds/route.ts',
    'app/api/feeds/refresh-by-url/route.ts',
    'app/api/admin/feeds/[id]/reparse/route.ts',
    'app/api/feeds/[id]/refresh/route.ts',
    'lib/publisher-discovery.ts',
  ];
  for (const p of sites) {
    const calls = readFileSync(join(process.cwd(), p), 'utf8').match(/recordRefreshFailure\([^;]*?\);/gs) || [];
    assert.ok(calls.length > 0, p);
    for (const c of calls) assert.match(c, /\burl: /, `${p}: ${c.slice(0, 120)}`);
  }
});

test('a timeout, a dropped connection or any 5xx never hides a row with no tracks (a revived publisher)', async () => {
  for (const msg of [
    'Failed to parse RSS feed: Feed fetch timeout after 30000 ms',
    'Failed to parse RSS feed: HTTP 502 Bad Gateway',
    'Failed to parse RSS feed: HTTP 500 Internal Server Error',
    'read ECONNRESET',
    'connect ECONNREFUSED 1.2.3.4:443',
  ]) {
    const r = recordingDb(0);
    assert.equal(await recordRefreshFailure(r.db, 'feed-1', msg), 'kept', msg);
    assert.equal('status' in r.writes[0].data, false, msg);
    assert.equal(r.writes[0].data.lastError, msg);
  }
});

test('a real feed failure on a row with no tracks still hides it, as before', async () => {
  for (const msg of ['Failed to parse RSS feed: Unable to parse XML.', 'Failed to parse RSS feed: HTTP 410 Gone']) {
    const r = recordingDb(0);
    assert.equal(await recordRefreshFailure(r.db, 'feed-1', msg), 'hidden', msg);
  }
});

test('recordRefusal: the re-read records the feed of its third refused call, and never hides it', async () => {
  const r = recordingDb(0);
  assert.equal(await recordRefreshFailure(r.db, 'feed-1', 'Failed to parse RSS feed: HTTP 429 Too Many Requests', { keepStatus: true, recordRefusal: true, url: WAVLAKE_URL }), 'kept');
  assert.equal(r.writes.length, 1);
  assert.equal('status' in r.writes[0].data, false);
  assert.ok(r.writes[0].data.lastFetched instanceof Date, 'moves the cursor past a feed Wavlake always refuses');
});

test('recordRefreshFailure with keepStatus records the error and never hides the row (the weekly Wavlake re-read)', async () => {
  const writes: Array<Record<string, unknown>> = [];
  const db = {
    track: { count: async () => { throw new Error('keepStatus must not need a track count'); } },
    feed: { update: async (args: { data: Record<string, unknown> }) => { writes.push(args.data); return {}; } },
  };
  await recordRefreshFailure(db as any, 'publisher-1', 'Failed to parse RSS feed: Unable to parse XML.', { keepStatus: true });
  assert.equal(writes.length, 1);
  assert.equal('status' in writes[0], false, 'a publisher has no tracks; the old rule would hide it');
  assert.equal(writes[0].lastError, 'Failed to parse RSS feed: Unable to parse XML.');
  assert.ok(writes[0].lastFetched instanceof Date, 'lastFetched is the cursor: a failure is one attempt');
});

// ---- every refresh path goes through it ---------------------------------------------------

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');

// What `status: 'error'` beside a `lastError` write looks like. It hides the feed from
// every listing (albums-fast, search, publishers all filter status 'active').
const HIDING_WRITE = /status: 'error',\s*\n\s*lastError/;

test('every path that refreshes an existing feed records a failure through recordRefreshFailure', () => {
  // Found by surveying every `status: 'error'` write (2026-10-18). The nightly reparse
  // marked ~2,000 Wavlake feeds error on every run — the host refused the burst — and the
  // recovery step that sets them back sometimes ran before the reparse finished, so about
  // half the catalog stayed hidden until the next night.
  const paths = [
    'app/api/admin/reparse-feeds/route.ts', // nightly
    'app/api/admin/refresh-all-feeds/route.ts',
    'app/api/feeds/refresh-by-url/route.ts', // podping
    'app/api/admin/feeds/[id]/reparse/route.ts',
    'app/api/feeds/[id]/refresh/route.ts',
  ];
  for (const p of paths) {
    const src = read(p);
    assert.match(src, /recordRefreshFailure\(prisma, /, p);
    assert.doesNotMatch(src, HIDING_WRITE, `${p}: writes status 'error' itself`);
  }
});

test('nothing else writes status error beside lastError, except a brand-new feed row', () => {
  // POST /api/feeds creates a `feed-error-*` row when the first parse fails; that row has no
  // tracks, so the rule above would mark it error anyway.
  const allowed = new Set(['app/api/feeds/route.ts']);
  const offenders: string[] = [];
  for (const dir of ['app', 'lib']) {
    for (const entry of readdirSync(join(process.cwd(), dir), { recursive: true }) as string[]) {
      const p = `${dir}/${entry}`;
      if (!/\.tsx?$/.test(p) || p.endsWith('.test.ts') || allowed.has(p)) continue;
      if (HIDING_WRITE.test(read(p))) offenders.push(p);
    }
  }
  assert.deepEqual(offenders, []);
});
