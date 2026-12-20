import { test, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';

// publisher-detector reads the pair at module load, so it is set before the dynamic import.
process.env.PODCAST_INDEX_API_KEY = 'test';
process.env.PODCAST_INDEX_API_SECRET = 'test';

const ALBUM_GUID = '1503fb58-5139-5556-8a9b-2c92858510f3';
const PUBLISHER_GUID = '3cb91406-b0fb-4baa-8c0d-f4eccf967fde';
const ALBUM_URL = 'https://feeds.example.com/album.xml';
const PUBLISHER_URL = 'https://feeds.example.com/publisher.xml';
const NEW_ALBUM_URL = 'https://feeds.example.com/new-album.xml';

const channel = (inner: string) =>
  `<?xml version="1.0"?><rss version="2.0"><channel><title>Feed title</title>${inner}</channel></rss>`;
const ITEM = '<item><title>One</title><guid>t1</guid></item>';
const ALBUM_REF = `<podcast:remoteItem feedGuid="${ALBUM_GUID}" feedUrl="${ALBUM_URL}" medium="music"/>`;
const ALBUM_XML = channel(`<podcast:medium>music</podcast:medium>${ITEM}${ITEM}`);
const PUBLISHER_XML = channel(`<podcast:medium>publisher</podcast:medium>${ALBUM_REF}`);

type Discovery = typeof import('./publisher-discovery');
let discovery: Discovery;
let feedDiscovery: typeof import('./feed-discovery');
let db: any;
const bodies = new Map<string, string>();
let created: Array<Record<string, unknown>> = [];
const realFetch = globalThis.fetch;

before(async () => {
  discovery = await import('./publisher-discovery');
  feedDiscovery = await import('./feed-discovery');
  db = (await import('./prisma')).prisma;
  Object.defineProperty(db, 'feed', {
    configurable: true,
    value: {
      findFirst: async () => null,
      findMany: async () => [
        { id: 'new-album', title: 'New Album', originalUrl: NEW_ALBUM_URL, publisherId: null, artist: 'Let Em Riot' },
      ],
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return data;
      },
      update: async () => ({}),
      updateMany: async () => ({ count: 0 }),
    },
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith('https://api.podcastindex.org/')) {
      // What Podcast Index answers for an artist whose biggest feed is an album.
      return Response.json({
        feeds: [{ title: 'Graffiti', author: 'Let Em Riot', url: ALBUM_URL, podcastGuid: ALBUM_GUID, episodeCount: 10, medium: 'music' }],
      });
    }
    const body = bodies.get(url);
    if (body === undefined) throw new Error(`unexpected request: ${url}`);
    return new Response(body);
  }) as typeof fetch;
});

beforeEach(() => {
  created = [];
  bodies.clear();
});

after(() => {
  globalThis.fetch = realFetch;
});

const store = (xml: string) => {
  bodies.set(PUBLISHER_URL, xml);
  return discovery.discoverAndStorePublisher({ feedGuid: PUBLISHER_GUID, feedUrl: PUBLISHER_URL });
};

test('a publisher feed is stored as a publisher', async () => {
  assert.equal(await store(PUBLISHER_XML), true);
  assert.equal(created.length, 1);
  assert.equal(created[0].type, 'publisher');
  assert.equal(created[0].id, PUBLISHER_GUID);
});

test('a feed with no medium, no items and album references is a publisher', async () => {
  assert.equal(await store(channel(ALBUM_REF)), true);
});

test('a publisher feed that declares medium music is still a publisher when it only lists albums', async () => {
  assert.equal(await store(channel(`<podcast:medium>music</podcast:medium>${ALBUM_REF}`)), true);
});

for (const [name, xml] of [
  ['an album', ALBUM_XML],
  ['an album with no medium', channel(ITEM)],
  ['an album whose items reference other feeds', channel(`<item><title>One</title>${ALBUM_REF}</item>`)],
  ['a musicL playlist', channel(`<podcast:medium>musicL</podcast:medium>${ALBUM_REF}`)],
  ['an empty feed', channel('<podcast:medium>music</podcast:medium>')],
] as const) {
  test(`${name} is never stored as a publisher`, async () => {
    assert.equal(await store(xml), false);
    assert.deepEqual(created, []);
  });
}

test('the Podcast Index search of a new album does not turn another album into its publisher', async () => {
  bodies.set(NEW_ALBUM_URL, ALBUM_XML);
  bodies.set(ALBUM_URL, ALBUM_XML);
  const result = await feedDiscovery.discoverAndParsePublishers(['new-album']);
  assert.deepEqual(created, []);
  assert.equal(result.discovered, 0);
});
