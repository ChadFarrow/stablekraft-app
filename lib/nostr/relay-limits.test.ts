/** npm run test:one -- lib/nostr/relay-limits.test.ts */
import { after, test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { WebSocketServer } from 'ws';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import * as nip44 from 'nostr-tools/nip44';
import { prisma } from '../prisma';
import { PRIVATE_PLAINTEXT_MAX, buildSingleListTags, templateFromTags } from './favorites-single-list';
import { MAX_CONNECTION_BYTES, MAX_MESSAGE_BYTES, installNodeWebSocket, limitedRead } from './node-websocket';
import { itemId } from './pc20-identifiers';
import { RELAY_REQUESTS_PER_MINUTE, connectServerNostrClient } from './server-client';

const warn = console.warn;
const warnings: string[] = [];
console.warn = (line: string) => { warnings.push(String(line)); };
after(() => { console.warn = warn; });

/** Open a relay that sends these messages; how many arrive, and whether the connection is still open after them. */
async function receive(t: TestContext, messages: string[]) {
  await installNodeWebSocket();
  const server = new WebSocketServer({ port: 0, perMessageDeflate: true });
  await new Promise((done) => server.once('listening', done));
  const url = `ws://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.NEXT_PUBLIC_NOSTR_RELAYS = url;
  warnings.length = 0;
  t.after(() => { for (const client of server.clients) client.terminate(); server.close(); delete process.env.NEXT_PUBLIC_NOSTR_RELAYS; });
  server.on('connection', (socket) => {
    socket.on('error', () => {});
    socket.pause(); // it answers no close, so only a connection that is ended at once ends in time
    for (const message of messages) socket.send(message);
    socket.send('last');
  });
  let count = 0;
  const ws = new WebSocket(url);
  const open = await new Promise<boolean>((done) => {
    ws.onmessage = ({ data }) => { if (data === 'last') done(true); else count++; };
    ws.onclose = () => done(false);
  });
  return { count, open, extensions: ws.extensions };
}

test('the largest list that the app can write is far under the limit of one message', { timeout: 5_000 }, async (t) => {
  const sk = generateSecretKey();
  const secret = nip44.v2.encrypt('x'.repeat(PRIVATE_PLAINTEXT_MAX), nip44.v2.utils.getConversationKey(sk, getPublicKey(sk)));
  const guid = () => crypto.randomUUID();
  const tags = buildSingleListTags(Array.from({ length: 523 }, () => ({ id: itemId(guid()), feedRef: guid(), medium: 'music' })));
  const message = JSON.stringify(['EVENT', 'sub:1', finalizeEvent(templateFromTags(tags, 1, secret), sk)]);
  assert.ok(message.length > 120_000, 'the largest private half and the longest feed');
  assert.ok(message.length * 4 < MAX_MESSAGE_BYTES);
  assert.deepEqual(await receive(t, [message]), { count: 1, open: true, extensions: '' });
});

test('one message over the limit ends the connection', { timeout: 5_000 }, async (t) => {
  assert.deepEqual(await receive(t, ['x'.repeat(MAX_MESSAGE_BYTES)]), { count: 1, open: true, extensions: '' });
  assert.deepEqual(warnings, []);
  assert.deepEqual(await receive(t, ['x'.repeat(MAX_MESSAGE_BYTES + 1)]), { count: 0, open: false, extensions: '' });
  assert.match(warnings.join(), /^\[server-nostr\] closed 127\.0\.0\.1:\d+: a message over 1048576 bytes$/);
});

test('one connection takes in a limited amount', { timeout: 5_000 }, async (t) => {
  const messages = Array.from({ length: 40 }, () => 'x'.repeat(MAX_MESSAGE_BYTES / 2));
  const { count, open } = await receive(t, messages);
  assert.equal(open, false);
  assert.ok(count >= MAX_CONNECTION_BYTES / (MAX_MESSAGE_BYTES / 2) && count <= 18, `${count} messages`);
  assert.equal(warnings.length, 1);
});

/** `n` relays that each send 5 messages of 1 MiB when a client connects, after refusing its first `late` connections. */
async function floods(t: TestContext, n: number, late = 0) {
  await installNodeWebSocket();
  const relays = Array.from({ length: n }, () => {
    let refuse = late;
    const server = new WebSocketServer({ port: 0, verifyClient: () => refuse-- <= 0 });
    server.on('connection', (socket) => {
      socket.on('error', () => {});
      for (let i = 0; i < 5; i++) socket.send('x'.repeat(MAX_MESSAGE_BYTES));
    });
    t.after(() => { for (const c of server.clients) c.terminate(); server.close(); });
    return server;
  });
  await Promise.all(relays.map((r) => new Promise((done) => r.once('listening', done))));
  const urls = relays.map((r) => `ws://127.0.0.1:${(r.address() as { port: number }).port}`);
  process.env.NEXT_PUBLIC_NOSTR_RELAYS = urls.join(',');
  (globalThis as any).window = {}; // getDefaultRelays reads the variable only with a window (server-client.test.ts)
  t.after(() => { delete process.env.NEXT_PUBLIC_NOSTR_RELAYS; delete (globalThis as any).window; });
  warnings.length = 0;
  return urls;
}
const settled = () => new Promise((done) => setTimeout(done, 400));
const stopped = () => warnings.filter((w) => /its read took in too much/.test(w)).length;

test('the connections of one read share a limit, and two reads do not', async (t) => {
  const urls = await floods(t, 4);
  const open = (url: string) => new Promise<WebSocket>((done) => { const ws = new WebSocket(url); ws.onopen = () => done(ws); });
  await Promise.all(urls.map((url) => limitedRead(MAX_CONNECTION_BYTES)(() => open(url))));
  await settled();
  assert.equal(stopped(), 0, 'four reads of 5 MiB each');
  await limitedRead(MAX_CONNECTION_BYTES)(() => Promise.all(urls.map(open)));
  await settled();
  assert.ok(stopped() >= 3, `one read of 20 MiB: ${stopped()} connections closed`);
});

test('a client of a route has one limit for all its relays, also for a second try', async (t) => {
  for (const late of [0, 1]) {
    const urls = await floods(t, 4, late);
    const client = await connectServerNostrClient(urls, 'test');
    if (late) await client.connectToRelays(urls);
    await settled();
    assert.ok(stopped() >= 3, `${stopped()} connections closed, first tries refused: ${late}`);
    await client.disconnect();
  }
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

test('the community page from the cache opens no relay, so it does not count', async () => {
  const { GET } = await import('../../app/api/nostr/global-favorites/route');
  const { setCommunityCacheEntry } = await import('../caches/community-favorites-cache');
  setCommunityCacheEntry({ status: 'empty', people: [], totals: {} }, Date.now());
  for (let i = 0; i < RELAY_REQUESTS_PER_MINUTE + 5; i++) {
    const res = await GET(new NextRequest('http://localhost/', { headers: { 'x-forwarded-for': '198.51.100.22' } }));
    assert.equal(res.status, 200);
  }
});
