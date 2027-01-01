import { test } from 'node:test';
import assert from 'node:assert/strict';
import { webcrypto } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createMemoryBackend, createSecretStore, type SecretBackend } from '../secure-store';
import {
  LEGACY_BC_CONFIG_KEY,
  WALLET_META_KEY,
  clearWalletConfig,
  hasSavedWalletHint,
  loadWalletConfig,
  migrateLegacyWalletConfig,
  parseConnectorConfig,
  saveWalletConfig,
} from './wallet-store';

const subtle = webcrypto.subtle as unknown as SubtleCrypto;
const ROOT = join(__dirname, '..', '..');

// Built at run time, so no connection-string-shaped literal sits in the repo.
const NWC = ['nostr+walletconnect://', 'a'.repeat(64), '?relay=wss://relay.example&secret=', 'b'.repeat(64)].join('');
const NWC_CONFIG = { connectorName: 'NWC', connectorType: 'nwc.generic', nwcUrl: NWC };
const EXTENSION_CONFIG = { connectorName: 'Extension', connectorType: 'extension.generic' };

function memoryStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed));
  return {
    map,
    getItem: (k: string) => (map.has(k) ? (map.get(k) as string) : null),
    setItem: (k: string, v: string) => void map.set(k, String(v)),
    removeItem: (k: string) => void map.delete(k),
  };
}

function setup(seed: Record<string, string> = {}, backend: SecretBackend = createMemoryBackend()) {
  const storage = memoryStorage(seed);
  const store = createSecretStore(backend, subtle);
  return { storage, store, deps: { storage, store } };
}

test('a plain bc:config migrates: encrypted copy in place, plain copy gone, no secret in localStorage', async () => {
  const { storage, deps } = setup({ [LEGACY_BC_CONFIG_KEY]: JSON.stringify(NWC_CONFIG) });
  assert.equal(await migrateLegacyWalletConfig(deps), 'migrated');
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), null);
  assert.deepEqual(await loadWalletConfig(deps), NWC_CONFIG);
  for (const [k, v] of storage.map) assert.ok(!v.includes('walletconnect'), `${k} holds the NWC string`);
  assert.deepEqual(JSON.parse(storage.getItem(WALLET_META_KEY)!), { connectorType: 'nwc.generic', connectorName: 'NWC' });
});

test('an extension connection migrates too: it has no secret, but it needs the record to reconnect', async () => {
  const { storage, deps } = setup({ [LEGACY_BC_CONFIG_KEY]: JSON.stringify(EXTENSION_CONFIG) });
  assert.equal(await migrateLegacyWalletConfig(deps), 'migrated');
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), null);
  assert.deepEqual(await loadWalletConfig(deps), EXTENSION_CONFIG);
});

test('no store: the plain copy stays (the library reconnects from it) and nothing is written', async () => {
  const storage = memoryStorage({ [LEGACY_BC_CONFIG_KEY]: JSON.stringify(NWC_CONFIG) });
  assert.equal(await migrateLegacyWalletConfig({ storage, store: null }), 'kept-plain');
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), JSON.stringify(NWC_CONFIG));
  assert.equal(storage.getItem(WALLET_META_KEY), null);
});

test('a store that fails to write keeps the plain copy: the user never has to reconnect', async () => {
  const failing: SecretBackend = {
    ...createMemoryBackend(),
    async put() {
      throw new Error('IndexedDB refused');
    },
  };
  const { storage, deps } = setup({ [LEGACY_BC_CONFIG_KEY]: JSON.stringify(NWC_CONFIG) }, failing);
  assert.equal(await migrateLegacyWalletConfig(deps), 'kept-plain');
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), JSON.stringify(NWC_CONFIG));
});

test('nothing to migrate; an unreadable bc:config is removed (the library would throw parsing it)', async () => {
  assert.equal(await migrateLegacyWalletConfig(setup().deps), 'none');
  const { storage, deps } = setup({ [LEGACY_BC_CONFIG_KEY]: '{not json' });
  assert.equal(await migrateLegacyWalletConfig(deps), 'none');
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), null);
});

test('save then clear: Disconnect leaves no local copy at all', async () => {
  const { storage, deps } = setup();
  assert.equal(await saveWalletConfig(NWC_CONFIG, deps), true);
  assert.equal(hasSavedWalletHint(storage), true);
  await clearWalletConfig(deps);
  assert.equal(await loadWalletConfig(deps), null);
  assert.equal(hasSavedWalletHint(storage), false);
  assert.equal(storage.map.size, 0);
});

test('a record whose meta key is gone is deleted, never used: the page closed in the middle of a clear', async () => {
  const { storage, store, deps } = setup();
  await saveWalletConfig(NWC_CONFIG, deps);
  storage.removeItem(WALLET_META_KEY);
  assert.equal(await loadWalletConfig(deps), null);
  assert.equal(await store.get('wallet-config'), null);
});

test('save with no store writes nothing plain (memory only)', async () => {
  const storage = memoryStorage();
  assert.equal(await saveWalletConfig(NWC_CONFIG, { storage, store: null }), false);
  assert.equal(storage.map.size, 0);
});

test('save removes a plain bc:config that something wrote anyway', async () => {
  const { storage, deps } = setup({ [LEGACY_BC_CONFIG_KEY]: JSON.stringify(NWC_CONFIG) });
  await saveWalletConfig(NWC_CONFIG, deps);
  assert.equal(storage.getItem(LEGACY_BC_CONFIG_KEY), null);
});

test('a store read that fails gives null but keeps the meta key (no false "no wallet")', async () => {
  const backend = createMemoryBackend();
  const { storage, deps } = setup({}, backend);
  await saveWalletConfig(NWC_CONFIG, deps);
  const broken = { storage, store: { ...deps.store, get: async () => { throw new Error('IndexedDB closed'); } } };
  assert.equal(await loadWalletConfig(broken), null);
  assert.notEqual(storage.getItem(WALLET_META_KEY), null);
});

test('parseConnectorConfig keeps only the known fields', () => {
  assert.equal(parseConnectorConfig(null), null);
  assert.equal(parseConnectorConfig('{"connectorName":"x"}'), null);
  assert.deepEqual(parseConnectorConfig(JSON.stringify({ ...NWC_CONFIG, extra: 1 })), NWC_CONFIG);
});

// ── guards on the callers ─────────────────────────────────────────────────

test('the loader migrates before the import and turns persistence off', () => {
  const src = readFileSync(join(ROOT, 'lib/lightning/bitcoin-connect-loader.ts'), 'utf8');
  const migrateAt = src.indexOf('await migrateWalletConfig()');
  const importAt = src.indexOf("await import('@getalby/bitcoin-connect')");
  assert.ok(migrateAt > 0 && importAt > migrateAt, 'the migration must run before the library is imported');
  const afterImport = src.slice(importAt);
  assert.match(afterImport, /\.init\(\{[^}]*persistConnection:\s*false/, 'init() must turn the library persistence off after the import');
  assert.match(afterImport, /\.init\(\{[^}]*autoConnect:\s*false/, 'init() must not connect to an NWC string in the page hash');
});

test('every page that clears localStorage also deletes the encrypted store', () => {
  // Before the store, localStorage.clear() removed the wallet and the app keys with it.
  const offenders: string[] = [];
  for (const file of readdirSync(join(ROOT, 'public'))) {
    if (!/\.(html|js)$/.test(file) || /^(sw|workbox-.*)\.js$/.test(file)) continue;
    // Comments out: a commented-out delete must not count.
    const src = readFileSync(join(ROOT, 'public', file), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    const clearsAll = /localStorage\.clear\(\)/.test(src);
    const deletesStore = /deleteDatabase\(\s*['"]stablekraft-secure['"]\s*\)|deleteDatabase\(\s*db\.name\s*\)/.test(src);
    if (clearsAll && !deletesStore) offenders.push(file);
  }
  assert.deepEqual(offenders, []);
});

function listSourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) listSourceFiles(full, out);
    else if (/\.(ts|tsx|mjs|js)$/.test(name)) out.push(full);
  }
  return out;
}

test('nothing imports bitcoin-connect except through the loader', () => {
  // The library reconnects from plain bc:config at module load and writes a plain copy
  // on every connect until init() runs: an import that skips the loader skips both guards.
  const offenders: string[] = [];
  for (const dir of ['app', 'components', 'contexts', 'hooks', 'lib']) {
    for (const file of listSourceFiles(join(ROOT, dir))) {
      const rel = file.slice(ROOT.length + 1);
      if (rel === 'lib/lightning/bitcoin-connect-loader.ts' || /\.test\.ts$/.test(rel)) continue;
      const src = readFileSync(file, 'utf8');
      const dynamic = /import\(\s*['"]@getalby\/bitcoin-connect['"]\s*\)/.test(src);
      const staticValue = /^\s*import\s+(?!type\b)[^;]*from\s+['"]@getalby\/bitcoin-connect['"]/m.test(src);
      if (dynamic || staticValue) offenders.push(rel);
    }
  }
  assert.deepEqual(offenders, [], 'use loadBitcoinConnect() from lib/lightning/bitcoin-connect-loader.ts');
});

test('BitcoinConnectProvider: loads through the loader, clears only on Disconnect', () => {
  const src = readFileSync(join(ROOT, 'components/Lightning/BitcoinConnectProvider.tsx'), 'utf8');
  assert.match(src, /await loadBitcoinConnect\(\)/);
  assert.ok(!/requestProvider\(\)/.test(src.replace(/\/\/.*$/gm, '')), 'requestProvider() opens the library modal');
  const onDisconnected = src.slice(src.indexOf('onDisconnected(() => {'), src.indexOf('onDisconnected(() => {') + 400);
  assert.ok(!onDisconnected.includes('forgetWallet'), 'the library fires onDisconnected on a failed connect');
  assert.ok(/disconnectWallet[\s\S]*forgetWallet\(\)/.test(src), 'Disconnect must delete the local copy');
});

test('no code outside the wallet store reads or writes bc:config', () => {
  const allowed = new Set(['lib/lightning/wallet-store.ts', 'lib/lightning/wallet-store.test.ts']);
  const files = [
    'components/Lightning/BitcoinConnectProvider.tsx',
    'components/Lightning/WalletConnectModal.tsx',
    'components/UserMenu.tsx',
    'lib/nostr/nwc-backup.ts',
    'lib/nostr/auth-utils.ts',
  ];
  for (const f of files) {
    if (allowed.has(f)) continue;
    const code = readFileSync(join(ROOT, f), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.ok(!/localStorage\.(getItem|setItem)\(\s*['"]bc:config['"]/.test(code), `${f} touches bc:config`);
  }
});
