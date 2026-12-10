// Run: npx tsx --test lib/music-track-parser/outbound-fetch.test.ts
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MusicTrackParser } from './index';

/**
 * GET /api/music-tracks?feedUrl= and GET /api/generate-playlist-rss?feedUrl= are open,
 * and they hand the caller's feed to MusicTrackParser. The feed itself went through
 * `fetchFeed` already; the URLs the feed NAMES did not: its `<podcast:chapters url>`
 * (fetched three times per item) and its podroll `<podcast:remoteItem feedUrl>` went to
 * a bare `fetch`, which follows redirects, checks no address and reads any size. These
 * tests drive the real parser with the platform `fetch` stubbed, so no request leaves
 * the process, and they ask which URLs it was handed.
 */

const PUBLIC = '93.184.215.14'; // an IP literal: no DNS lookup, so checks.sh's blocked DNS does not matter
const FEED_URL = `http://${PUBLIC}/feed.xml`;
const PRIVATE_HOSTS = new Set(['169.254.169.254', '127.0.0.1', '10.0.0.5']);
const BOUNDED = { timeout: 20_000 };

const realFetch = globalThis.fetch;
let requested: { url: string; redirect: string | undefined }[] = [];
let routes: Record<string, () => Response> = {};

/**
 * The platform `fetch`, minus the network. Like the real one, it follows a redirect
 * by itself unless the caller asks for `redirect: 'manual'`.
 */
async function stubFetch(input: unknown, init?: RequestInit): Promise<Response> {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : (input as Request).url;
  // RSSParser.parseAlbumFeed reads the item back from a data: URL; that never leaves the process.
  if (url.startsWith('data:')) return realFetch(url, init);
  requested.push({ url, redirect: init?.redirect });
  const make = routes[url];
  const res = make ? make() : new Response('not found', { status: 404 });
  const location = res.headers.get('location');
  if (init?.redirect !== 'manual' && [301, 302, 303, 307, 308].includes(res.status) && location) {
    return stubFetch(new URL(location, url).href, init);
  }
  return res;
}

const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  requested = [];
  routes = {};
  // Without the Podcast Index pair the parser makes no API call: only the URLs under test are fetched.
  for (const k of ['PODCAST_INDEX_API_KEY', 'PODCAST_INDEX_API_SECRET', 'FEED_FETCH_ALLOW_LOOPBACK']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = stubFetch as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function feedXml({ chaptersUrl, podrollUrl }: { chaptersUrl?: string; podrollUrl?: string }): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0">
  <channel>
    <title>Outbound fetch test</title>
    <podcast:medium>music</podcast:medium>
    ${podrollUrl ? `<podcast:podroll><podcast:remoteItem feedGuid="11111111-2222-3333-4444-555555555555" feedUrl="${podrollUrl}"/></podcast:podroll>` : ''}
    <item>
      <title>Episode 1</title>
      <guid>episode-1</guid>
      <enclosure url="https://${PUBLIC}/episode-1.mp3" type="audio/mpeg" length="1"/>
      ${chaptersUrl ? `<podcast:chapters url="${chaptersUrl}" type="application/json+chapters"/>` : ''}
      <podcast:value type="lightning" method="keysend">
        <podcast:valueRecipient name="Host" type="node" address="02${'a'.repeat(64)}" split="100"/>
        <podcast:valueTimeSplit startTime="0" duration="60" remotePercentage="90">
          <podcast:remoteItem feedGuid="66666666-7777-8888-9999-000000000000" itemGuid="song-1"/>
        </podcast:valueTimeSplit>
      </podcast:value>
    </item>
  </channel>
</rss>`;
}

const chaptersJson = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: '1.2.0',
    chapters: [
      { startTime: 0, title: 'Artist One - Song One' },
      { startTime: 60, title: 'Artist Two - Song Two' },
    ],
    ...extra,
  });

function serveFeed(xml: string) {
  routes[FEED_URL] = () => new Response(xml, { status: 200, headers: { 'content-type': 'application/rss+xml' } });
}

const privateRequests = () => requested.filter((r) => PRIVATE_HOSTS.has(new URL(r.url).hostname));

test('control: chapters on a public address still become tracks', BOUNDED, async () => {
  const chaptersUrl = `http://${PUBLIC}/chapters.json`;
  serveFeed(feedXml({ chaptersUrl }));
  routes[chaptersUrl] = () => new Response(chaptersJson(), { status: 200 });

  const result = await MusicTrackParser.extractMusicTracks(FEED_URL);

  assert.ok(requested.some((r) => r.url === chaptersUrl), 'the chapters file was fetched');
  assert.ok(result.extractionStats.tracksFromChapters > 0, `expected chapter tracks, got ${result.extractionStats.tracksFromChapters}`);
});

test('a chapters URL on a private address is never requested', BOUNDED, async () => {
  serveFeed(feedXml({ chaptersUrl: 'http://169.254.169.254/latest/meta-data/chapters.json' }));

  await MusicTrackParser.extractMusicTracks(FEED_URL);

  assert.deepEqual(privateRequests(), [], 'the parser handed a private chapters URL to fetch');
});

test('a chapters redirect to a loopback address is not followed', BOUNDED, async () => {
  const chaptersUrl = `http://${PUBLIC}/hop.json`;
  serveFeed(feedXml({ chaptersUrl }));
  routes[chaptersUrl] = () =>
    new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:9/chapters.json' } });

  await MusicTrackParser.extractMusicTracks(FEED_URL);

  assert.deepEqual(privateRequests(), [], 'a redirect hop reached a loopback address');
  for (const r of requested.filter((x) => x.url === chaptersUrl)) {
    assert.equal(r.redirect, 'manual', 'the chapters fetch must follow redirects by hand, checking each hop');
  }
});

test('an oversized chapters file is refused, not parsed', BOUNDED, async () => {
  const chaptersUrl = `http://${PUBLIC}/big.json`;
  serveFeed(feedXml({ chaptersUrl }));
  // Valid chapters, padded past the 1 MiB chapters cap.
  routes[chaptersUrl] = () => new Response(chaptersJson({ pad: 'x'.repeat(1536 * 1024) }), { status: 200 });

  const result = await MusicTrackParser.extractMusicTracks(FEED_URL);

  assert.equal(result.extractionStats.tracksFromChapters, 0, 'a chapters file over the cap was read and parsed');
});

test('a podroll feed URL on a private address is never requested', BOUNDED, async () => {
  serveFeed(feedXml({ podrollUrl: 'http://10.0.0.5/feed.xml' }));

  const result = await MusicTrackParser.extractMusicTracks(FEED_URL);

  assert.deepEqual(privateRequests(), [], 'the parser handed a private podroll URL to fetch');
  // The related feed is still listed, with no title: only the fetch is refused.
  assert.equal(result.relatedFeeds.length, 1);
});

test('no file of the parser calls a bare fetch', () => {
  const dir = join(process.cwd(), 'lib/music-track-parser');
  const bare = /(^|[^\w.])fetch\(/;
  const offenders = readdirSync(dir)
    .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
    .flatMap((f) =>
      readFileSync(join(dir, f), 'utf8')
        .split('\n')
        .map((line, i) => ({ where: `lib/music-track-parser/${f}:${i + 1}`, line }))
        .filter(({ line }) => !/^\s*(\/\/|\*)/.test(line) && bare.test(line))
        .map(({ where }) => where)
    );
  assert.deepEqual(
    offenders,
    [],
    'Every URL the parser fetches comes from a caller or a feed: use fetchFeed (lib/feed-fetch.ts) or ' +
      'fetchChaptersJson (./chapters-fetch.ts), never a bare fetch.'
  );
});

test('the two open GET routes that reach the parser pass a rate limiter', () => {
  for (const [route, label] of [
    ['app/api/music-tracks/route.ts', 'music-tracks'],
    ['app/api/generate-playlist-rss/route.ts', 'generate-playlist-rss'],
  ]) {
    const src = readFileSync(join(process.cwd(), route), 'utf8');
    const get = src.slice(src.indexOf('export async function GET('), src.indexOf('export async function POST('));
    assert.match(get, new RegExp(`enforceRateLimit\\(limiter, request\\.headers, '${label}'\\)`), `${route}: GET has no rate limiter`);
  }
  // The POST of the RSS route starts the same fetches unless `fast`: the same limiter, or
  // a caller steps around the GET's limit.
  const rss = readFileSync(join(process.cwd(), 'app/api/generate-playlist-rss/route.ts'), 'utf8');
  const post = rss.slice(rss.indexOf('export async function POST('));
  assert.match(post, /if \(!fast\) \{\s*const limited = enforceRateLimit\(limiter, request\.headers, 'generate-playlist-rss'\);/);
});
