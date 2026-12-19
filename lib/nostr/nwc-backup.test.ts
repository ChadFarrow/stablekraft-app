/**
 * Run with: npm run test:one -- lib/nostr/nwc-backup.test.ts
 * (repo has no jest/vitest — node:test + tsx is the pattern)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';

// Before anything that can open a socket: a publish under test must never reach a public relay.
import '../../scripts/loopback-only.cjs';

import {
  buildReadRelays,
  parseBackupPayload,
  buildBackupPayload,
  readNwcUriFromConfig,
} from './nwc-backup';

test('buildReadRelays unions write relays with defaults, write relays first', () => {
  const result = buildReadRelays(
    ['wss://outbox.example'],
    ['wss://default-a', 'wss://default-b']
  );
  assert.deepEqual(result, ['wss://outbox.example', 'wss://default-a', 'wss://default-b']);
});

test('buildReadRelays dedupes overlap without reordering', () => {
  const result = buildReadRelays(
    ['wss://shared', 'wss://outbox'],
    ['wss://shared', 'wss://default']
  );
  assert.deepEqual(result, ['wss://shared', 'wss://outbox', 'wss://default']);
});

test('buildReadRelays still returns defaults when NIP-65 has not hydrated', () => {
  // The case the union exists for: fresh sign-in, write relays not loaded yet.
  const result = buildReadRelays([], ['wss://default-a', 'wss://default-b']);
  assert.deepEqual(result, ['wss://default-a', 'wss://default-b']);
});

test('buildReadRelays caps at 20 relays', () => {
  const many = Array.from({ length: 30 }, (_, i) => `wss://relay-${i}`);
  assert.equal(buildReadRelays(many, ['wss://extra']).length, 20);
});

test('buildReadRelays drops empty entries', () => {
  assert.deepEqual(buildReadRelays(['', 'wss://a'], ['']), ['wss://a']);
});

test('payload round-trips the uri', () => {
  const uri = 'nostr+walletconnect://abc?relay=wss%3A%2F%2Frelay.example&secret=deadbeef';
  assert.equal(parseBackupPayload(buildBackupPayload(uri)), uri);
});

test('parseBackupPayload rejects junk rather than returning it', () => {
  assert.equal(parseBackupPayload('not json'), null);
  assert.equal(parseBackupPayload('{}'), null);
  assert.equal(parseBackupPayload('{"uri":""}'), null);
  assert.equal(parseBackupPayload('{"uri":123}'), null);
  // A tombstone decrypts to nothing; must not surface as a connection string.
  assert.equal(parseBackupPayload(''), null);
});

test('readNwcUriFromConfig pulls nwcUrl from a bitcoin-connect NWC config', () => {
  const config = JSON.stringify({
    connectorName: 'NWC',
    connectorType: 'nwc.generic',
    nwcUrl: 'nostr+walletconnect://abc',
  });
  assert.equal(readNwcUriFromConfig(config), 'nostr+walletconnect://abc');
});

test('readNwcUriFromConfig returns null for an extension connection', () => {
  // Extension configs carry no nwcUrl — there is nothing to back up, and the
  // save offer must not appear for them.
  const config = JSON.stringify({
    connectorName: 'Browser Extension',
    connectorType: 'extension.generic',
  });
  assert.equal(readNwcUriFromConfig(config), null);
});

test('readNwcUriFromConfig tolerates absent or corrupt config', () => {
  assert.equal(readNwcUriFromConfig(null), null);
  assert.equal(readNwcUriFromConfig('{oops'), null);
});

test('the backup is for an account that the signer proved: not for a NIP-05 name, also with an extension', async () => {
  const { backupAccess } = await import('./nwc-backup');
  const { getUnifiedSigner } = await import('./signer');
  const signer = getUnifiedSigner() as any;
  const before = (globalThis as any).localStorage;
  let login: string | null = 'extension';
  (globalThis as any).localStorage = { getItem: (k: string) => (k === 'nostr_login_type' ? login : null) };
  Object.assign(signer, { ensureInitialized: async () => {}, supportsNip44: () => true, getSignerType: () => 'nip07', getNIP46Client: () => null });
  try {
    assert.equal(await backupAccess('a'.repeat(64)), 'ok');
    for (const other of ['nip05', 'something-new', null]) {
      login = other;
      assert.equal(await backupAccess('a'.repeat(64)), 'unsupported', String(other));
    }
  } finally {
    (globalThis as any).localStorage = before;
  }
});

test('a backup that another account signed is not published', async () => {
  const { deleteNwcBackup } = await import('./nwc-backup');
  const { getUnifiedSigner } = await import('./signer');
  const signer = getUnifiedSigner() as any;
  Object.assign(signer, { ensureInitialized: async () => {}, signEvent: async (e: any) => ({ ...e, pubkey: 'b'.repeat(64) }) });
  // Before any relay: with the check after the connect this says that no relay could be reached.
  await assert.rejects(deleteNwcBackup('a'.repeat(64)), /another account/);
});
