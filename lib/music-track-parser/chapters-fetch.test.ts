// Run: npx tsx --test lib/music-track-parser/chapters-fetch.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import type { FetchLike } from '../safe-fetch';
import type { LookupAll } from '../feed-fetch';
import { fetchChaptersJson, MAX_CHAPTERS_BYTES } from './chapters-fetch';

/**
 * fetchChaptersJson is the music track parser's one way to read a chapters URL that a
 * caller's feed names. Every case runs on the seams (`fetchImpl`, `lookup`), so no
 * request and no DNS query leaves the process.
 */

const PUBLIC_IP = '93.184.215.14';
const BOUNDED = { timeout: 10_000 };
const GOOD = JSON.stringify({ version: '1.2.0', chapters: [{ startTime: 0, title: 'A - B' }] });

/** A resolver that knows only the names in `table`; anything else does not resolve. */
function stubLookup(table: Record<string, string[]>): LookupAll {
  return async (host) => {
    const a = table[host];
    if (!a) throw Object.assign(new Error(`ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return a;
  };
}

/** A fetch that records each URL it is handed and answers from `routes` (404 otherwise). */
function stubFetch(routes: Record<string, () => Response>): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (u: string) => {
    calls.push(u);
    const make = routes[u];
    return make ? make() : new Response('not found', { status: 404 });
  }) as FetchLike & { calls: string[] };
  fn.calls = calls;
  return fn;
}

const NO_ESCAPE = { env: {} as Record<string, string | undefined> };

test('reads a chapters file from a public host', BOUNDED, async () => {
  const url = 'https://chapters.example/ep1.json';
  const fetchImpl = stubFetch({ [url]: () => new Response(GOOD, { status: 200 }) });
  const data = await fetchChaptersJson(url, {
    ...NO_ESCAPE,
    fetchImpl,
    lookup: stubLookup({ 'chapters.example': [PUBLIC_IP] }),
  });
  assert.equal(data?.chapters.length, 1);
  assert.equal(data?.chapters[0].title, 'A - B');
});

test('refuses every scheme but http and https, before any request', BOUNDED, async () => {
  for (const url of [
    'file:///etc/passwd',
    'ftp://chapters.example/ep1.json',
    'data:application/json,{"chapters":[]}',
    'gopher://chapters.example/',
    'javascript:alert(1)',
    'not a url',
  ]) {
    const fetchImpl = stubFetch({});
    assert.equal(await fetchChaptersJson(url, { ...NO_ESCAPE, fetchImpl, lookup: stubLookup({}) }), null, url);
    assert.deepEqual(fetchImpl.calls, [], `${url} reached fetch`);
  }
});

test('refuses private, loopback, link-local and metadata literals, before any request', BOUNDED, async () => {
  for (const url of [
    'http://127.0.0.1/chapters.json',
    'http://localhost/chapters.json',
    'http://10.0.0.5/chapters.json',
    'http://192.168.1.1/chapters.json',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/chapters.json',
    'http://[fe80::1]/chapters.json',
    'http://metadata.google.internal/computeMetadata/v1/',
  ]) {
    const fetchImpl = stubFetch({});
    assert.equal(await fetchChaptersJson(url, { ...NO_ESCAPE, fetchImpl, lookup: stubLookup({}) }), null, url);
    assert.deepEqual(fetchImpl.calls, [], `${url} reached fetch`);
  }
});

test('refuses a public name that resolves to a private address', BOUNDED, async () => {
  const fetchImpl = stubFetch({});
  const data = await fetchChaptersJson('https://rebind.example/chapters.json', {
    ...NO_ESCAPE,
    fetchImpl,
    lookup: stubLookup({ 'rebind.example': [PUBLIC_IP, '127.0.0.1'] }),
  });
  assert.equal(data, null);
  assert.deepEqual(fetchImpl.calls, [], 'the request went out although one address was loopback');
});

test('checks the resolved address of every redirect hop', BOUNDED, async () => {
  const first = 'https://chapters.example/ep1.json';
  const fetchImpl = stubFetch({
    [first]: () => new Response(null, { status: 302, headers: { location: 'https://inner.example/chapters.json' } }),
    'https://inner.example/chapters.json': () => new Response(GOOD, { status: 200 }),
  });
  const data = await fetchChaptersJson(first, {
    ...NO_ESCAPE,
    fetchImpl,
    lookup: stubLookup({ 'chapters.example': [PUBLIC_IP], 'inner.example': ['169.254.169.254'] }),
  });
  assert.equal(data, null);
  assert.deepEqual(fetchImpl.calls, [first], 'the hop to a name on a metadata address was requested');
});

test('refuses a body over the cap, declared or not', BOUNDED, async () => {
  const url = 'https://chapters.example/big.json';
  const big = JSON.stringify({ version: '1.2.0', chapters: [], pad: 'x'.repeat(MAX_CHAPTERS_BYTES) });
  const lookup = stubLookup({ 'chapters.example': [PUBLIC_IP] });
  // No content-length: the streaming cap catches it.
  const streamed = stubFetch({ [url]: () => new Response(big, { status: 200 }) });
  assert.equal(await fetchChaptersJson(url, { ...NO_ESCAPE, fetchImpl: streamed, lookup }), null);
  // A declared length over the cap is refused before the body is read.
  const declared = stubFetch({
    [url]: () => new Response('{}', { status: 200, headers: { 'content-length': String(MAX_CHAPTERS_BYTES + 1) } }),
  });
  assert.equal(await fetchChaptersJson(url, { ...NO_ESCAPE, fetchImpl: declared, lookup }), null);
});

test('gives up at the deadline when the body never ends', BOUNDED, async () => {
  const url = 'https://chapters.example/slow.json';
  const fetchImpl: FetchLike = async (_u, init) =>
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"chapters":['));
          // Never closes: only the deadline ends this read.
          init?.signal?.addEventListener('abort', () => controller.error(new Error('aborted')));
        },
      }),
      { status: 200 }
    );
  const started = Date.now();
  const data = await fetchChaptersJson(url, {
    ...NO_ESCAPE,
    fetchImpl,
    lookup: stubLookup({ 'chapters.example': [PUBLIC_IP] }),
    timeoutMs: 200,
  });
  assert.equal(data, null);
  assert.ok(Date.now() - started < 5_000, 'the deadline did not end the read');
});

test('null for an error status, a body that is not JSON, and JSON with no chapters array', BOUNDED, async () => {
  const lookup = stubLookup({ 'chapters.example': [PUBLIC_IP] });
  for (const [what, make] of [
    ['404', () => new Response('gone', { status: 404 })],
    ['500', () => new Response('{"chapters":[]}', { status: 500 })],
    ['not JSON', () => new Response('<html></html>', { status: 200 })],
    ['no chapters', () => new Response('{"version":"1.2.0"}', { status: 200 })],
    ['chapters not an array', () => new Response('{"chapters":"x"}', { status: 200 })],
    ['null', () => new Response('null', { status: 200 })],
  ] as const) {
    const url = 'https://chapters.example/x.json';
    const data = await fetchChaptersJson(url, { ...NO_ESCAPE, fetchImpl: stubFetch({ [url]: make }), lookup });
    assert.equal(data, null, what);
  }
});

test('the loopback escape for local e2e runs is never honoured in production', BOUNDED, async () => {
  const fetchImpl = stubFetch({});
  const data = await fetchChaptersJson('http://127.0.0.1:8765/chapters.json', {
    env: { FEED_FETCH_ALLOW_LOOPBACK: '1', NODE_ENV: 'production' },
    fetchImpl,
    lookup: stubLookup({}),
  });
  assert.equal(data, null);
  assert.deepEqual(fetchImpl.calls, []);
});
