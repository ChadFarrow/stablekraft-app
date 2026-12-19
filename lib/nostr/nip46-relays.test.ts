import test from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { nip44 } from 'nostr-tools';
import {
  DEFAULT_RELAY_MAX_EVENT,
  SignerRelays,
  SignerRequestError,
  isTooLargeRefusal,
  nip46EventBytes,
  nostrConnectUri,
  pairingRelays,
  refusedRequestError,
  replyOutgrowsRequest,
} from './nip46-relays';
import { RelayManager, getDefaultRelays } from './relay';

test('the pairing link names two relays, and one of them takes an event above 64 KB', () => {
  // wss://nos.lol refuses every event above 65,536 bytes (strfry's default), and a request to
  // sign a 40 KB list is 66 KB. A pairing on nos.lol alone can never sign that list.
  const relays = pairingRelays(getDefaultRelays());
  assert.deepEqual(relays, ['wss://nos.lol', 'wss://relay.primal.net']);
});

test('damus is never a pairing relay, and a build with its own relays uses its first two', () => {
  assert.deepEqual(pairingRelays(['wss://relay.damus.io', 'wss://a.example', 'wss://b.example', 'wss://c.example']), [
    'wss://a.example',
    'wss://b.example',
  ]);
  // A build pointed at one local relay must not have a public one added back.
  assert.deepEqual(pairingRelays(['wss://127.0.0.1:7792']), ['wss://127.0.0.1:7792']);
  assert.deepEqual(pairingRelays([]), ['wss://nos.lol', 'wss://relay.primal.net']);
});

test('the link carries one relay= per relay, and the rest of it is as before', () => {
  const uri = nostrConnectUri({ publicKey: 'ab'.repeat(32), relays: ['wss://a.example', 'wss://b.example'], secret: 's-1', name: 'App', url: 'https://x.example/' });
  const url = new URL(uri.replace('nostrconnect://', 'http://'));
  assert.equal(url.hostname, 'ab'.repeat(32));
  assert.deepEqual(url.searchParams.getAll('relay'), ['wss://a.example', 'wss://b.example']);
  assert.equal(url.searchParams.get('secret'), 's-1');
  assert.equal(url.searchParams.get('name'), 'App');
  assert.match(url.searchParams.get('perms') ?? '', /sign_event/);
});

test('the estimated size of a NIP-46 event is the size of a real one', () => {
  const app = generateSecretKey();
  const signer = getPublicKey(generateSecretKey());
  for (const bytes of [200, 5000, 40960, 40961, 42706]) {
    const event = finalizeEvent(
      { kind: 24133, created_at: 1797675403, tags: [['p', signer]], content: nip44.encrypt('x'.repeat(bytes), nip44.getConversationKey(app, signer)) },
      app,
    );
    const real = Buffer.byteLength(JSON.stringify(event));
    assert.ok(Math.abs(nip46EventBytes(bytes) - real) < 64, `${bytes}: estimated ${nip46EventBytes(bytes)}, real ${real}`);
  }
  // The step that broke the sync: one byte over 40,960 and the event no longer fits.
  assert.ok(nip46EventBytes(40960) <= DEFAULT_RELAY_MAX_EVENT);
  assert.ok(nip46EventBytes(40961) > DEFAULT_RELAY_MAX_EVENT);
});

test('a signer reply can be too large when its request was not', () => {
  assert.equal(replyOutgrowsRequest(40900), true);
  assert.equal(replyOutgrowsRequest(40000), false);
  // Both too large: the relay took the request, so it has no such limit.
  assert.equal(replyOutgrowsRequest(42706), false);
});

test('relay refusals for size are recognised, others are not', () => {
  assert.ok(isTooLargeRefusal('invalid: event too large: 66037'));
  assert.ok(isTooLargeRefusal('invalid: Event is too big'));
  assert.ok(!isTooLargeRefusal('rate-limited: slow down'));
  assert.ok(!isTooLargeRefusal('Relay connection closed: wss://a.example'));
});

test('a request is "too large" only when EVERY relay of the signer refused it for size', () => {
  const big = 'invalid: event too large: 66037';
  assert.equal(refusedRequestError([big], 1).failure, 'too-large');
  assert.equal(refusedRequestError([big, big], 2).failure, 'too-large');
  // The other relay would have carried it, had it been up: signing in again changes nothing.
  assert.equal(refusedRequestError([big, 'Relay connection closed: wss://b.example'], 2).failure, 'unreachable');
  // A relay that was skipped (rate-limited) refused nothing.
  assert.equal(refusedRequestError([big], 2).failure, 'unreachable');
  assert.equal(refusedRequestError([], 1).failure, 'unreachable');
  const error = refusedRequestError([big], 1);
  assert.ok(error instanceof SignerRequestError && error instanceof Error);
  assert.match(error.message, /too large/);
});

/** Two relays that can be taken down, and a count of what was opened on each. */
function fakeSockets() {
  const down = new Set<string>();
  const up = new Set<string>();
  const log: string[] = [];
  let hold: Promise<void> | null = null;
  return {
    down, up, log,
    holdConnects: (p: Promise<void>) => { hold = p; },
    isConnected: (url: string) => up.has(url),
    reconnect: async (url: string) => {
      log.push(`connect ${url}`);
      await hold;
      if (down.has(url)) throw new Error('refused');
      up.add(url);
    },
    disconnect: async () => { log.push('disconnect'); up.clear(); },
  };
}

test('a relay that comes up gets its subscription, and one relay is enough', async () => {
  const s = fakeSockets();
  s.down.add('b');
  const relays = new SignerRelays(s, ['a', 'b'], (url) => { s.log.push(`subscribe ${url}`); return () => {}; });
  assert.equal(relays.alive, false);
  await relays.listen();
  assert.equal(relays.alive, true);
  assert.deepEqual(s.log.filter((l) => l.startsWith('subscribe')), ['subscribe a']);
});

test('a relay whose socket died is subscribed to AGAIN, not only connected', async () => {
  // Connected without its subscription, it takes the request and the reply is never heard.
  const s = fakeSockets();
  const relays = new SignerRelays(s, ['a', 'b'], (url) => { s.log.push(`subscribe ${url}`); return () => {}; });
  await relays.listen();
  s.up.delete('b');
  await relays.listen();
  assert.equal(s.log.filter((l) => l === 'subscribe b').length, 2);
  assert.equal(s.log.filter((l) => l === 'subscribe a').length, 1);
});

test('a dead relay is left alone for 30 seconds while the other works, and is tried at once when none does', async () => {
  const s = fakeSockets();
  let now = 1000;
  s.down.add('b');
  const relays = new SignerRelays(s, ['a', 'b'], () => () => {}, () => now);
  const tries = () => s.log.filter((l) => l === 'connect b').length;
  await relays.listen();
  await relays.listen();
  assert.equal(tries(), 1, 'every request would otherwise wait for its connect timeout');
  now += 30_001;
  await relays.listen();
  assert.equal(tries(), 2);
  s.up.delete('a');
  await relays.listen();
  assert.equal(tries(), 3);
});

test('two requests at once share one socket, and a replaced connection leaves none open', async () => {
  const s = fakeSockets();
  let release = () => {};
  s.holdConnects(new Promise((r) => { release = r; }));
  const relays = new SignerRelays(s, ['a'], () => () => {});
  const both = Promise.all([relays.listen(), relays.listen()]);
  relays.close();
  release();
  await both;
  assert.deepEqual(s.log, ['connect a', 'disconnect']);
  assert.equal(relays.alive, false);
});

test('the pairing link waits for the first relay, not for a second one that hangs', async () => {
  const s = fakeSockets();
  const connect = s.reconnect.bind(s);
  let release = () => {};
  const hang = new Promise<void>((r) => { release = r; });
  s.reconnect = async (url: string) => { if (url === 'b') await hang; return connect(url); };
  const subscribed: string[] = [];
  const relays = new SignerRelays(s, ['a', 'b'], (url) => { subscribed.push(url); return () => {}; });
  await relays.listenOnAny();
  assert.deepEqual(subscribed, ['a']);
  // A request waits for the second one: it may be the only relay that takes it.
  const ready = relays.listen();
  release();
  await ready;
  assert.deepEqual(subscribed, ['a', 'b']);
});

test('with no relay up, the wait ends and the connection is not alive', async () => {
  const s = fakeSockets();
  s.down.add('a').add('b');
  const relays = new SignerRelays(s, ['a', 'b'], () => () => {});
  await relays.listenOnAny();
  assert.equal(relays.alive, false);
});

test('publishTo answers per relay, in the order asked, and an unknown relay is a refusal', async () => {
  const manager = new RelayManager();
  const inner = manager as unknown as { relays: Map<string, unknown> };
  inner.relays.set('wss://other.example', { connected: true, publish: async () => 'other' });
  inner.relays.set('wss://small.example', { connected: true, publish: async () => { throw new Error('invalid: event too large: 66037'); } });
  inner.relays.set('wss://big.example', { connected: true, publish: async () => 'stored' });
  const results = await manager.publishTo(['wss://big.example', 'wss://small.example', 'wss://gone.example'], {});
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'rejected', 'rejected']);
  assert.match(String((results[1] as PromiseRejectedResult).reason), /too large/);
  assert.match(String((results[2] as PromiseRejectedResult).reason), /closed/);
});
