import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { createMemoryBackend, createSecretStore, isSecretUnreadable, putVerified, type SecretBackend } from './secure-store';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;

test('a value round-trips, and nothing in the backend holds it in plain text', async () => {
  const backend = createMemoryBackend();
  const store = createSecretStore(backend, subtle);
  const secret = 'nostr+walletconnect://abc?relay=wss://r&secret=' + 'f'.repeat(64);
  await store.put('wallet-config', secret);
  assert.equal(await store.get('wallet-config'), secret);

  for (const [key, value] of backend.map) {
    const text = JSON.stringify(value, (_k, v) =>
      v instanceof Uint8Array || v instanceof ArrayBuffer ? Buffer.from(v as ArrayBuffer).toString('latin1') : v
    );
    assert.ok(!String(text).includes('walletconnect'), `${key} holds the plain value`);
  }
});

test('the wrap key is non-extractable', async () => {
  const backend = createMemoryBackend();
  await createSecretStore(backend, subtle).put('x', 'y');
  const key = backend.map.get('wrap-key') as CryptoKey;
  assert.equal(key.extractable, false);
  await assert.rejects(subtle.exportKey('raw', key));
});

test('get of an absent name is null; delete removes the value but keeps the wrap key', async () => {
  const backend = createMemoryBackend();
  const store = createSecretStore(backend, subtle);
  assert.equal(await store.get('missing'), null);
  await store.put('a', '1');
  await store.put('b', '2');
  await store.delete('a');
  assert.equal(await store.get('a'), null);
  assert.equal(await store.get('b'), '2', 'the other secret is still readable');
  assert.ok(backend.map.has('wrap-key'));
});

test('each put uses a fresh IV', async () => {
  const backend = createMemoryBackend();
  const store = createSecretStore(backend, subtle);
  await store.put('a', 'same');
  const first = (backend.map.get('secret:a') as { iv: Uint8Array }).iv.slice();
  await store.put('a', 'same');
  const second = (backend.map.get('secret:a') as { iv: Uint8Array }).iv;
  assert.notDeepEqual(first, second);
});

test('two stores (two tabs) that both find no key end up with ONE wrap key, and both can read', async () => {
  const backend = createMemoryBackend();
  const tabA = createSecretStore(backend, subtle);
  const tabB = createSecretStore(backend, subtle);
  await Promise.all([tabA.put('a', 'from A'), tabB.put('b', 'from B')]);
  assert.equal(await tabB.get('a'), 'from A');
  assert.equal(await tabA.get('b'), 'from B');
});

test('a record that cannot be decrypted throws, it never reads as absent', async () => {
  const backend = createMemoryBackend();
  const store = createSecretStore(backend, subtle);
  await store.put('a', 'value');
  // Another key replaced the wrap key (profile damage): the record is now unreadable.
  backend.map.set('wrap-key', await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']));
  await assert.rejects(createSecretStore(backend, subtle).get('a'), (err) => isSecretUnreadable(err));
});

test('putVerified is false when the backend fails, so a caller keeps its plain copy', async () => {
  const failing: SecretBackend = {
    ...createMemoryBackend(),
    async put() {
      throw new Error('QuotaExceededError');
    },
  };
  assert.equal(await putVerified(createSecretStore(failing, subtle), 'a', 'v'), false);
  assert.equal(await putVerified(createSecretStore(createMemoryBackend(), subtle), 'a', 'v'), true);
});

test('a backend failure is not "unreadable": it may pass, so callers must not discard on it', async () => {
  const backend = createMemoryBackend();
  const store = createSecretStore(backend, subtle);
  await store.put('a', 'x');
  const failing = createSecretStore({ ...backend, get: async () => { throw new Error('IDB busy'); } }, subtle);
  await assert.rejects(failing.get('a'), (err) => !isSecretUnreadable(err));
});
