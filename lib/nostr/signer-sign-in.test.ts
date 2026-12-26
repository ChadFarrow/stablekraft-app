/**
 * Run with: npx tsx --test lib/nostr/signer-sign-in.test.ts
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTIONS_BY_PUBKEY_KEY, CONNECTION_KEY, PROVED_ACCOUNT_KEY, clearSignIn, clearUnusedConnections, savedSignIn } from './signer-sign-in';
import { ENCRYPTED_MARKER_KEY } from './nip46-app-keys';

const ACCOUNT = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const storage = (kept: Map<string, string>) => ({
  getItem: (k: string) => kept.get(k) ?? null,
  setItem: (k: string, v: string) => void kept.set(k, v),
  removeItem: (k: string) => void kept.delete(k),
});
const store = new Map<string, string>();
const tab = new Map<string, string>();
Object.assign(globalThis, { localStorage: storage(store), sessionStorage: storage(tab) });
const save = (c: object, account = ACCOUNT) => {
  const full = { signerUrl: 'nostrconnect://x', pubkey: account, ...c };
  store.set(CONNECTION_KEY, JSON.stringify(full));
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [account]: [full] }));
};
beforeEach(() => [store, tab].forEach((kept) => kept.clear()));

test('a remote-signer sign-in without the proof is old, and a bunker:// one is asked first', () => {
  save({});
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'old');
  assert.equal(savedSignIn(ACCOUNT, null), 'old', 'the login type was not recorded');
  save({ signerUrl: 'bunker://x' });
  assert.equal(savedSignIn(ACCOUNT, 'nsecbunker'), 'ask');
  store.clear();
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'old', 'its connection is gone, so nothing can prove it');
});

test('a proved sign-in holds, also after its saved connection expired or was cleared', () => {
  save({ proven: true, expiresAt: 1 });
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'holds');
  store.delete(CONNECTION_KEY);
  store.delete(CONNECTIONS_BY_PUBKEY_KEY);
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'holds');
});

test('the proof of another account does not count', () => {
  save({ proven: true }, OTHER);
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'old');
  store.set(PROVED_ACCOUNT_KEY, OTHER);
  assert.equal(savedSignIn(ACCOUNT, 'nip46'), 'old');
});

test('extension, NIP-55 and read-only sign-ins stay, whatever connection is saved beside them', () => {
  save({});
  for (const type of ['extension', 'nip55', 'nip05']) assert.equal(savedSignIn(ACCOUNT, type), 'holds', type);
  store.clear();
  assert.equal(savedSignIn(ACCOUNT, null), 'holds', 'no type and no connection');
});

test('a bunker:// signer that answers after the limit saves nothing and leaves no client open', async () => {
  const { proveSavedSignIn } = await import('./signer-reconnect');
  const { getUnifiedSigner } = await import('./signer');
  (globalThis as any).window = globalThis;
  const signer = getUnifiedSigner() as any;
  let closed = 0;
  const client = {
    getConnection: () => ({ signerUrl: 'bunker://x', token: 't', pubkey: ACCOUNT, proven: true, connected: true }),
    disconnect: async () => void closed++,
  };
  let answersAfter = 60;
  signer.ensureInitialized = () => new Promise((done) => setTimeout(done, answersAfter));
  signer.getNIP46Client = () => client;
  try {
    assert.equal(await proveSavedSignIn(ACCOUNT, 10), false);
    await new Promise((done) => setTimeout(done, 100));
    assert.equal(closed, 1);
    assert.equal(store.has(CONNECTION_KEY), false, 'the ended sign-in is not written back');

    answersAfter = 0;
    const signedIn = (account: string) => store.set('nostr_user', JSON.stringify({ nostrPubkey: account }));
    signedIn(OTHER);
    assert.equal(await proveSavedSignIn(OTHER, 1000), false, 'the signer holds another account');
    signedIn(ACCOUNT);
    answersAfter = 30;
    const signedOut = proveSavedSignIn(ACCOUNT, 1000);
    clearSignIn(ACCOUNT); // In another tab, before the signer answers
    assert.equal(await signedOut, false);
    assert.equal(store.has(CONNECTION_KEY), false, 'a sign-out in another tab stays a sign-out');
    assert.equal(closed, 2, 'and this tab keeps no signer open');
    signedIn(ACCOUNT);
    assert.equal(await proveSavedSignIn(ACCOUNT, 1000), true);
    assert.equal(savedSignIn(ACCOUNT, 'nsecbunker'), 'holds');
  } finally {
    delete (globalThis as any).window;
  }
});

// ---- the sign-out -------------------------------------------------------------

const LINK = `bunker://${'c'.repeat(64)}?relay=wss%3A%2F%2F127.0.0.1&secret=oncesecret`;
const row = (pubkey: string, more: object = {}) => ({ signerUrl: LINK, token: 'oncesecret', pubkey, proven: true, ...more });
/** Every value of this browser, as one text. */
const everything = () => [...store, ...tab].flat().join('\n');
const signedInWithBunker = (account = ACCOUNT) => {
  store.set('nostr_user', JSON.stringify({ id: 'u', nostrPubkey: account }));
  store.set('nostr_login_type', 'nsecbunker');
  store.set(PROVED_ACCOUNT_KEY, account);
  store.set('nostr_signer_asked_at', '1');
  store.set(CONNECTION_KEY, JSON.stringify(row(account)));
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [account]: [row(account), row(account, { token: 'older', expiresAt: 1 })] }));
  tab.set('nip46_pending_connection', JSON.stringify({ token: 'oncesecret', relayUrl: 'wss://127.0.0.1' }));
  // nostr-login keeps its own copy of a signer that was connected through its dialog.
  store.set('__nostrlogin_nip46', JSON.stringify({ pubkey: account, bunkerUrl: LINK }));
  for (const key of ['__nostrlogin_accounts', '__nostrlogin_recent']) store.set(key, JSON.stringify([{ pubkey: account, bunkerUrl: LINK }]));
};

test('a sign-out clears the saved signer connection in every place, and nothing else', () => {
  store.set('sk_data_saver', '1');
  store.set('nostr_favorites_mode', 'private');
  signedInWithBunker();
  clearSignIn();
  assert.deepEqual([...store], [['sk_data_saver', '1'], ['nostr_favorites_mode', 'private']]);
  assert.deepEqual([...tab], []);
});

test('a sign-out leaves the rows of another account as they are', () => {
  signedInWithBunker();
  const others = [row(OTHER, { signerUrl: 'wss://127.0.0.1', token: 'of the other' })];
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [OTHER]: others, [ACCOUNT]: [row(ACCOUNT)] }));
  const theirs = { pubkey: OTHER, relays: ['wss://127.0.0.1'] };
  store.set('__nostrlogin_recent', JSON.stringify([{ pubkey: ACCOUNT, bunkerUrl: LINK }, theirs]));
  clearSignIn(ACCOUNT);
  assert.deepEqual(JSON.parse(store.get(CONNECTIONS_BY_PUBKEY_KEY)!), { [OTHER]: others });
  assert.deepEqual(JSON.parse(store.get('__nostrlogin_recent')!), [theirs]);
  assert.ok(!everything().includes('oncesecret'));
});

test('a sign-out in a tab that shows an older sign-in clears both: its own, and the one that ends with it', () => {
  signedInWithBunker(OTHER); // Another tab signed in with another account after this one was opened
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [OTHER]: [row(OTHER)], [ACCOUNT]: [row(ACCOUNT)] }));
  clearSignIn(ACCOUNT);
  assert.ok(!everything().includes('oncesecret'), everything());
});

test('a second sign-out, a sign-out with nothing saved and one with a broken list do no harm', () => {
  signedInWithBunker();
  clearSignIn(ACCOUNT);
  clearSignIn(ACCOUNT);
  clearSignIn();
  assert.equal(store.size, 0);
  store.set(CONNECTIONS_BY_PUBKEY_KEY, `{"${ACCOUNT}": [{"signerUrl": "${LINK}`);
  clearSignIn(ACCOUNT);
  assert.equal(store.size, 0, 'nobody can read that list, so it goes');
});

/** Connections of two accounts, in every place that can hold one, with nobody signed in. */
const nobodySignedIn = (connectedAt: number) => {
  signedInWithBunker();
  for (const key of ['nostr_user', 'nostr_login_type', PROVED_ACCOUNT_KEY, 'nostr_signer_asked_at']) store.delete(key);
  store.set(CONNECTION_KEY, JSON.stringify(row(ACCOUNT, { connectedAt })));
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [ACCOUNT]: [row(ACCOUNT, { connectedAt })], [OTHER]: [row(OTHER, { connectedAt })] }));
};
const HOUR = 60 * 60_000;

test('a page load with nobody signed in clears every saved signer connection, and nothing else', () => {
  const kept = [['sk_data_saver', '1'], ['nostr_favorites_mode', 'private'], [ENCRYPTED_MARKER_KEY, '1']];
  for (const [key, value] of kept) store.set(key, value);
  nobodySignedIn(Date.now() - HOUR);
  clearUnusedConnections();
  assert.deepEqual([...store], kept);
  clearUnusedConnections();
  assert.deepEqual([...store], kept, 'a second load does no harm');
});

test('a page load with somebody signed in clears no connection, of that account or of another', () => {
  for (const type of ['nsecbunker', 'extension']) {
    nobodySignedIn(Date.now() - HOUR);
    store.set('nostr_user', JSON.stringify({ nostrPubkey: ACCOUNT }));
    store.set('nostr_login_type', type);
    const before = everything();
    clearUnusedConnections();
    assert.equal(everything(), before, type);
  }
});

test('the row of a pairing that another tab is finishing stays, until a later page load', () => {
  nobodySignedIn(Date.now() - 60_000);
  const pairing = store.get(CONNECTION_KEY);
  clearUnusedConnections();
  assert.deepEqual([...store], [[CONNECTION_KEY, pairing]]);
  for (const connectedAt of [Date.now() - 11 * 60_000, Date.now() + HOUR, undefined]) {
    store.set(CONNECTION_KEY, JSON.stringify(row(ACCOUNT, { connectedAt })));
    clearUnusedConnections();
    assert.equal(store.size, 0, `connected at ${connectedAt}`);
  }
});

test('a page load with nobody signed in also clears rows that nobody can read', () => {
  for (const key of [CONNECTION_KEY, CONNECTIONS_BY_PUBKEY_KEY, '__nostrlogin_accounts']) store.set(key, `{"${ACCOUNT}": [{"signerUrl": "${LINK}`);
  clearUnusedConnections();
  assert.equal(store.size, 0);
});
