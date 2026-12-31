/** npm run test:one -- lib/nostr/relay-limits.test.ts */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NextRequest } from 'next/server';
import { WebSocketServer, type WebSocket as RelaySide } from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { SimplePool } from 'nostr-tools/pool';
import * as nip44 from 'nostr-tools/nip44';
import { prisma } from '../prisma';
import { createFavoriteEventTemplate } from './events';
import { PRIVATE_PLAINTEXT_MAX, buildSingleListTags, templateFromTags } from './favorites-single-list';
import { COMMUNITY_RELAY_BYTES, MAX_MESSAGE_BYTES, RELAY_BYTES, installNodeWebSocket, relayBytes } from './node-websocket';
import { itemId } from './pc20-identifiers';
import { RELAY_REQUESTS_AT_ONCE, RELAY_REQUESTS_PER_MINUTE, withRelayLimit } from './server-client';

const warn = console.warn;
const warnings: string[] = [];
console.warn = (line: string) => { warnings.push(String(line)); };
after(() => { console.warn = warn; });

/** A relay on this machine that does `behave` with each connection; its address. */
async function relay(t: TestContext, behave: (socket: RelaySide) => void): Promise<string> {
  await installNodeWebSocket();
  // With the host: without it the port can be one that another program has on 127.0.0.1, and that one answers.
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0, perMessageDeflate: true });
  await new Promise((done) => server.once('listening', done));
  t.after(() => { for (const client of server.clients) client.terminate(); server.close(); });
  server.on('connection', (socket) => { socket.on('error', () => {}); behave(socket); });
  return `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
}
function configure(t: TestContext, urls: string[]) {
  process.env.NEXT_PUBLIC_NOSTR_RELAYS = urls.join(',');
  (globalThis as any).window = {}; // getDefaultRelays reads the variable only with a window (server-client.test.ts)
  t.after(() => { delete process.env.NEXT_PUBLIC_NOSTR_RELAYS; delete (globalThis as any).window; });
  warnings.length = 0;
}

/** Open a relay that sends these messages; how many arrive, and whether the connection is still open after them. */
async function receive(t: TestContext, messages: string[]) {
  const url = await relay(t, (socket) => { for (const message of [...messages, 'last']) socket.send(message); });
  configure(t, [url]);
  let count = 0;
  const ws = relayBytes.run(COMMUNITY_RELAY_BYTES, () => new WebSocket(url));
  const open = await new Promise<boolean>((done) => {
    ws.onmessage = ({ data }) => { if (data === 'last') done(true); else count++; };
    ws.onclose = () => done(false);
  });
  return { count, open, extensions: ws.extensions };
}

test('the largest list that the app can write is far under the limits', async (t) => {
  const sk = generateSecretKey();
  const secret = nip44.v2.encrypt('x'.repeat(PRIVATE_PLAINTEXT_MAX), nip44.v2.utils.getConversationKey(sk, getPublicKey(sk)));
  const guid = () => crypto.randomUUID();
  const tags = buildSingleListTags(Array.from({ length: 523 }, () => ({ id: itemId(guid()), feedRef: guid(), medium: 'music' })));
  const message = JSON.stringify(['EVENT', 'sub:1', finalizeEvent(templateFromTags(tags, 1, secret), sk)]);
  assert.ok(message.length > 120_000, 'the largest private half and the longest feed');
  assert.ok(message.length * 1.5 < RELAY_BYTES && RELAY_BYTES < MAX_MESSAGE_BYTES);
  assert.deepEqual(await receive(t, [message]), { count: 1, open: true, extensions: '' });
});

test('one message over the limit ends the connection', async (t) => {
  assert.deepEqual(await receive(t, ['x'.repeat(MAX_MESSAGE_BYTES)]), { count: 1, open: true, extensions: '' });
  assert.deepEqual(warnings, []);
  assert.deepEqual(await receive(t, ['x'.repeat(MAX_MESSAGE_BYTES + 1)]), { count: 0, open: false, extensions: '' });
  assert.match(warnings.join(), /^\[server-nostr\] closed 127\.0\.0\.1:\d+: a message over 1048576 bytes$/);
});

const raw = (socket: RelaySide) => (socket as any)._socket as import('node:net').Socket;
const endless = (socket: RelaySide, block: Buffer) => {
  const push = () => { if (!raw(socket).destroyed) raw(socket).write(block, () => setImmediate(push)); };
  push();
};
const frame = (first: number, length: number) => Buffer.concat([Buffer.from([first, 126, length >> 8, length & 255]), Buffer.alloc(length, 'x')]);
const unfinished = (socket: RelaySide) => {
  raw(socket).write(frame(0x01, 60_000)); // a text message whose last part never comes
  for (let i = 0; i < 12; i++) raw(socket).write(frame(0x00, 60_000));
};
const relays: [string, (socket: RelaySide) => void, { close?: boolean; within?: number; quiet?: boolean; send?: number }?][] = [
  ['sends messages without end', (s) => endless(s, frame(0x81, 60_000))],
  ['sends control frames without end', (s) => endless(s, Buffer.alloc(64_000, Buffer.from([0x8a, 0])))],
  ['never finishes a message', unfinished],
  ['sends without end after our close', (s) => { setTimeout(() => endless(s, frame(0x81, 60_000)), 200); }, { close: true }],
  ['sends a message in very many parts', (s) => { raw(s).write(Buffer.concat([frame(0x01, 200), Buffer.alloc(2_400, Buffer.from([0, 0]))])); }, { quiet: true }],
  ['sends a message byte by byte', (s) => { raw(s).setNoDelay(true); raw(s).write(Buffer.from([0x81, 127, 0, 0, 0, 0, 0, 3, 0, 0])); endless(s, Buffer.from('x')); }, { quiet: true, within: 6_000 }],
  ['reads nothing and ends its side', (s) => { setTimeout(() => raw(s).end(), 200); }, { quiet: true, send: 60 }],
  ['sends a broken frame and then nothing', (s) => { raw(s).write(Buffer.from([0xf1, 0])); }, { quiet: true }],
  ['never answers our close', () => {}, { close: true, within: 3_500, quiet: true }],
];
for (const [what, behave, { close = false, within = 1_500, quiet = false, send = 0 } = {}] of relays) {
  test(`a relay that ${what} is closed after its share`, { timeout: 10_000 }, async (t) => {
    const url = await relay(t, (socket) => { socket.pause(); behave(socket); }); // paused: it answers no close
    configure(t, [url]);
    const start = Date.now();
    const ws = new WebSocket(url);
    const ended = new Promise((done) => { ws.onclose = done; });
    const socket: any = await new Promise((done) => { ws.onopen = () => done((ws as any)._socket); });
    for (let i = 0; i < send; i++) ws.send('x'.repeat(RELAY_BYTES));
    if (close) ws.close();
    await ended;
    assert.ok(Date.now() - start < within, `closed after ${Date.now() - start} ms`);
    assert.ok(socket.bytesRead < RELAY_BYTES + 200_000, `${socket.bytesRead} bytes taken in`);
    assert.equal(warnings.length, quiet ? 0 : 1);
  });
}

test('a message of ours over the limit is not sent', { timeout: 5_000 }, async (t) => {
  const got: number[] = [];
  const url = await relay(t, (socket) => socket.on('message', (data) => got.push(String(data).length)));
  configure(t, [url]);
  const ws = new WebSocket(url);
  await new Promise((done) => { ws.onopen = done; });
  const ended = new Promise((done) => { ws.onclose = done; });
  ws.send('x'.repeat(RELAY_BYTES));
  while (got.length === 0) await new Promise((done) => setTimeout(done, 10));
  ws.send('x'.repeat(RELAY_BYTES + 1));
  await ended;
  assert.deepEqual(got, [RELAY_BYTES]);
  assert.match(warnings.join(), /a message of ours over 262144 bytes$/);
});

test('the community read takes in more, and an endless relay takes nothing from the others', async (t) => {
  const sk = generateSecretKey();
  const events = Array.from({ length: 500 }, (_, i) => finalizeEvent(createFavoriteEventTemplate('track', `track-${i}`, 'x'.repeat(1_000)), sk));
  const size = JSON.stringify(events).length;
  assert.ok(size > 2 * RELAY_BYTES && size < COMMUNITY_RELAY_BYTES, `${size} bytes`);
  const good = await relay(t, (socket) => socket.on('message', (data) => {
    const [type, id] = JSON.parse(String(data));
    if (type !== 'REQ') return;
    for (const event of events) socket.send(JSON.stringify(['EVENT', id, event]));
    socket.send(JSON.stringify(['EOSE', id]));
  }));
  const bad = await relay(t, (socket) => endless(socket, frame(0x81, 60_000)));
  configure(t, [bad, good]);
  // As fetchCommunityFavorites does it: that one leaves out a relay on this machine.
  assert.match(readFileSync(new URL('./community-favorites.ts', import.meta.url), 'utf8'), /relayBytes\.run\(COMMUNITY_RELAY_BYTES, \(\) =>\s+Promise\.all\(\s+buildFavoriteFilters[^]+relayBytes\.run\(COMMUNITY_RELAY_BYTES, \(\) =>\s+Promise\.all\(\s+chunkAuthors/);
  const pool = new SimplePool({ idleTimeout: 100 } as any); // else its timer holds the test open for 20 s
  const found = await relayBytes.run(COMMUNITY_RELAY_BYTES, () => pool.querySync([bad, good], { kinds: [30001] }, { maxWait: 4_000 }));
  pool.close([bad, good]);
  assert.equal(found.length, 500);
  assert.match(warnings.join(), new RegExp(`\\[server-nostr\\] closed ${bad.slice(5)}: more than ${COMMUNITY_RELAY_BYTES} bytes`));
});

test('the routes that open relays share one count per address, and refuse past it', async () => {
  delete process.env.RATE_LIMIT_MODE; // the default: the other limits only log
  (prisma.user as any).findMany = async () => [];
  const routes = [
    [(await import('../../app/api/nostr/boost/route')).POST, 'POST'],
    [(await import('../../app/api/nostr/share/route')).POST, 'POST'],
    [(await import('../../app/api/nostr/follow/route')).POST, 'POST'],
    [(await import('../../app/api/nostr/profile/update/route')).POST, 'POST'],
    [(await import('../../app/api/nostr/auth/nip05-login/route')).POST, 'POST'],
    [(await import('../../app/api/nostr/auth/me/route')).GET, 'GET'],
    [(await import('../../app/api/nostr/global-favorites/route')).GET, 'GET'],
  ] as const;
  const call = async (i: number, ip: string, query = '?refresh=true') => {
    const [handler, method] = routes[i % routes.length];
    const init = { method, headers: { 'x-forwarded-for': ip }, ...(method === 'POST' ? { body: '{}' } : {}) };
    return (await handler(new NextRequest(`http://localhost/${query}`, init))).status;
  };
  for (let i = 0; i < RELAY_REQUESTS_PER_MINUTE; i++) assert.notEqual(await call(i, '198.51.100.20'), 429, `request ${i + 1}`);
  for (let i = 0; i < routes.length; i++) {
    assert.equal(await call(i, '198.51.100.20'), 429, `route ${i} past the limit`);
    assert.notEqual(await call(i, '198.51.100.21'), 429, `route ${i} for another address`);
  }
});

test('one address has a few relay requests open at the same time, and each gives its place back', async () => {
  const from = (ip: string) => new Headers({ 'x-real-ip': ip });
  const status = (answer: unknown) => (answer instanceof Response ? answer.status : answer);
  const ends: Array<() => void> = [];
  const open = Array.from({ length: RELAY_REQUESTS_AT_ONCE }, (_, i) =>
    withRelayLimit(from('198.51.100.30'), 'test', () => new Promise((done, fail) => {
      ends.push(() => (i % 2 ? done('ended') : fail(new Error('broke'))));
    })).catch((e) => e.message));
  assert.equal(status(await withRelayLimit(from('198.51.100.30'), 'test', async () => 'ran')), 429);
  assert.equal(await withRelayLimit(from('198.51.100.31'), 'test', async () => 'ran'), 'ran', 'another address');

  ends[0](); // one that breaks gives its place back too
  assert.equal(await open[0], 'broke');
  assert.equal(await withRelayLimit(from('198.51.100.30'), 'test', async () => 'ran'), 'ran');
  ends.forEach((end) => end());
  await Promise.all(open);
  const again = await Promise.all(open.map(() => withRelayLimit(from('198.51.100.30'), 'test', async () => 'ran')));
  assert.deepEqual(again, open.map(() => 'ran'));
});

test('a route that opens relays reads no request over what we send to a relay', async (t) => {
  process.env.SESSION_SECRET = 'a-secret-for-this-test-only-0123456789';
  t.after(() => { delete process.env.SESSION_SECRET; });
  const { sessionCookie } = await import('../auth/require-user');
  const cookie = sessionCookie('a'.repeat(64), true).split(';')[0];
  for (const name of ['boost', 'share', 'follow', 'profile/update', 'auth/nip05-login']) {
    const { POST } = await import(`../../app/api/nostr/${name}/route`);
    let read = 0;
    const post = async (bytes: number, headers = {}) => {
      // In pieces, with no content-length, unless the caller names one.
      const body = new ReadableStream({
        pull(c) { if (read >= bytes) return c.close(); read += 65_536; c.enqueue(new Uint8Array(65_536).fill(32)); },
      }, { highWaterMark: 0 });
      return (await POST(new NextRequest('http://localhost/', { method: 'POST', headers: { cookie, ...headers }, body, duplex: 'half' } as any))).status;
    };
    assert.equal(await post(64 * RELAY_BYTES), 413, name);
    assert.ok(read <= RELAY_BYTES + 2 * 65_536, `${name} read ${read} bytes`);
    read = 0;
    assert.equal(await post(64 * RELAY_BYTES, { 'content-length': String(64 * RELAY_BYTES) }), 413, name);
    assert.ok(read <= 65_536, `${name} read ${read} bytes of a request that names its size`);
    read = 0;
    assert.notEqual(await post(RELAY_BYTES), 413, name);
  }
});

test('the community page from the cache opens no relay, so it does not count', async () => {
  const { GET } = await import('../../app/api/nostr/global-favorites/route');
  const { setCommunityCacheEntry } = await import('../caches/community-favorites-cache');
  setCommunityCacheEntry({ status: 'empty', people: [], totals: {} }, Date.now());
  warnings.length = 0;
  for (let i = 0; i < RELAY_REQUESTS_PER_MINUTE + 5; i++) {
    const res = await GET(new NextRequest('http://localhost/', { headers: { 'x-forwarded-for': '198.51.100.22' } }));
    assert.equal(res.status, 200);
  }
  assert.equal(warnings.some((line) => line.startsWith('[rate-limit]')), false);
});
