import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { setCatalogHostLoaderForTests } from './proxy-host-allowlist';
import { SANDBOX_CSP } from './proxy-safe-response';

/**
 * The routes that serve a body this app did not write, end to end through the
 * real handlers: /api/fetch-rss, /api/podcastindex, /api/proxy-image,
 * /api/proxy-audio and /api/placeholder-image. Each answer must carry the
 * safety headers of lib/proxy-safe-response.ts and a Content-Type the route
 * chose. `fetch` is stubbed; safeFetch reads the global at call time and
 * isSafePublicUrl does no DNS, so nothing leaves the process.
 *
 *   npx tsx --test lib/proxy-safe-routes.test.ts
 */

const HOST = 'media.example-artist.com';
setCatalogHostLoaderForTests(async () => new Set([HOST]));

const realFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = realFetch;
  setCatalogHostLoaderForTests(null);
});

type Stub = (url: string, init?: RequestInit) => Response | Promise<Response>;
function stubFetch(fn: Stub) {
  const seen: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    seen.push(url);
    return fn(url, init);
  }) as typeof fetch;
  return seen;
}

function assertDownloadSafety(res: Response, what: string) {
  assert.equal(res.headers.get('content-security-policy'), SANDBOX_CSP, `${what}: sandbox CSP`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${what}: nosniff`);
  assert.equal(res.headers.get('content-disposition'), 'attachment', `${what}: attachment`);
}

function assertMediaSafety(res: Response, what: string) {
  assert.equal(res.headers.get('content-security-policy'), SANDBOX_CSP, `${what}: sandbox CSP`);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff', `${what}: nosniff`);
}

const req = (path: string, headers: Record<string, string> = {}) =>
  new NextRequest(`http://localhost:3000${path}`, { headers });

// A feed body with a script element in it. The route must hand it back
// byte for byte (its callers parse it), but never as something a browser runs.
const FEED_WITH_SCRIPT =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<rss version="2.0"><channel><title>Feed</title>' +
  '<script>void 0</script>' +
  '<item><title>Song</title><enclosure url="https://media.example-artist.com/a.mp3" type="audio/mpeg"/></item>' +
  '</channel></rss>';

// ---------------------------------------------------------------------------
// /api/fetch-rss
// ---------------------------------------------------------------------------

test('fetch-rss: a fetched feed comes back unchanged as text/plain with the safety headers, fresh and cached', async () => {
  const { GET } = await import('../app/api/fetch-rss/route');
  const seen = stubFetch(() => new Response(FEED_WITH_SCRIPT, { status: 200, headers: { 'content-type': 'application/xml' } }));
  const path = `/api/fetch-rss?url=${encodeURIComponent(`https://${HOST}/feeds/one.xml`)}`;

  const fresh = await GET(req(path));
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-cache'), 'MISS');
  assert.equal(fresh.headers.get('content-type'), 'text/plain; charset=utf-8');
  assertDownloadSafety(fresh, 'fresh');
  assert.equal(await fresh.text(), FEED_WITH_SCRIPT, 'callers parse the body: it must not change');

  const cached = await GET(req(path));
  assert.equal(cached.headers.get('x-cache'), 'HIT');
  assert.equal(cached.headers.get('content-type'), 'text/plain; charset=utf-8');
  assertDownloadSafety(cached, 'cache hit');
  assert.equal(await cached.text(), FEED_WITH_SCRIPT);
  assert.equal(seen.length, 1, 'the second answer came from the cache');
});

test('fetch-rss: the error and refusal answers carry the safety headers too', async () => {
  const { GET } = await import('../app/api/fetch-rss/route');
  stubFetch(() => new Response('<html>nope</html>', { status: 404, headers: { 'content-type': 'text/html' } }));

  const failed = await GET(req(`/api/fetch-rss?url=${encodeURIComponent(`https://${HOST}/feeds/missing.xml`)}`));
  assert.equal(failed.status, 500);
  assertDownloadSafety(failed, 'upstream 404');
  assert.doesNotMatch(await failed.text(), /<html>/, 'an upstream error page is never passed on');

  const noUrl = await GET(req('/api/fetch-rss'));
  assert.equal(noUrl.status, 400);
  assertDownloadSafety(noUrl, 'no url');
});

test('fetch-rss: a browser navigation is refused; fetch() and server calls are not', async () => {
  const { GET } = await import('../app/api/fetch-rss/route');
  const seen = stubFetch(() => new Response(FEED_WITH_SCRIPT, { status: 200, headers: { 'content-type': 'application/xml' } }));
  const path = `/api/fetch-rss?url=${encodeURIComponent(`https://${HOST}/feeds/nav.xml`)}`;

  const nav = await GET(req(path, { 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' }));
  assert.equal(nav.status, 403);
  assertDownloadSafety(nav, 'navigation');
  assert.match(nav.headers.get('vary') ?? '', /sec-fetch-mode/i);
  assert.equal(seen.length, 0, 'a refused navigation fetches nothing');

  const browserFetch = await GET(req(path, { 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty' }));
  assert.equal(browserFetch.status, 200);
  assert.match(browserFetch.headers.get('vary') ?? '', /sec-fetch-mode/i, 'a cached 200 must not answer a navigation');
  assert.equal(await browserFetch.text(), FEED_WITH_SCRIPT);
});

// ---------------------------------------------------------------------------
// /api/podcastindex
// ---------------------------------------------------------------------------

test('podcastindex: the direct-feed fallback passes the feed on as text/plain with the safety headers', async () => {
  const { GET } = await import('../app/api/podcastindex/route');
  // With Podcast Index keys set, the API answers 500 here and the route falls
  // back; without them it falls back at once. Both end on the direct fetch.
  stubFetch(url =>
    url.startsWith('https://api.podcastindex.org/')
      ? new Response('{}', { status: 500 })
      : new Response(FEED_WITH_SCRIPT, { status: 200, headers: { 'content-type': 'application/xml' } })
  );

  const res = await GET(req(`/api/podcastindex?feedUrl=${encodeURIComponent(`https://${HOST}/feeds/pi.xml`)}`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assertDownloadSafety(res, 'fallback');
  assert.equal(await res.text(), FEED_WITH_SCRIPT, 'resolve-music-track and the parser read the text: it must not change');

  const bad = await GET(req('/api/podcastindex'));
  assert.equal(bad.status, 400);
  assertDownloadSafety(bad, 'no parameter');
});

// ---------------------------------------------------------------------------
// /api/proxy-image
// ---------------------------------------------------------------------------

const GIF_BYTES = (() => {
  const b = new Uint8Array(64);
  b.set([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]); // GIF89a 1x1
  return b;
})();
const AVIF_BYTES = (() => {
  const b = new Uint8Array(64);
  b.set([0, 0, 0, 0x1c, ...Buffer.from('ftypavif')]);
  return b;
})();
const HTML_BYTES = new TextEncoder().encode('<!DOCTYPE html><html><body><script>void 0</script></body></html>');

async function image(path: string, body: Uint8Array<ArrayBuffer>, contentType: string) {
  const { GET } = await import('../app/api/proxy-image/route');
  stubFetch(() => new Response(body, { status: 200, headers: { 'content-type': contentType } }));
  return GET(req(`/api/proxy-image?url=${encodeURIComponent(`https://${HOST}${path}`)}`, { 'sec-fetch-dest': 'image' }));
}

test('proxy-image: two types joined by a comma, with an HTML body, get the placeholder', async () => {
  const res = await image('/art/joined', HTML_BYTES, 'image/png, text/html');
  assert.equal(res.headers.get('x-image-placeholder'), 'true');
  assert.equal(res.headers.get('content-type'), 'image/png');
  assertMediaSafety(res, 'placeholder');
});

test('proxy-image: an HTML body under a plain image type gets the placeholder', async () => {
  const res = await image('/art/html.png', HTML_BYTES, 'image/png');
  assert.equal(res.headers.get('x-image-placeholder'), 'true');
  assertMediaSafety(res, 'placeholder');
});

test('proxy-image: an XML-suffixed image type gets the placeholder', async () => {
  const res = await image('/art/xmlish', HTML_BYTES, 'image/foo+xml');
  assert.equal(res.headers.get('x-image-placeholder'), 'true');
});

test('proxy-image: a GIF stays image/gif, fresh and from the cache, with the safety headers', async () => {
  const fresh = await image('/art/cover.gif', GIF_BYTES, 'image/gif');
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers.get('x-image-placeholder'), null);
  assert.equal(fresh.headers.get('content-type'), 'image/gif');
  assert.equal(fresh.headers.get('x-cache'), 'MISS');
  assertMediaSafety(fresh, 'fresh image');

  const cached = await image('/art/cover.gif', GIF_BYTES, 'image/gif');
  assert.equal(cached.headers.get('x-cache'), 'HIT');
  assert.equal(cached.headers.get('content-type'), 'image/gif');
  assertMediaSafety(cached, 'cached image');
});

test('proxy-image: a real GIF behind a wrong header goes out as image/gif, not as the header', async () => {
  const res = await image('/art/mislabelled.gif', GIF_BYTES, 'image/png, text/html');
  assert.equal(res.headers.get('x-image-placeholder'), null);
  assert.equal(res.headers.get('content-type'), 'image/gif');
});

test('proxy-image: an AVIF still passes', async () => {
  const res = await image('/art/cover.avif', AVIF_BYTES, 'image/avif');
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-image-placeholder'), null);
  assert.equal(res.headers.get('content-type'), 'image/avif');
  assertMediaSafety(res, 'avif');
});

// ---------------------------------------------------------------------------
// /api/proxy-audio
// ---------------------------------------------------------------------------

async function audio(path: string, init: { status?: number; contentType?: string; range?: string; contentRange?: string }) {
  const { GET } = await import('../app/api/proxy-audio/route');
  stubFetch(() => {
    const headers: Record<string, string> = {};
    if (init.contentType !== undefined) headers['content-type'] = init.contentType;
    if (init.contentRange) headers['content-range'] = init.contentRange;
    // A Uint8Array body: a string body would make Response add text/plain itself.
    return new Response(new Uint8Array([0xff, 0xfb, 0x90, 0x00]), { status: init.status ?? 200, headers });
  });
  const headers: Record<string, string> = {};
  if (init.range) headers.range = init.range;
  return GET(req(`/api/proxy-audio?url=${encodeURIComponent(`https://${HOST}${path}`)}`, headers));
}

test('proxy-audio: an audio type with a second type after a comma is refused', async () => {
  const res = await audio('/a/joined.mp3', { contentType: 'audio/mpeg, text/html' });
  assert.equal(res.status, 415);
  assertMediaSafety(res, '415');
});

test('proxy-audio: an XML-suffixed audio type is refused', async () => {
  const res = await audio('/a/xmlish.mp3', { contentType: 'audio/foo+xml' });
  assert.equal(res.status, 415);
});

test('proxy-audio: the answer carries one bare essence, never the upstream string', async () => {
  const res = await audio('/a/song.mp3', { contentType: 'Audio/MPEG; charset=binary' });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
  assertMediaSafety(res, 'audio');
  assert.equal(res.headers.get('access-control-allow-origin'), '*', 'the audio element still needs the wildcard');
});

test('proxy-audio: no upstream type is still sent as audio/mpeg', async () => {
  const res = await audio('/a/untyped', {});
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/mpeg');
});

test('proxy-audio: a Range request keeps 206 and Content-Range', async () => {
  const res = await audio('/a/clip.mp4', {
    status: 206,
    contentType: 'video/mp4',
    range: 'bytes=0-3',
    contentRange: 'bytes 0-3/1000',
  });
  assert.equal(res.status, 206);
  assert.equal(res.headers.get('content-type'), 'video/mp4');
  assert.equal(res.headers.get('content-range'), 'bytes 0-3/1000');
  assertMediaSafety(res, '206');
});

// ---------------------------------------------------------------------------
// /api/placeholder-image
// ---------------------------------------------------------------------------

test('placeholder-image: query text is escaped into the SVG, and the SVG carries the safety headers', async () => {
  const { GET } = await import('../app/api/placeholder-image/route');
  const title = 'a<b>c</b>&"\'';
  const artist = '<x/>';
  const res = await GET(req(`/api/placeholder-image?title=${encodeURIComponent(title)}&artist=${encodeURIComponent(artist)}`));
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'image/svg+xml', 'an <img> still gets an SVG');
  assertDownloadSafety(res, 'svg');

  const svg = await res.text();
  assert.doesNotMatch(svg, /<b>|<\/b>|<x\/>/, 'no query text reaches the SVG as markup');
  assert.match(svg, /a&lt;b&gt;c&lt;\/b&gt;&amp;&quot;&apos;/);
  assert.match(svg, /&lt;x\/&gt;/);
});

test('placeholder-image: a plain title renders as before', async () => {
  const { GET } = await import('../app/api/placeholder-image/route');
  const res = await GET(req('/api/placeholder-image?title=Into%20The%20Doerfelverse&artist=The%20Doerfels'));
  const svg = await res.text();
  assert.match(svg, />IT</, 'initials');
  assert.match(svg, />Into The Doerfelv\.\.\.</, 'title cut at 20 characters');
  assert.match(svg, />The Doerfels</);
});
