/**
 * Nightly Step 4 (`POST /api/playlist/parse-feeds`), called as the route: it reads no publisher
 * feed, and it starts no feed after its time budget. `prisma` and `fetch` are stubbed: nothing
 * leaves the process and no database is used.
 *
 *   npm run test:one -- lib/feeds/unparsed-feeds.test.ts
 */
import { test, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { UNPARSED_FEEDS_BUDGET_MS } from './unparsed-feeds';

process.env.PODCAST_INDEX_API_KEY = 'test';
process.env.PODCAST_INDEX_API_SECRET = 'test';
process.env.DATABASE_URL ||= 'postgresql://nobody@127.0.0.1:1/none';

type Row = { id: string; type: string; status: string; title: string; originalUrl: string };
const row = (id: string, type = 'album'): Row => ({
  id, type, status: 'active', title: id, originalUrl: `https://feeds.example-label.com/${id}.xml`,
});

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
  mock.restoreAll();
});

/** Calls the route over `rows` (all without tracks); every feed read takes `readMs` and answers 404. */
async function callStep4(rows: Row[], readMs = 0) {
  const { prisma } = await import('@/lib/prisma');
  const { POST } = await import('@/app/api/playlist/parse-feeds/route');
  let now = 1_000_000;
  mock.method(Date, 'now', () => now);
  mock.method(console, 'warn', () => {});
  mock.method(console, 'error', () => {});
  mock.method(console, 'log', () => {});
  const realFindMany = prisma.feed.findMany;
  // The two conditions that a row of this test can fail; every row here is without tracks.
  (prisma.feed as any).findMany = async ({ where, take }: any) => {
    assert.deepEqual(where.Track, { none: {} });
    return rows.filter((r) => r.status === where.status && (!where.type || r.type !== where.type.not)).slice(0, take);
  };
  const read: string[] = [];
  const noTimeout: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    if (!init?.signal) noTimeout.push(url.pathname);
    read.push(url.pathname);
    now += readMs;
    if (url.pathname.endsWith('/podcasts/byguid')) {
      return Response.json({ status: 'true', feed: { id: 7, url: 'https://feeds.example-label.com/pi.xml' } });
    }
    return new Response('', { status: 404 });
  }) as typeof fetch;
  try {
    const res = await POST(new Request('http://127.0.0.1/api/playlist/parse-feeds', { method: 'POST' }));
    assert.equal(res.status, 200);
    return { read, noTimeout, body: await res.json() };
  } finally {
    (prisma.feed as any).findMany = realFindMany;
  }
}

test('Step 4 reads an album with no tracks and no publisher feed', async () => {
  const { read, body } = await callStep4([row('pub1', 'publisher'), row('album1'), row('pub2', 'publisher')]);
  assert.deepEqual([...new Set(read)], ['/album1.xml'], 'a publisher never has tracks, so it is not an unparsed feed');
  assert.equal(body.total, 1);
  assert.equal(body.remaining, 0);
});

test('Step 4 starts no feed after its budget, and says how many are left', async () => {
  const readMs = UNPARSED_FEEDS_BUDGET_MS / 2;
  const { read, body } = await callStep4(['a1', 'a2', 'a3', 'a4', 'a5'].map((id) => row(id)), readMs);
  assert.deepEqual([...new Set(read)], ['/a1.xml', '/a2.xml']);
  assert.equal(body.remaining, 3);
});

test('each read of a pass has a timeout, or one silent host holds the pass past its budget', async () => {
  // An id longer than 10 characters is looked up in Podcast Index first.
  const { read, noTimeout } = await callStep4([row('a-long-feed-guid')]);
  assert.deepEqual(read.map((p) => p.split('/').pop()), ['byguid', 'byfeedid', 'pi.xml']);
  assert.deepEqual(noTimeout, []);
});

test('the admin "Parse Missing Tracks" uses the same query', () => {
  const src = readFileSync(join(__dirname, '..', '..', 'app/api/playlist/parse-feeds-stream/route.ts'), 'utf8');
  assert.match(src, /where: UNPARSED_FEEDS_WHERE,/);
});
