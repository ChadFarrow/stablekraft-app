/**
 * npx tsx --test lib/playlist/playlist-leftovers.test.ts
 *
 * The "Smaller" points of #309 that #316 left open, through the real route
 * handlers and the real MusicTrackParser. Only the platform `fetch` is stubbed, and
 * the source feed sits on an IP literal, so no request and no DNS lookup leaves the
 * process.
 */
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { podcastGuidFromUrl } from './musicl-guid';

const FEED_URL = 'http://93.184.215.14/show.xml';
const GUID = '0190f3a2-7b1c-7cde-8f00-123456789abc';
const F = (n: number) => `${String(n).repeat(8)}-2222-5333-8444-555555555555`;

const realFetch = globalThis.fetch;
const savedEnv: Record<string, string | undefined> = {};
let source = '';
let requested: string[] = [];

beforeEach(() => {
  requested = [];
  // Without the Podcast Index pair the parser makes no API call.
  for (const k of ['PODCAST_INDEX_API_KEY', 'PODCAST_INDEX_API_SECRET', 'NEXT_PUBLIC_BASE_URL']) {
    savedEnv[k] = process.env[k];
    delete process.env[k];
  }
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    // RSSParser reads each item back from a data: URL; that never leaves the process.
    if (url.startsWith('data:')) return realFetch(url, init);
    requested.push(url);
    return url === FEED_URL
      ? new Response(source, { status: 200, headers: { 'content-type': 'application/rss+xml' } })
      : new Response('not found', { status: 404 });
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

const split = (start: number, feedGuid: string, itemGuid: string) =>
  `<podcast:valueTimeSplit startTime="${start}" duration="60"><podcast:remoteItem feedGuid="${feedGuid}" itemGuid="${itemGuid}"/></podcast:valueTimeSplit>`;
const value = (...splits: string[]) =>
  `<podcast:value type="lightning" method="keysend">${splits.join('')}</podcast:value>`;
const feed = (channel: string, item: string) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:podcast="https://podcastindex.org/namespace/1.0">
<channel>${channel}<item><title>Episode 1</title><guid>e-1</guid>${item}</item></channel></rss>`;

async function build(body?: unknown) {
  const { GET, POST } = await import('../../app/api/generate-playlist-rss/route');
  const base = 'http://localhost:3000/api/generate-playlist-rss';
  const res = body
    ? await POST(new NextRequest(base, { method: 'POST', body: JSON.stringify(body) }))
    : await GET(new NextRequest(`${base}?feedUrl=${encodeURIComponent(FEED_URL)}`));
  assert.equal(res.status, 200);
  return { ...parse(await res.text()), file: res.headers.get('content-disposition') };
}

function parse(xml: string) {
  assert.equal(XMLValidator.validate(xml), true);
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseTagValue: false,
    isArray: (name) => name === 'podcast:remoteItem',
  });
  return { xml, channel: parser.parse(xml).rss.channel };
}
const songs = (channel: any) => (channel['podcast:remoteItem'] ?? []).map((r: any) => r.itemGuid);

const OTHER_SHOW = `
  <title>Rock &amp; Roll &lt;Live&gt;</title>
  <description>Loud</description>
  <link>https://rock.example/?a=1&amp;b=2</link>
  <itunes:author>Ann "A" O'Neil &amp; Co</itunes:author>
  <itunes:owner><itunes:name>Ann O'Neil</itunes:name><itunes:email>ann@rock.example</itunes:email></itunes:owner>
  <itunes:image href="https://rock.example/cover.jpg?w=1&amp;h=1"/>`;

for (const [name, body] of [
  ['GET', undefined],
  ['POST', { template: 'default', feedUrl: FEED_URL }],
  ['POST fast', { template: 'default', feedUrl: FEED_URL, fast: true }],
] as const) {
  test(`default template, ${name}: the playlist names its own source show, escaped`, async () => {
    source = feed(OTHER_SHOW, value(split(0, F(1), 'song-1')));
    const { xml, channel } = await build(body);
    assert.equal(channel.title, 'Rock & Roll <Live> - Music Playlist');
    assert.match(channel.description, /^A curated playlist of 1 music tracks featured on Rock & Roll <Live>\. /);
    assert.equal(channel['itunes:summary'], 'Music playlist from Rock & Roll <Live>');
    assert.equal(channel.link, 'https://rock.example/?a=1&b=2');
    assert.equal(channel['itunes:author'], `Ann "A" O'Neil & Co`);
    assert.deepEqual(channel['itunes:owner'], { 'itunes:name': `Ann O'Neil`, 'itunes:email': 'ann@rock.example' });
    assert.equal(channel['itunes:image'].href, 'https://rock.example/cover.jpg?w=1&h=1');
    assert.doesNotMatch(xml, /doerfel|example\.com/i);
    assert.deepEqual(songs(channel), ['song-1']);
  });
}

test('default template: Into The Doerfel-Verse keeps its name, with no made-up email', async () => {
  // The channel of the real feed on 2026-12-28: the owner's email element is empty.
  source = feed(
    `<title>Into The Doerfel-Verse</title><link>https://www.doerfelverse.com/</link>
     <image><url>https://www.doerfelverse.com/art/dvep80s.gif</url><title>x</title></image>
     <itunes:owner><itunes:email/><itunes:name>TJ Doerfel</itunes:name></itunes:owner>
     <itunes:author>Sir TJ The Wrathful</itunes:author>`,
    value(split(0, F(1), 'song-1'))
  );
  const { channel, file } = await build();
  assert.equal(file, 'attachment; filename="into-the-doerfel-verse-music-playlist.xml"');
  assert.equal(channel.title, 'Into The Doerfel-Verse - Music Playlist');
  assert.equal(channel.link, 'https://www.doerfelverse.com/');
  assert.equal(channel['itunes:author'], 'Sir TJ The Wrathful');
  assert.deepEqual(channel['itunes:owner'], { 'itunes:name': 'TJ Doerfel' });
  assert.equal(channel['itunes:image'].href, 'https://www.doerfelverse.com/art/dvep80s.gif');
});

test('default template: what the source does not say is left out, and a link that is not http is not copied', async () => {
  source = feed(
    `<title>Bare</title><link>javascript:alert(1)</link><itunes:image href="data:image/png;base64,AA"/>`,
    value(split(0, F(1), 'song-1'))
  );
  const { channel } = await build();
  assert.equal(channel.title, 'Bare - Music Playlist');
  assert.equal(channel.link, FEED_URL);
  for (const tag of ['itunes:author', 'itunes:owner', 'itunes:image']) assert.equal(channel[tag], undefined, tag);
});

test('default template: with no base address set, as in production, the feed names its public address', async () => {
  source = feed('<title>Show</title>', value(split(0, F(1), 'song-1')));
  const self = `https://stablekraft.app/api/generate-playlist-rss?feedUrl=${encodeURIComponent(FEED_URL)}`;
  const first = await build();
  assert.equal(first.channel['atom:link'].href, self);
  assert.equal(first.channel['podcast:guid'], podcastGuidFromUrl(self));
  assert.equal((await build()).channel['podcast:guid'], podcastGuidFromUrl(self));
  assert.doesNotMatch(first.xml, /localhost/);
});

// The second block repeats song-1 at the same time, as a feed does that gives one block per payment method.
const TWO_VALUES =
  value(split(0, F(1), 'song-1'), split(60, F(2), 'song-2')) + value(split(0, F(1), 'song-1'), split(120, F(3), 'song-3'));

test('an item with two <podcast:value> elements: the maker reads the splits of both, a repeated one once', async () => {
  source = feed('<title>Show</title>', TWO_VALUES);
  const { channel } = await build({ template: 'minimal', feedUrl: FEED_URL, fast: true, overrides: { guid: GUID } });
  assert.deepEqual(songs(channel), ['song-1', 'song-2', 'song-3']);
});

test('an item with two <podcast:value> elements: the music track parser reads the splits of both', async () => {
  source = feed('<title>Show</title>', TWO_VALUES);
  const { channel } = await build();
  assert.deepEqual(songs(channel), ['song-1', 'song-2', 'song-3']);
});

test('an item with one <podcast:value>: a song played twice in the episode is still there twice for the maker', async () => {
  source = feed('<title>Show</title>', value(split(0, F(1), 'song-1'), split(60, F(1), 'song-1')));
  const { channel } = await build({ template: 'minimal', feedUrl: FEED_URL, fast: true, overrides: { guid: GUID } });
  assert.deepEqual(songs(channel), ['song-1', 'song-1']);
});

test('POST /api/playlist generate-rss is refused; it never drops the tracks and answers 200', async () => {
  const { POST } = await import('../../app/api/playlist/route');
  const res = await POST(
    new NextRequest('http://localhost:3000/api/playlist', {
      method: 'POST',
      body: JSON.stringify({ action: 'generate-rss', type: 'x', title: 'T', tracks: [{ title: 'a', audioUrl: 'https://a.example/a.mp3' }] }),
    })
  );
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { error: 'Invalid POST action' });
  assert.deepEqual(requested, []);
});

test('the empty hgh-rss feed is gone, and /api/playlist no longer offers or fetches it', async () => {
  assert.equal(existsSync(join(process.cwd(), 'app/api/playlist/hgh-rss')), false);
  const { GET } = await import('../../app/api/playlist/route');
  const get = (query: string) => GET(new NextRequest(`http://localhost:3000/api/playlist${query}`));
  const { playlists } = await (await get('')).json();
  assert.deepEqual(playlists.find((p: any) => p.id === 'hgh').endpoints, { json: '/api/playlist?type=hgh' });
  assert.equal((await get('?type=hgh&format=rss')).status, 404);
  assert.deepEqual(requested, []);
});
