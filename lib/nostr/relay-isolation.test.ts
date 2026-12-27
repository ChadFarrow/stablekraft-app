/**
 * Pointing the build at a local relay must isolate it. Nothing else here does.
 *
 * The hole this pins was found by watching the WebSocket connections a real
 * page opened: the favorites READ went to 127.0.0.1 as intended, and the union
 * in the publish path added the user's real NIP-65 relays straight back. A
 * "local" test would have published a real event under a real key to real
 * relays — on a replaceable event that keeps no history — and it fails SILENTLY,
 * because the publish succeeds and looks exactly like the test working.
 */

import test, { before } from 'node:test';
import assert from 'node:assert/strict';

import { installNodeWebSocket } from './node-websocket';
import { RelayManager, noteRelays, relaysAreIsolated, resolvePublishRelays } from './relay';

// The connect cases below aim at a relay that is deliberately not listening.
// Undici's WebSocket re-fires `error` from inside the `close()` that
// `nostr-tools` >= 2.25.2 calls in its own `onerror`, which recurses until the
// stack is gone, so hand it `ws` instead. See lib/nostr/node-websocket.ts.
before(async () => {
  await installNodeWebSocket();
});

const LOCAL = 'ws://127.0.0.1:7777';
/** A real NIP-65 list, which is what makes the union dangerous. */
const USER_RELAYS = ['wss://relay.damus.io', 'wss://nos.lol'];

const withEnv = (value: string | undefined, fn: () => void) => {
  const had = process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  const hadWindow = 'window' in globalThis;
  // getDefaultRelays reads the env var only in a browser.
  if (!hadWindow) (globalThis as any).window = {};
  if (value === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  else process.env.NEXT_PUBLIC_NOSTR_RELAYS = value;
  try {
    fn();
  } finally {
    if (had === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
    else process.env.NEXT_PUBLIC_NOSTR_RELAYS = had;
    if (!hadWindow) delete (globalThis as any).window;
  }
};

test('a loopback relay set isolates the app, and the union does NOT reopen it', () => {
  withEnv(LOCAL, () => {
    assert.equal(relaysAreIsolated(), true);
    const relays = resolvePublishRelays(USER_RELAYS);
    assert.deepEqual(relays, [LOCAL]);
    // The assertion that matters: not one real relay survived.
    assert.equal(
      relays.some((r) => r.startsWith('wss://')),
      false,
      'a real relay in the publish set means a local test publishes for real'
    );
  });
});

test('several loopback relays still count as isolated', () => {
  withEnv('ws://127.0.0.1:7777,ws://localhost:8888', () => {
    assert.equal(relaysAreIsolated(), true);
    assert.equal(resolvePublishRelays(USER_RELAYS).length, 2);
  });
});

test('ONE real relay in the set means not isolated, and the union is restored', () => {
  // Half-isolation is not isolation. If a real relay is configured the user
  // meant to reach the network, so their own relays belong in the set.
  withEnv(`${LOCAL},wss://relay.damus.io`, () => {
    assert.equal(relaysAreIsolated(), false);
    assert.equal(resolvePublishRelays(USER_RELAYS).includes('wss://nos.lol'), true);
  });
});

test('with no override, production behaviour is unchanged', () => {
  // The regression guard for the fix itself: normal builds must still union the
  // user's relays with the defaults, or a NIP-65 list stops being used at all.
  withEnv(undefined, () => {
    assert.equal(relaysAreIsolated(), false);
    const relays = resolvePublishRelays(USER_RELAYS);
    for (const r of USER_RELAYS) assert.equal(relays.includes(r), true);
    assert.ok(relays.length > USER_RELAYS.length, 'defaults are still unioned in');
  });
});

test('a note goes to the signer\'s relays, the four shared ones and Chad\'s relay, each once', () => {
  const shared = ['wss://relay.fountain.fm', 'wss://relay.primal.net', 'wss://nos.lol', 'wss://relay.damus.io', 'wss://chadf.nostr1.com'];
  withEnv(undefined, () => {
    assert.deepEqual(noteRelays(), shared);
    assert.deepEqual(noteRelays(['wss://mine.example', 'wss://nos.lol/']), [
      'wss://mine.example', 'wss://nos.lol', ...shared.filter((r) => r !== 'wss://nos.lol'),
    ]);
  });
  // A public list in the env var is not a local test: the notes still go out.
  withEnv('wss://one.example', () => assert.deepEqual(noteRelays(), shared));
});

test('a note stays on the local relay of an isolated build, in a server route too', () => {
  const had = process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  process.env.NEXT_PUBLIC_NOSTR_RELAYS = LOCAL;
  try {
    assert.equal('window' in globalThis, false, 'this case is about the server');
    assert.deepEqual(noteRelays(USER_RELAYS), [LOCAL]);
  } finally {
    if (had === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
    else process.env.NEXT_PUBLIC_NOSTR_RELAYS = had;
  }
});

/** A manager with open stand-in sockets; `sent` holds the URL of each relay that got an event. */
const managerWith = (urls: string[]) => {
  const manager = new RelayManager() as any;
  const sent: string[] = [];
  for (const url of urls) {
    manager.relays.set(url, { connected: true, close() {}, publish: async () => { sent.push(url); return 'ok'; } });
    manager.configs.set(url, { url, read: false, write: true });
  }
  return { manager: manager as RelayManager, sent };
};

test('an isolated build publishes to the local relay only, also from a path that connected the real ones', async () => {
  // Most publishers build their own union with the account's relays, and never ask resolvePublishRelays.
  await withEnvAsync(LOCAL, async () => {
    const { manager, sent } = managerWith([...USER_RELAYS, LOCAL]);
    assert.equal((await manager.publish({})).length, 1);
    assert.deepEqual(sent, [LOCAL]);
    const none = managerWith(USER_RELAYS);
    assert.deepEqual(await none.manager.publish({}), [], 'no local relay: nothing goes out, and it reads as not stored');
    assert.deepEqual(none.sent, []);
    // A request to a remote signer is no event of the app, and the signer listens on real relays.
    const signer = managerWith(USER_RELAYS);
    await signer.manager.publishTo([USER_RELAYS[0]], {});
    assert.deepEqual(signer.sent, [USER_RELAYS[0]]);
  });
});

test('the same in a server route (Follow, Edit profile)', async () => {
  const had = process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  process.env.NEXT_PUBLIC_NOSTR_RELAYS = LOCAL;
  try {
    assert.equal('window' in globalThis, false, 'this case is about the server');
    const { manager, sent } = managerWith(USER_RELAYS);
    await manager.publish({});
    assert.deepEqual(sent, []);
  } finally {
    if (had === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
    else process.env.NEXT_PUBLIC_NOSTR_RELAYS = had;
  }
});

test('production publishes to every connected relay, as before', async () => {
  for (const value of [undefined, '', 'wss://one.example', `${LOCAL},wss://one.example`]) {
    await withEnvAsync(value, async () => {
      const { manager, sent } = managerWith([...USER_RELAYS, 'wss://one.example']);
      assert.equal((await manager.publish({})).length, 3, String(value));
      assert.deepEqual(sent, [...USER_RELAYS, 'wss://one.example']);
    });
  }
});

test('a loopback relay is still dropped from a USER relay list', () => {
  // filterReachableRelays keeps doing its job on data we did not write: a
  // localhost entry in someone's NIP-65 list is junk, not a test instruction.
  withEnv(undefined, () => {
    assert.equal(resolvePublishRelays(['ws://127.0.0.1:7777']).includes(LOCAL), false);
  });
});

/** `withEnv` for a test that awaits. Restoring in a `finally` around the await. */
const withEnvAsync = async (value: string | undefined, fn: () => Promise<void>) => {
  const had = process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  const hadWindow = 'window' in globalThis;
  if (!hadWindow) (globalThis as any).window = {};
  if (value === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
  else process.env.NEXT_PUBLIC_NOSTR_RELAYS = value;
  try {
    await fn();
  } finally {
    if (had === undefined) delete process.env.NEXT_PUBLIC_NOSTR_RELAYS;
    else process.env.NEXT_PUBLIC_NOSTR_RELAYS = had;
    if (!hadWindow) delete (globalThis as any).window;
  }
};

/**
 * The refusal we care about, as opposed to "nothing was listening".
 *
 * The manager is ALWAYS disconnected. A live socket keeps the event loop alive
 * and `node --test` waits for it to drain, so a missing `disconnectAll` here
 * does not fail the test — it hangs the whole run.
 */
const wasRefusedAsUnreachable = async (url: string): Promise<boolean> => {
  const manager = new RelayManager();
  try {
    await manager.connect(url, { write: true, timeout: 300 });
    return false;
  } catch (err) {
    return /Skipping unreachable relay/.test((err as Error).message);
  } finally {
    await manager.disconnectAll().catch(() => {});
  }
};

test('RelayManager.connect accepts the CONFIGURED local relay', async () => {
  // The third place that stripped loopback, and the one that cost a test cycle.
  // Reads go through SimplePool and worked, so the app came up, seeded its mode
  // off the wire and reconciled — while every publish failed HERE and surfaced
  // as "Couldn't reach the relays", with the relay running and answering reads
  // on the very same URL.
  //
  // Whether anything is listening is not the assertion: a connection refused is
  // a fine outcome in CI. Being rejected before the attempt is the bug.
  await withEnvAsync(LOCAL, async () => {
    assert.equal(
      await wasRefusedAsUnreachable(LOCAL),
      false,
      'the configured local relay was refused before a connection was attempted'
    );
  });
});

test('an UNCONFIGURED loopback relay is still refused', async () => {
  // The guard keeps its real job: a loopback URL in a relay list we did not
  // write is junk and will never answer. Only the one we were pointed at is
  // exempt, and pointing at one relay does not exempt every other.
  await withEnvAsync(LOCAL, async () => {
    assert.equal(await wasRefusedAsUnreachable('ws://localhost:9999'), true);
  });
});
