/**
 * Run with: npx tsx --test lib/nostr/signer-sign-in.test.ts
 */

import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { CONNECTIONS_BY_PUBKEY_KEY, CONNECTION_KEY, PROVED_ACCOUNT_KEY, savedSignIn } from './signer-sign-in';

const ACCOUNT = 'a'.repeat(64);
const OTHER = 'b'.repeat(64);
const store = new Map<string, string>();
(globalThis as any).localStorage = {
  getItem: (k: string) => store.get(k) ?? null,
  setItem: (k: string, v: string) => void store.set(k, v),
};
const save = (c: object, account = ACCOUNT) => {
  const full = { signerUrl: 'nostrconnect://x', pubkey: account, ...c };
  store.set(CONNECTION_KEY, JSON.stringify(full));
  store.set(CONNECTIONS_BY_PUBKEY_KEY, JSON.stringify({ [account]: [full] }));
};
beforeEach(() => store.clear());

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
