/**
 * How long a saved remote signer stays: 7 days after its signer last answered for the account.
 * Run with: npm run test:one -- lib/nostr/nip46-renewal.test.ts
 */

import { test, beforeEach, afterEach, mock } from 'node:test';
import assert from 'node:assert/strict';
import { finalizeEvent, generateSecretKey, getPublicKey } from 'nostr-tools';
import { CONNECTIONS_BY_PUBKEY_KEY, CONNECTION_KEY, clearSignIn } from './signer-sign-in';
import { loadNIP46Connection, takeRenewalTurn, saveNIP46Connection, type NIP46Connection } from './nip46-storage';

const DAY = 24 * 60 * 60 * 1000;
const START = 1_800_000_000_000;
const accountSk = generateSecretKey();
const ACCOUNT = getPublicKey(accountSk);
const otherSk = generateSecretKey();
const OTHER = getPublicKey(otherSk);
const SIGNER = getPublicKey(generateSecretKey());
const RELAY = 'wss://127.0.0.1:1';

/** Amber pairs over nostrconnect:// and is saved with its relay. A bunker:// link is saved as it is. */
const amber: NIP46Connection = { signerUrl: RELAY, token: 'a1'.repeat(16), pubkey: ACCOUNT, connected: true, relays: [RELAY], signerAppPubkey: SIGNER, proven: true };
const bunker: NIP46Connection = { ...amber, signerUrl: `bunker://${SIGNER}?relay=${encodeURIComponent(RELAY)}&secret=${'b2'.repeat(16)}`, token: 'b2'.repeat(16), relayUrl: RELAY };
const both = { amber, bunker };

const store = new Map<string, string>();
const localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
  removeItem: (k: string) => void store.delete(k),
};
const sessionStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };

/** What the signer does with a request. The relays are up unless `relayUp` is false. */
type Answer = (method: string, params: string[]) => Promise<unknown>;
const answers = (account: string, sk: Uint8Array): Answer => async (method, params) =>
  method === 'get_public_key' ? account : method === 'sign_event' ? JSON.stringify(finalizeEvent(JSON.parse(params[0]), sk)) : 'ack';
const awake = answers(ACCOUNT, accountSk);
const silent: Answer = async () => { throw new Error('Request timeout: no response from the signer'); };
let signer: Answer = awake;
let relayUp = true;
let asked: string[] = [];

const later = (days: number) => mock.timers.setTime(START + days * DAY);
const settled = () => new Promise((done) => setImmediate(done));
const rows = () => ({
  current: JSON.parse(store.get(CONNECTION_KEY) ?? 'null'),
  list: JSON.parse(store.get(CONNECTIONS_BY_PUBKEY_KEY) ?? '{}')[ACCOUNT] ?? [],
});
const signIn = (connection: NIP46Connection, loginType = 'nip46') => {
  store.set('nostr_user', JSON.stringify({ id: 'u', nostrPubkey: ACCOUNT }));
  store.set('nostr_login_type', loginType);
  saveNIP46Connection({ ...connection });
};
/** What logout() in NostrContext does to the saved sign-in. */
const signOut = () => clearSignIn(ACCOUNT);

/** A page load: the saved connection, if it is still there, and its restore. */
async function pageLoad() {
  const { restoreSigner } = await import('./nip46-client');
  const saved = loadNIP46Connection(ACCOUNT);
  assert.ok(saved, 'the saved connection is there');
  const client = await restoreSigner(saved, ACCOUNT);
  await settled();
  return client;
}

let restoreProto: () => void;
beforeEach(async () => {
  store.clear();
  signer = awake;
  relayUp = true;
  asked = [];
  Object.assign(globalThis, { localStorage, sessionStorage, window: globalThis });
  const { NIP46Client } = await import('./nip46-client');
  const proto = NIP46Client.prototype as any;
  const { startRelayConnection, sendRequest } = proto;
  proto.startRelayConnection = async function () {
    this.relayClient = { disconnect: async () => {} };
    this.signerRelays = { alive: relayUp, urls: [RELAY] };
  };
  proto.sendRequest = (method: string, params: string[]) => {
    asked.push(method);
    return signer(method, params);
  };
  restoreProto = () => Object.assign(proto, { startRelayConnection, sendRequest });
  mock.timers.enable({ apis: ['Date'], now: START });
});
afterEach(() => {
  mock.timers.reset();
  restoreProto();
  delete (globalThis as any).window;
});

for (const [name, connection] of Object.entries(both)) {
  test(`${name}: a page load on day 6 keeps the signer until day 13, and 8 days without use end it`, async () => {
    signIn(connection);
    later(6);
    await pageLoad();
    later(12);
    assert.equal(loadNIP46Connection(ACCOUNT)?.token, connection.token, '6 days, a page load, 6 days');
    await pageLoad();
    later(12 + 8);
    assert.equal(loadNIP46Connection(ACCOUNT), null, '8 days without use');
  });

  test(`${name}: a signer that does not answer, or names another account, renews nothing`, async () => {
    signIn(connection);
    const before = rows();
    later(6);
    for (const answer of [silent, answers(OTHER, otherSk)]) {
      signer = answer;
      await pageLoad().catch(() => null);
      await settled();
      assert.deepEqual(rows(), before);
    }
  });

  test(`${name}: a sign-out in another tab stays a sign-out when the answer comes after it`, async () => {
    signIn(connection);
    later(6);
    signer = async (method, params) => {
      if (method === 'get_public_key') signOut();
      return awake(method, params);
    };
    const client = await pageLoad();
    assert.ok(asked.includes('get_public_key'), 'the signer was asked');
    assert.deepEqual([...store], [], 'the answer writes nothing back');
    await client.signEvent({ kind: 1, tags: [], content: '', created_at: 1 } as any);
    assert.deepEqual([...store], [], 'also when this tab signs once more');
  });

  test(`${name}: a renewal changes the time of its own row and nothing else`, async () => {
    signIn({ ...connection, token: 'older pairing', connectedAt: START - DAY });
    signIn({ ...connection, connectedAt: START });
    const before = rows();
    assert.equal(before.list.length, 2);
    later(3);
    await pageLoad();
    const expiresAt = START + 10 * DAY;
    assert.deepEqual(rows(), {
      current: { ...before.current, expiresAt },
      list: before.list.map((row: { token: string }) => (row.token === connection.token ? { ...row, expiresAt } : row)),
    });
  });
}

// Until 2026-12-26 the restore of a nostrconnect:// sign-in first waited 5 s in 50 timers, for a relay that nobody
// opened. A browser gives a hidden tab one timer a second: 50 s, and a shorter visit did not count as use.
test('a restore asks the signer at once: no timer stands before the question', async () => {
  for (const connection of Object.values(both)) {
    signIn(connection);
    later(6);
    asked = [];
    mock.timers.reset();
    mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START + 6 * DAY }); // No setTimeout fires in here
    void pageLoad();
    for (let i = 0; i < 20; i++) await settled();
    assert.ok(asked.includes('get_public_key'), connection.signerUrl.split(':')[0]);
    assert.equal(rows().current.expiresAt, START + 13 * DAY);
  }
});

test('a new pairing for the same account is left alone by a late answer to the old one', async () => {
  signIn(amber);
  later(6);
  signer = async (method, params) => {
    if (method === 'get_public_key') {
      signIn({ ...amber, token: 'the new pairing' }); // "Sign in again", with no sign-out before it
      later(6.5);
    }
    return awake(method, params);
  };
  await pageLoad();
  assert.equal(rows().current.token, 'the new pairing');
  assert.deepEqual(rows().list.map((row: { expiresAt: number }) => (row.expiresAt - START) / DAY).sort((a: number, b: number) => a - b), [7, 13]);
});

test('a row that is gone is not written back, and the current one is not made from the list', async () => {
  signIn(amber);
  store.delete(CONNECTION_KEY); // The sign-in dialog clears it when it opens; the sign-in stays
  later(6);
  await pageLoad();
  assert.equal(store.has(CONNECTION_KEY), false);
  assert.equal(rows().list[0].expiresAt, START + 13 * DAY, 'the sign-in goes on with its row in the list');
  signer = async (method, params) => {
    store.delete(CONNECTIONS_BY_PUBKEY_KEY);
    return awake(method, params);
  };
  await pageLoad();
  assert.deepEqual(rows(), { current: null, list: [] });
});

test('a connection that ran out stays gone, also when its open tab still signs', async () => {
  signIn(amber);
  const client = await pageLoad();
  const { list } = rows();
  later(8);
  await client.signEvent({ kind: 1, tags: [], content: '', created_at: 1 } as any);
  assert.equal(loadNIP46Connection(ACCOUNT), null);
  assert.deepEqual(rows(), { current: null, list });
});

test('a signer that sleeps at the page load and signs later is in use', async () => {
  signIn(amber);
  later(6);
  signer = silent;
  const client = await pageLoad();
  assert.equal(rows().current.expiresAt, START + 7 * DAY);
  signer = answers(ACCOUNT, otherSk);
  await client.signEvent({ kind: 1, tags: [], content: 'x', created_at: 1 } as any).catch(() => null);
  assert.equal(rows().current.expiresAt, START + 7 * DAY, 'an event that another account signed does not count');
  signer = awake;
  await client.signEvent({ kind: 1, tags: [], content: 'x', created_at: 1 } as any);
  assert.equal(rows().current.expiresAt, START + 13 * DAY);
  assert.equal(rows().list[0].expiresAt, START + 13 * DAY);
});

test('a relay that is down renews nothing, and the signer is not asked through it', async () => {
  signIn(amber);
  const before = rows();
  later(6);
  relayUp = false;
  await pageLoad();
  assert.deepEqual(rows(), before);
  assert.deepEqual(asked, []);
});

test('a page load of another kind of sign-in does not renew the signer beside it', async () => {
  signIn(amber, 'extension');
  const before = rows();
  later(6);
  await pageLoad();
  assert.deepEqual(rows(), before);
});

test('a visit asks the signer once a day, and never for a connection that ended', async () => {
  signIn(amber);
  const due = [0, 0.9, 1.1, 6.9, 8].map((day) => (later(day), takeRenewalTurn(ACCOUNT)));
  assert.deepEqual(due, [false, false, true, true, false]);
  assert.equal(takeRenewalTurn(OTHER), false);
  signIn(amber);
  later(10);
  assert.equal(takeRenewalTurn(ACCOUNT), true);
  await pageLoad();
  assert.equal(takeRenewalTurn(ACCOUNT), false);
});

test('a signer that stays silent is asked by a visit once an hour, also from another tab or after a page load', () => {
  signIn(amber);
  const HOUR = 1 / 24;
  const asks = [2, 2.001, 2 + 0.9 * HOUR, 2 + 1.1 * HOUR, 2 + 1.2 * HOUR, 3].map((day) => (later(day), takeRenewalTurn(ACCOUNT)));
  assert.deepEqual(asks, [true, false, false, true, false, true]);
  // The clock of the device went back: the time of the last question lies ahead, and must not block for days.
  later(1.5);
  assert.equal(takeRenewalTurn(ACCOUNT), true);
});

test('a connection without the proof gets no new time', async () => {
  signIn({ ...bunker, proven: undefined }, 'nsecbunker');
  const before = rows();
  later(6);
  await pageLoad();
  assert.deepEqual(rows(), before);
});

test('"Reconnect signer": a signer that does not answer renews nothing, and an ended one says what to do', async () => {
  const { reconnectSignerManually } = await import('./signer-reconnect');
  signIn(amber);
  const before = rows();
  later(6);
  signer = silent;
  const asleep = await reconnectSignerManually();
  assert.deepEqual([asleep.success, asleep.ended], [false, undefined]);
  assert.deepEqual(rows(), before);

  const { resetUnifiedSigner } = await import('./signer');
  await resetUnifiedSigner();
  later(8);
  const ended = await reconnectSignerManually();
  assert.deepEqual([ended.success, ended.ended], [false, true]);
  assert.match(ended.error ?? '', /7 days without use.*Log out, then sign in with your signer again.*disconnects your wallet/);
});
