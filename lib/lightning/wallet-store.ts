/**
 * Where the connected wallet is kept between visits.
 *
 * bitcoin-connect (`@getalby/bitcoin-connect`) used to keep it: `connect()` writes the
 * whole connector config, NWC connection string included, to `localStorage['bc:config']`
 * as plain text, and the library's module-load code reconnects from that key. An NWC
 * string is a spending credential, so it now lives encrypted in `lib/secure-store.ts`
 * and the library runs with `persistConnection: false`. BitcoinConnectProvider:
 *
 *   1. calls `migrateWalletConfig()` BEFORE it imports the library — the import itself
 *      reconnects from `bc:config`, before `init()` can switch persistence off;
 *   2. imports, `init({ persistConnection: false })`, and connects from
 *      `loadSavedWallet()` itself;
 *   3. saves in `onConnected` (`rememberConnectedWallet`) and clears in its Disconnect
 *      (`forgetWallet`). The one other place that clears is lib/auth/browser-account.ts, at a
 *      sign-out and when another account signs in. Never clear in `onDisconnected`: the library calls
 *      its own `disconnect()` when a connect fails, so one dead relay at page load would
 *      delete the wallet.
 *
 * The whole ConnectorConfig is stored, not just `nwcUrl`: an extension connection has no
 * secret, but it needs the record to reconnect too.
 *
 * With no usable secret store (outside a secure context, no IndexedDB): a plain
 * `bc:config` that is already there stays and the library reconnects from it, as before;
 * a NEW connection is kept in memory only. Nothing writes a new plain copy. A plain copy is
 * deleted only after its encrypted copy has been read back.
 *
 * `sk_wallet_meta` holds `{ connectorType, connectorName }` and no secret. It answers
 * "is a wallet saved?" synchronously (Data Saver decides whether to load the library at
 * all on that), where the encrypted record can only answer asynchronously. A record with no
 * meta key is one that was being cleared when the page closed: it is deleted, never used.
 *
 * Tests: `lib/lightning/wallet-store.test.ts`.
 */

import { getBrowserSecretStore, putVerified, type SecretStore } from '../secure-store';

export const LEGACY_BC_CONFIG_KEY = 'bc:config';
export const WALLET_META_KEY = 'sk_wallet_meta';
const SECRET_NAME = 'wallet-config';

/** bitcoin-connect's ConnectorConfig (dist/types/ConnectorConfig.d.ts), kept structural. */
export interface WalletConnectorConfig {
  connectorName: string;
  connectorType: string;
  nwcUrl?: string;
  lnbitsInstanceUrl?: string;
  lnbitsAdminKey?: string;
}

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface WalletStoreDeps {
  storage: KeyValueStorage;
  store: SecretStore | null;
}

export function parseConnectorConfig(raw: string | null | undefined): WalletConnectorConfig | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.connectorType !== 'string' || !parsed.connectorType) return null;
    const config: WalletConnectorConfig = {
      connectorName: typeof parsed.connectorName === 'string' ? parsed.connectorName : parsed.connectorType,
      connectorType: parsed.connectorType,
    };
    for (const field of ['nwcUrl', 'lnbitsInstanceUrl', 'lnbitsAdminKey'] as const) {
      if (typeof parsed[field] === 'string' && parsed[field]) config[field] = parsed[field];
    }
    return config;
  } catch {
    return null;
  }
}

function writeMeta(storage: KeyValueStorage, config: WalletConnectorConfig): void {
  storage.setItem(
    WALLET_META_KEY,
    JSON.stringify({ connectorType: config.connectorType, connectorName: config.connectorName })
  );
}

export type WalletMigration = 'none' | 'migrated' | 'kept-plain';

/**
 * Move a plain `bc:config` into the encrypted store. The plain copy is deleted only after
 * the encrypted copy reads back equal — the user must never have to reconnect.
 *   'none'       nothing plain was there (or it was unreadable, and is removed);
 *   'migrated'   the plain copy is gone, the encrypted one is in place;
 *   'kept-plain' no usable store: the plain copy stays, and the library reconnects from it.
 */
export async function migrateLegacyWalletConfig(deps: WalletStoreDeps): Promise<WalletMigration> {
  const raw = deps.storage.getItem(LEGACY_BC_CONFIG_KEY);
  if (raw === null) return 'none';
  const config = parseConnectorConfig(raw);
  if (!config) {
    // Holds nothing that can reconnect. Left in place, the library's JSON.parse of it
    // at module load would throw.
    deps.storage.removeItem(LEGACY_BC_CONFIG_KEY);
    return 'none';
  }
  if (!deps.store) return 'kept-plain';
  if (!(await putVerified(deps.store, SECRET_NAME, JSON.stringify(config)))) return 'kept-plain';
  writeMeta(deps.storage, config);
  deps.storage.removeItem(LEGACY_BC_CONFIG_KEY);
  return 'migrated';
}

/** The saved connector config, or null. A store that fails to read gives null and keeps the meta key. */
export async function loadWalletConfig(deps: WalletStoreDeps): Promise<WalletConnectorConfig | null> {
  if (!deps.store) return null;
  if (deps.storage.getItem(WALLET_META_KEY) === null) {
    await clearRecord(deps.store);
    return null;
  }
  let raw: string | null;
  try {
    raw = await deps.store.get(SECRET_NAME);
  } catch {
    return null;
  }
  const config = parseConnectorConfig(raw);
  if (!config) deps.storage.removeItem(WALLET_META_KEY);
  return config;
}

/** Encrypt and keep `config`. False when there is no usable store (the caller keeps it in memory). */
export async function saveWalletConfig(config: WalletConnectorConfig, deps: WalletStoreDeps): Promise<boolean> {
  if (!deps.store) return false;
  const clean = parseConnectorConfig(JSON.stringify(config));
  if (!clean) return false;
  if (!(await putVerified(deps.store, SECRET_NAME, JSON.stringify(clean)))) return false;
  writeMeta(deps.storage, clean);
  // persistConnection is off, so the library should not have written one. If anything did,
  // the encrypted copy is now verified and the plain one can go.
  deps.storage.removeItem(LEGACY_BC_CONFIG_KEY);
  return true;
}

/** Delete every local copy: the encrypted record, the meta key and any plain `bc:config`. */
export async function clearWalletConfig(deps: WalletStoreDeps): Promise<void> {
  deps.storage.removeItem(WALLET_META_KEY);
  deps.storage.removeItem(LEGACY_BC_CONFIG_KEY);
  if (deps.store) await clearRecord(deps.store);
}

async function clearRecord(store: SecretStore): Promise<void> {
  try {
    await store.delete(SECRET_NAME);
  } catch {
    // The meta key is gone, so nothing reconnects from the record, and the next load tries again.
  }
}

/** Synchronous "is a wallet saved here?". True for an encrypted record (meta key) or a plain one. */
export function hasSavedWalletHint(storage: Pick<Storage, 'getItem'>): boolean {
  return storage.getItem(WALLET_META_KEY) !== null || storage.getItem(LEGACY_BC_CONFIG_KEY) !== null;
}

// ── browser ───────────────────────────────────────────────────────────────
//
// One queue for every operation, so a Disconnect that comes while the save of the
// connection before it is still running ends with nothing stored, never with the save
// landing after the clear.

/** The wallet in use on this page. The only copy when there is no usable store. */
let current: WalletConnectorConfig | null = null;
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(op: () => Promise<T>): Promise<T> {
  const next = queue.then(op, op);
  queue = next.catch(() => undefined);
  return next;
}

function browserDeps(): WalletStoreDeps {
  return { storage: window.localStorage, store: getBrowserSecretStore() };
}

export function migrateWalletConfig(): Promise<WalletMigration> {
  if (typeof window === 'undefined') return Promise.resolve('none');
  return enqueue(() => migrateLegacyWalletConfig(browserDeps()));
}

/** The saved wallet to reconnect from at page load, or null. */
export function loadSavedWallet(): Promise<WalletConnectorConfig | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  return enqueue(async () => {
    const config = await loadWalletConfig(browserDeps());
    if (config) current = config;
    return current;
  });
}

/** Keep the connection the library just made. Called from `onConnected`. */
export function rememberConnectedWallet(config: WalletConnectorConfig): Promise<boolean> {
  if (typeof window === 'undefined') return Promise.resolve(false);
  return enqueue(() => {
    current = config;
    return saveWalletConfig(config, browserDeps());
  });
}

/** Delete every local copy: the user's Disconnect, a sign-out, or another account signed in (lib/auth/browser-account.ts). */
export function forgetWallet(): Promise<void> {
  if (typeof window === 'undefined') return Promise.resolve();
  return enqueue(() => {
    current = null; // in the queue, or a load that still reads the record would put it back
    return clearWalletConfig(browserDeps());
  });
}

/**
 * The connected wallet's config: the one in use, else the saved one, else a plain
 * `bc:config` that could not be migrated. Waits for any save or clear in flight.
 */
export function getSavedWalletConfig(): Promise<WalletConnectorConfig | null> {
  if (typeof window === 'undefined') return Promise.resolve(null);
  return enqueue(async () => {
    if (current) return current;
    const deps = browserDeps();
    return (await loadWalletConfig(deps)) ?? parseConnectorConfig(deps.storage.getItem(LEGACY_BC_CONFIG_KEY));
  });
}
