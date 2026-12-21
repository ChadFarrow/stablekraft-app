// Run: npm run test:one -- lib/feeds/publisher-handover.test.ts
import { test, mock, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { applyPublisherHandovers, byHandoverThenAge, PUBLISHER_HANDOVERS, type HandoverDeps } from './publisher-handover';
import { declaredGuidFields } from './declared-guid';
import { isWavlakeFeedUrl } from './reparse-plan';

const GUID = '4d25f0dd-9270-4fb7-8aeb-ddd4a5213585';
const OWN_GUID = '9483051f-7532-493f-b582-950b412f596d';
const WAVLAKE = `https://wavlake.com/feed/artist/${GUID}`;
const NEW = 'https://headstarts.example.com/longy.xml';
const ENTRY = { artist: 'Longy', guid: GUID, feedUrl: NEW };

type Row = Record<string, any> & { id: string; originalUrl: string; guid: string | null };
const rows = (): Row[] => [
  { id: 'longy', type: 'publisher', status: 'active', originalUrl: WAVLAKE, cdnUrl: WAVLAKE, guid: GUID, lastError: null, lastFetched: new Date(0), markedDead: false },
  { id: 'longy-new', type: 'publisher', status: 'error', originalUrl: NEW, cdnUrl: NEW, guid: OWN_GUID, lastError: 'Unique constraint failed', lastFetched: new Date(0), markedDead: false },
  { id: 'album', type: 'album', status: 'active', originalUrl: 'https://wavlake.com/feed/music/a', cdnUrl: null, guid: 'a', publisherId: 'longy' },
];

const feedXml = (guid = GUID, albums = 2) =>
  `<rss><channel><title>Longy - Everything</title><podcast:medium>publisher</podcast:medium><podcast:guid>${guid}</podcast:guid>` +
  '<podcast:remoteItem medium="music" feedGuid="x"/>'.repeat(albums) + '</channel></rss>';

/** A Feed table with the two unique columns, and a transaction that rolls back. */
function table(start: Row[]) {
  const state = { rows: structuredClone(start) };
  const matches = (row: Row, where: Record<string, unknown>) => Object.entries(where).every(([k, v]) => row[k] === v);
  const feed = {
    findUnique: async ({ where }: any) => structuredClone(state.rows.find((r) => matches(r, where)) ?? null),
    updateMany: async ({ where, data }: any) => {
      const hit = state.rows.filter((r) => matches(r, where));
      for (const row of hit) {
        for (const unique of ['originalUrl', 'guid']) {
          if (data[unique] && state.rows.some((r) => r !== row && r[unique] === data[unique])) {
            throw new Error(`Unique constraint failed on the fields: (\`${unique}\`)`);
          }
        }
        Object.assign(row, data);
      }
      return { count: hit.length };
    },
  };
  const db = {
    feed,
    $transaction: async (run: (tx: any) => Promise<unknown>) => {
      const before = structuredClone(state.rows);
      try {
        return await run({ feed });
      } catch (error) {
        state.rows = before;
        throw error;
      }
    },
  };
  return { state, db: db as unknown as HandoverDeps['db'], byId: (id: string) => state.rows.find((r) => r.id === id)! };
}

function deps(db: HandoverDeps['db'], xml: string | Error = feedXml()) {
  const read: string[] = [];
  const value: HandoverDeps = {
    db,
    fetchXml: async (url) => {
      read.push(url);
      if (xml instanceof Error) throw xml;
      return xml;
    },
    countAlbums: (body) => (body.match(/<podcast:remoteItem/g) || []).length,
  };
  return { value, read };
}

afterEach(() => mock.restoreAll());
const quiet = () => mock.method(console, 'warn', () => {});

test('the row that owns the GUID takes the new URL, and the second row keeps the Wavlake list', async () => {
  const log = quiet();
  const t = table(rows());
  assert.deepEqual(await applyPublisherHandovers(deps(t.db).value, [ENTRY]), ['longy']);
  assert.equal(t.byId('longy').originalUrl, NEW);
  assert.equal(t.byId('longy').cdnUrl, NEW);
  assert.equal(t.byId('longy').guid, GUID, 'the GUID, and with it every favorite and Nostr reference, stays');
  assert.equal(t.byId('longy-new').originalUrl, WAVLAKE);
  assert.equal(t.byId('longy-new').guid, OWN_GUID);
  assert.equal(t.byId('longy-new').status, 'active', 'so the nightly reads the Wavlake list again');
  assert.equal(t.byId('longy-new').lastError, null);
  assert.deepEqual(t.byId('album'), rows()[2], 'no album row is touched');
  const lines = log.mock.calls.map((c) => c.arguments.join(' ')).join('\n');
  assert.ok(lines.includes(WAVLAKE) && lines.includes(NEW), 'the log holds the state before');
});

test('the next night does nothing, and asks the host nothing', async () => {
  quiet();
  const t = table(rows());
  await applyPublisherHandovers(deps(t.db).value, [ENTRY]);
  const after = structuredClone(t.state.rows);
  const second = deps(t.db);
  assert.deepEqual(await applyPublisherHandovers(second.value, [ENTRY]), []);
  assert.deepEqual(second.read, []);
  assert.deepEqual(t.state.rows, after);
});

test('nothing moves when the new feed does not answer, names another GUID, or lists no album', async () => {
  quiet();
  for (const xml of [new Error('HTTP 404'), feedXml(OWN_GUID), feedXml(GUID, 0), '<html>not a feed</html>']) {
    const t = table(rows());
    assert.deepEqual(await applyPublisherHandovers(deps(t.db, xml).value, [ENTRY]), []);
    assert.deepEqual(t.state.rows, rows());
  }
});

test('nothing moves when the owner is not on Wavlake, is no publisher, or a row is missing', async () => {
  quiet();
  const [owner, second, album] = rows();
  const elsewhere = { ...owner, originalUrl: 'https://another.example.com/longy.xml' };
  const cases: Row[][] = [
    [elsewhere, second],
    [{ ...owner, type: 'album' }, second],
    [owner, { ...second, type: 'album' }],
    [owner, album],
    [second, album],
  ];
  for (const start of cases) {
    const t = table(start);
    const d = deps(t.db);
    assert.deepEqual(await applyPublisherHandovers(d.value, [ENTRY]), []);
    assert.deepEqual(t.state.rows, start);
    assert.deepEqual(d.read, [], 'no request for a handover that cannot happen');
  }
});

test('a row that changed in between rolls everything back, and the run goes on', async () => {
  quiet();
  const t = table(rows());
  const d = deps(t.db);
  const read = d.value.fetchXml;
  d.value.fetchXml = async (url) => {
    const xml = await read(url);
    t.byId('longy').originalUrl = `${WAVLAKE}?changed`;
    return xml;
  };
  assert.deepEqual(await applyPublisherHandovers(d.value, [ENTRY]), []);
  assert.equal(t.byId('longy').originalUrl, `${WAVLAKE}?changed`);
  assert.equal(t.byId('longy-new').originalUrl, NEW);
  assert.equal(t.byId('longy-new').status, 'error');
});

test('the list: https, never Wavlake, one entry for each GUID, Longy first', () => {
  assert.equal(PUBLISHER_HANDOVERS[0].artist, 'Longy');
  assert.equal(PUBLISHER_HANDOVERS[0].guid, GUID);
  for (const { guid, feedUrl } of PUBLISHER_HANDOVERS) {
    assert.match(guid, /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    assert.equal(new URL(feedUrl).protocol, 'https:');
    assert.equal(isWavlakeFeedUrl(feedUrl), false);
  }
  assert.equal(new Set(PUBLISHER_HANDOVERS.map((h) => h.guid)).size, PUBLISHER_HANDOVERS.length);
});

test('the nightly applies the list before it reads which publishers to parse', () => {
  const source = readFileSync(join(process.cwd(), 'lib/publisher-discovery.ts'), 'utf8');
  const step5 = source.slice(source.indexOf('export async function parseExistingPublishers'));
  const handover = step5.indexOf('applyPublisherHandovers(');
  assert.ok(handover > 0 && handover < step5.indexOf('prisma.feed.findMany('));
});

// --- the GUID of a second publisher feed ---------------------------------------

const lookup = (owner: { id: string } | null) => {
  const asked: any[] = [];
  return { asked, db: { feed: { findFirst: async (args: any) => { asked.push(args); return owner; } } } };
};

test('a publisher feed never takes a GUID that another row holds', async () => {
  quiet();
  const taken = lookup({ id: 'longy' });
  assert.deepEqual(await declaredGuidFields(taken.db, { id: 'longy-new', type: 'publisher' }, GUID), {});
  assert.deepEqual(taken.asked[0].where, { guid: GUID, id: { not: 'longy-new' } });
  assert.deepEqual(await declaredGuidFields(lookup(null).db, { id: 'longy', type: 'publisher' }, GUID), { guid: GUID });
});

test('a feed without a GUID writes none, and an album is written as before', async () => {
  assert.deepEqual(await declaredGuidFields(lookup(null).db, { id: 'x', type: 'publisher' }, undefined), {});
  const album = lookup({ id: 'other' });
  assert.deepEqual(await declaredGuidFields(album.db, { id: 'x', type: 'album' }, GUID), { guid: GUID });
  assert.equal(album.asked.length, 0);
});

test('every reparse that writes a declared GUID goes through the guard', () => {
  for (const file of [
    'app/api/admin/reparse-feeds/route.ts',
    'app/api/admin/feeds/[id]/reparse/route.ts',
    'app/api/admin/refresh-all-feeds/route.ts',
    'app/api/admin/feeds/route.ts',
  ]) {
    const source = readFileSync(join(process.cwd(), file), 'utf8');
    assert.ok(source.includes('await declaredGuidFields('), file);
    assert.ok(!source.includes('{ guid: parsedFeed.podcastGuid }'), file);
  }
});

test('the artist card: the row that follows a handover, then the oldest row, never a host by itself', () => {
  const row = (id: string, originalUrl: string, day: number) => ({ id, originalUrl, createdAt: new Date(Date.UTC(2026, 1, day)) });
  const first = (...list: ReturnType<typeof row>[]) => [...list].sort(byHandoverThenAge)[0].id;
  const wavlake = row('wavlake', WAVLAKE, 11);
  const newer = row('newer', 'https://feeds.example.net/longy.xml', 20);
  const handedOver = row('handed-over', PUBLISHER_HANDOVERS[0].feedUrl, 12);
  assert.equal(first(newer, wavlake), 'wavlake');
  assert.equal(first(newer, wavlake, handedOver), 'handed-over');
  assert.equal(first(handedOver, wavlake), first(wavlake, handedOver));
  assert.match(readFileSync(join(process.cwd(), 'app/api/publishers/route.ts'), 'utf8'), /publisherFeeds\.sort\(byHandoverThenAge\)/);
});
