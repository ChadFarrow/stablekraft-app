/** npm run test:one -- lib/nostr/relay-address.test.ts */
import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import dns from 'node:dns';
import net from 'node:net';
import { MAX_RELAYS, relayRefusal, usableRelays } from './relay-address';
import { installNodeWebSocket } from './node-websocket';
import { connectServerNostrClient } from './server-client';

const env = process.env as Record<string, string | undefined>;
const real = { connect: net.Socket.prototype.connect, lookup: dns.lookup };
const configure = (value: string | undefined) => {
  if (value === undefined) delete env.NEXT_PUBLIC_NOSTR_RELAYS;
  else env.NEXT_PUBLIC_NOSTR_RELAYS = value;
};
configure(undefined);
afterEach(() => {
  configure(undefined);
  net.Socket.prototype.connect = real.connect;
  dns.lookup = real.lookup;
});

test('a relay is a wss address with a public host name', () => {
  for (const url of ['wss://nos.lol', 'wss://nos.lol/', 'WSS://Relay.Example.com/a/path?x=1', 'wss://relay.example.com:8443']) {
    assert.equal(relayRefusal(url), null, url);
  }
  for (const url of [
    'ws://nos.lol', 'https://nos.lol', 'nos.lol', '', 7, null, undefined, {},
    'wss://127.0.0.1.', 'wss://10.0.0.5', 'wss://2130706433', 'wss://0x7f.1', 'wss://93.184.215.14', 'wss://[::1]:7777',
    'wss://[::ffff:10.0.0.5]', 'wss://[2606:4700:4700::1111]', 'wss://relay.local', 'wss://db.internal', 'wss://db.internal.',
    'wss://x.localhost', 'wss://postgres', 'wss://postgres.', 'wss://abc.onion',
  ]) {
    assert.notEqual(relayRefusal(url), null, String(url));
  }
});

test('a relay on this machine only when the build is configured for exactly that one', () => {
  for (const url of ['ws://127.0.0.1:7777', 'ws://localhost:7777', 'wss://127.0.0.1:7777']) {
    configure(undefined);
    assert.notEqual(relayRefusal(url), null, url);
    configure('ws://127.0.0.1:1');
    assert.notEqual(relayRefusal(url), null, `${url}, another port`);
    configure(url);
    assert.equal(relayRefusal(`${url}/`), null, `${url}, configured`);
  }
  // One public relay in the list: not a local test, so no entry of it opens this machine.
  configure('ws://127.0.0.1:7777,wss://nos.lol');
  assert.notEqual(relayRefusal('ws://127.0.0.1:7777'), null);
});

test('an odd entry is left out and the others stay, each once, up to the limit', () => {
  assert.deepEqual(
    usableRelays(['wss://a.example', 7, null, 'nonsense', 'ws://b.example', 'wss://10.0.0.5', 'wss://c.example', 'wss://a.example']),
    ['wss://a.example', 'wss://c.example']
  );
  assert.equal(usableRelays(Array.from({ length: 300 }, (_, i) => `wss://r${i}.example`)).length, MAX_RELAYS);
  for (const list of [undefined, null, 'wss://a.example', { 0: 'wss://a.example' }]) assert.deepEqual(usableRelays(list), []);
});

/** Open `url`; answer DNS from `answers`, one per question. Gives what the socket was told to connect to. */
async function open(url: string, answers: string[][]): Promise<{ to: unknown; questions: number }> {
  await installNodeWebSocket();
  let questions = 0;
  let to: unknown = 'no connection';
  dns.lookup = ((_host: string, options: { all?: boolean }, done: (...a: unknown[]) => void) => {
    const list = answers[questions++].map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
    process.nextTick(() => (options.all ? done(null, list) : done(null, list[0].address, list[0].family)));
  }) as unknown as typeof dns.lookup;
  net.Socket.prototype.connect = function (this: net.Socket, ...args: any[]) {
    const { host, lookup } = Array.isArray(args[0]) ? args[0][0] : args[0];
    lookup(host, { all: true }, (err: Error | null, list: { address: string }[]) => {
      to = err ? err.message : list.map((a) => a.address);
      this.destroy(new Error('end of the test'));
    });
    return this;
  } as typeof net.Socket.prototype.connect;
  await new Promise<void>((done) => { new WebSocket(url).onclose = () => done(); });
  return { to, questions };
}

test('the socket connects to the addresses that were checked, with no second DNS question', async () => {
  assert.deepEqual(await open('wss://relay.example', [['93.184.215.14', '2606:4700:4700::1111'], ['10.0.0.5']]), {
    to: ['93.184.215.14', '2606:4700:4700::1111'], questions: 1,
  });
  for (const answer of [['10.0.0.5'], ['93.184.215.14', '::1'], ['127.0.0.1'], []]) {
    const { to } = await open('wss://relay.example', [answer]);
    assert.match(String(to), /^relay\.example has no public address$/, answer.join());
  }
});

test('a relay that never finishes the handshake is closed after 10 s, and the handshake names the app', async (t) => {
  await installNodeWebSocket();
  let asked = '';
  const slow = net.createServer((socket) => {
    t.after(() => socket.destroy());
    socket.on('error', () => {});
    socket.once('data', (data) => { asked = String(data); socket.write('HTTP/1.1 101 Switching'); });
  });
  await new Promise<void>((done) => slow.listen(0, '127.0.0.1', done));
  t.after(() => slow.close());
  const url = `ws://127.0.0.1:${(slow.address() as net.AddressInfo).port}`;
  configure(url);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ws = new WebSocket(url);
  while (!asked) await new Promise((next) => setImmediate(next));
  assert.match(asked, /User-Agent: StableKraft\//i);
  t.mock.timers.tick(9_999);
  assert.equal(ws.readyState, WebSocket.CONNECTING);
  t.mock.timers.tick(1);
  assert.equal(ws.readyState, WebSocket.CLOSING);
});

test('every server socket asks the rule', async () => {
  await installNodeWebSocket();
  assert.throws(() => new WebSocket('ws://relay.example'), /Relay refused: not wss/);
  assert.throws(() => new WebSocket('wss://postgres'), /Relay refused: not a public host name/);
});

test('a client of a route keeps the usable relays only', async () => {
  const odd = [null, 'ws://a.example', 'wss://10.0.0.5', ...Array.from({ length: 300 }, (_, i) => `wss://r${i}.example`)];
  const client = await connectServerNostrClient(odd as string[], 'test');
  try {
    assert.deepEqual((client as any).defaultRelays, usableRelays(odd));
  } finally {
    await client.disconnect();
  }
});
