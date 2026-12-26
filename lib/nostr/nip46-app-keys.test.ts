import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto, randomBytes } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { createMemoryBackend, createSecretStore, SecretUnreadableError, type SecretBackend } from '../secure-store';
import {
  AppKeyStore,
  ENCRYPTED_MARKER_KEY,
  LEGACY_APP_KEY,
  LEGACY_HISTORY_KEY,
  MAX_KEYPAIR_HISTORY,
  NIP46_KEYS_NOT_LOADED,
  type AppKeyPair,
} from './nip46-app-keys';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const ROOT = join(__dirname, '..', '..');

function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (k: string) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

let generated = 0;
function generate() {
  generated++;
  return { privateKey: randomBytes(32).toString('hex'), publicKey: randomBytes(32).toString('hex') };
}
function keyPair(createdAt: number): AppKeyPair {
  return { ...generate(), createdAt };
}

function makeStore(seed: Record<string, string> = {}, backend: SecretBackend = createMemoryBackend()) {
  const storage = memoryStorage(seed);
  const store = createSecretStore(backend, subtle);
  return { storage, backend, store, keys: new AppKeyStore({ storage, store, generate, now: () => 1000 }) };
}

function noPrivateKeyIn(storage: { map: Map<string, string> }, privateKey: string) {
  for (const [k, v] of storage.map) assert.ok(!v.includes(privateKey), `${k} holds a private key`);
}

test('plain keys migrate on load: same current key, history trimmed to the current + 1, no plain copy left', async () => {
  const current = keyPair(30);
  const history = [current, keyPair(20), keyPair(10), keyPair(5)];
  const { storage, keys } = makeStore({
    [LEGACY_APP_KEY]: JSON.stringify(current),
    [LEGACY_HISTORY_KEY]: JSON.stringify(history),
  });
  await keys.ensureLoaded();
  assert.deepEqual(keys.getOrCreate(), current, 'the same key: no re-pair with the bunker');
  const kept = keys.getHistory();
  assert.equal(kept.length, MAX_KEYPAIR_HISTORY);
  assert.deepEqual(kept.map((k) => k.createdAt), [30, 20]);
  assert.equal(storage.getItem(LEGACY_APP_KEY), null);
  assert.equal(storage.getItem(LEGACY_HISTORY_KEY), null);
  assert.equal(storage.getItem(ENCRYPTED_MARKER_KEY), '1');
  for (const k of history) noPrivateKeyIn(storage, k.privateKey);
});

test('after migration a new page (new AppKeyStore) loads the same key from the encrypted store', async () => {
  const current = keyPair(30);
  const backend = createMemoryBackend();
  const first = makeStore({ [LEGACY_APP_KEY]: JSON.stringify(current) }, backend);
  await first.keys.ensureLoaded();

  const reload = new AppKeyStore({ storage: first.storage, store: createSecretStore(backend, subtle), generate });
  await reload.ensureLoaded();
  assert.deepEqual(reload.getOrCreate(), current);
});

test('NOT LOADED IS NOT ABSENT: with the marker set and no load yet, getOrCreate throws and makes no key', async () => {
  const backend = createMemoryBackend();
  const first = makeStore({}, backend);
  await first.keys.ensureLoaded();
  const key = first.keys.getOrCreate();
  await first.keys.flush();
  assert.equal(first.storage.getItem(ENCRYPTED_MARKER_KEY), '1');

  const before = generated;
  const reload = new AppKeyStore({ storage: first.storage, store: createSecretStore(backend, subtle), generate });
  assert.throws(() => reload.getOrCreate(), new RegExp(NIP46_KEYS_NOT_LOADED));
  assert.equal(generated, before, 'no new key was made');
  await reload.ensureLoaded();
  assert.deepEqual(reload.getOrCreate(), key);
});

test('a plain key is usable synchronously before the load, and the load then migrates it', async () => {
  const current = keyPair(30);
  const { storage, keys } = makeStore({ [LEGACY_APP_KEY]: JSON.stringify(current) });
  assert.deepEqual(keys.getOrCreate(), current);
  await keys.ensureLoaded();
  assert.equal(storage.getItem(LEGACY_APP_KEY), null);
  assert.deepEqual(keys.getOrCreate(), current);
});

test('nothing anywhere: a new key is made once and stored encrypted', async () => {
  const { storage, keys } = makeStore();
  await keys.ensureLoaded();
  const key = keys.getOrCreate();
  assert.deepEqual(keys.getOrCreate(), key);
  await keys.flush();
  assert.equal(storage.getItem(ENCRYPTED_MARKER_KEY), '1');
  noPrivateKeyIn(storage, key.privateKey);
});

test('an encrypted record that cannot be read rejects the load and makes no key', async () => {
  const backend = createMemoryBackend();
  const first = makeStore({}, backend);
  await first.keys.ensureLoaded();
  first.keys.getOrCreate();
  await first.keys.flush();
  const broken = { ...createSecretStore(backend, subtle), get: async () => { throw new Error('decrypt failed'); } };
  const before = generated;
  const reload = new AppKeyStore({ storage: first.storage, store: broken, generate });
  await assert.rejects(reload.ensureLoaded());
  assert.throws(() => reload.getOrCreate(), new RegExp(NIP46_KEYS_NOT_LOADED));
  assert.equal(generated, before);
});

test('a NEW pairing gets past an unreadable record: it is deleted and a new key is stored', async () => {
  const backend = createMemoryBackend();
  const first = makeStore({}, backend);
  await first.keys.ensureLoaded();
  const old = first.keys.getOrCreate();
  await first.keys.flush();
  let broken = true;
  const real = createSecretStore(backend, subtle);
  const flaky = { ...real, get: async (name: string) => { if (broken) throw new SecretUnreadableError('decrypt failed'); return real.get(name); } };
  const reload = new AppKeyStore({ storage: first.storage, store: flaky, generate });
  await reload.ensureLoadedForNewPairing();
  broken = false;
  const fresh = reload.getOrCreate();
  assert.notEqual(fresh.privateKey, old.privateKey);
  await reload.flush();
  const next = new AppKeyStore({ storage: first.storage, store: real, generate });
  await next.ensureLoaded();
  assert.equal(next.getOrCreate().privateKey, fresh.privateKey, 'the new key is the one stored');
  assert.equal(first.storage.map.get(ENCRYPTED_MARKER_KEY), '1');
  noPrivateKeyIn(first.storage, fresh.privateKey);
});

test('a NEW pairing does not discard the record on a backend error that may pass', async () => {
  const backend = createMemoryBackend();
  const first = makeStore({}, backend);
  await first.keys.ensureLoaded();
  const old = first.keys.getOrCreate();
  await first.keys.flush();
  const real = createSecretStore(backend, subtle);
  const busy = { ...real, get: async () => { throw new Error('IDB busy'); } };
  const reload = new AppKeyStore({ storage: first.storage, store: busy, generate });
  await assert.rejects(reload.ensureLoadedForNewPairing(), /IDB busy/);
  const next = new AppKeyStore({ storage: first.storage, store: real, generate });
  await next.ensureLoaded();
  assert.equal(next.getOrCreate().privateKey, old.privateKey, 'the saved key is still there');
});

test('setCurrent and clearCurrent before the load throw NOT LOADED and leave the saved keys alone', async () => {
  const backend = createMemoryBackend();
  const first = makeStore({}, backend);
  await first.keys.ensureLoaded();
  const old = first.keys.getOrCreate();
  await first.keys.flush();
  const real = createSecretStore(backend, subtle);
  const reload = new AppKeyStore({ storage: first.storage, store: real, generate });
  assert.throws(() => reload.setCurrent(keyPair(5)), new RegExp(NIP46_KEYS_NOT_LOADED));
  assert.throws(() => reload.clearCurrent(), new RegExp(NIP46_KEYS_NOT_LOADED));
  await reload.flush();
  const next = new AppKeyStore({ storage: first.storage, store: real, generate });
  await next.ensureLoaded();
  assert.equal(next.getOrCreate().privateKey, old.privateKey);
});

test('no store: the plain copy stays in use and is updated in place; a new key stays in memory only', async () => {
  const current = keyPair(30);
  const storage = memoryStorage({ [LEGACY_APP_KEY]: JSON.stringify(current) });
  const keys = new AppKeyStore({ storage, store: null, generate });
  await keys.ensureLoaded();
  assert.deepEqual(keys.getOrCreate(), current);
  assert.equal(storage.getItem(LEGACY_APP_KEY), JSON.stringify(current));

  const empty = memoryStorage();
  const fresh = new AppKeyStore({ storage: empty, store: null, generate });
  await fresh.ensureLoaded();
  fresh.getOrCreate();
  await fresh.flush();
  assert.equal(empty.map.size, 0, 'no new plain copy');
});

test('setCurrent (the signer answered to an older key) persists encrypted and keeps that key current', async () => {
  const older = keyPair(10);
  const current = keyPair(30);
  const backend = createMemoryBackend();
  const { storage, keys } = makeStore(
    { [LEGACY_APP_KEY]: JSON.stringify(current), [LEGACY_HISTORY_KEY]: JSON.stringify([current, older]) },
    backend
  );
  await keys.ensureLoaded();
  keys.setCurrent(older);
  await keys.flush();
  const reload = new AppKeyStore({ storage, store: createSecretStore(backend, subtle), generate });
  await reload.ensureLoaded();
  assert.deepEqual(reload.getOrCreate(), older);
  assert.deepEqual(reload.getHistory().map((k) => k.publicKey).sort(), [older.publicKey, current.publicKey].sort());
});

// ── guard: the key's plain storage keys appear only in the store module ──

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(full);
  }
  return out;
}

test('no code outside nip46-app-keys reads or writes the plain app key storage keys', () => {
  const allowed = new Set([
    'lib/nostr/nip46-app-keys.ts',
    'lib/nostr/nip46-app-keys.test.ts',
    // Seeds plain keys on purpose, to prove they migrate.
    'lib/lightning/wallet-store.browser-probe.mjs',
    // Dev-only page (notFound() in production); it only skips the key when clearing.
    'app/test-amber/page.tsx',
  ]);
  const offenders: string[] = [];
  for (const dir of ['app', 'lib', 'components', 'contexts', 'hooks']) {
    for (const file of walk(join(ROOT, dir))) {
      const rel = relative(ROOT, file);
      if (allowed.has(rel)) continue;
      if (readFileSync(file, 'utf8').includes('nostr_nip46_app_keypair')) offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, []);
});

test('nothing writes a private key or the secret of the link into nip46_pending_connection', () => {
  const src = readFileSync(join(ROOT, 'components/Nostr/hooks/useNip46Connection.ts'), 'utf8');
  const block = src.slice(src.indexOf('const connectionInfo = {'), src.indexOf("sessionStorage.setItem('nip46_pending_connection'"));
  assert.ok(block.length > 0);
  assert.ok(!/privateKey|token|secret/i.test(block), 'the pending-connection record is for the debug panel: a public key and a relay');
});
