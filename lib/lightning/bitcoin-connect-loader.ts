/**
 * The one way this app loads `@getalby/bitcoin-connect`.
 *
 * The library reconnects from its plain `bc:config` at MODULE LOAD, and writes a plain
 * copy on every connect until `init({ persistConnection: false })` runs. So the order is
 * fixed, and every caller must get the library through here:
 *
 *   1. migrate a plain `bc:config` into the encrypted store (`wallet-store.ts`);
 *   2. import the library;
 *   3. `init()` with persistence off and no connect from the page hash.
 *
 * Memoised: the first call does the work, every later call gets the same promise. A
 * failed import is not cached, so the next call tries again. `wallet-store.test.ts`
 * fails on any other `import('@getalby/bitcoin-connect')` in the app. See
 * docs/secrets-at-rest.md.
 */
import { APP_NAME } from '../constants';
import { migrateWalletConfig, type WalletMigration } from './wallet-store';

type BitcoinConnect = typeof import('@getalby/bitcoin-connect');

export interface LoadedBitcoinConnect {
  bc: BitcoinConnect;
  /** What the migration did. 'kept-plain': no usable store, so the library's own reconnect from the plain copy stands. */
  migration: WalletMigration;
}

let loading: Promise<LoadedBitcoinConnect> | null = null;

export function loadBitcoinConnect(): Promise<LoadedBitcoinConnect> {
  if (loading) return loading;
  loading = (async () => {
    const migration = await migrateWalletConfig().catch((err) => {
      console.warn('⚠️ Wallet store: migration failed, keeping the old copy:', err);
      return 'kept-plain' as const;
    });
    const bc = await import('@getalby/bitcoin-connect');
    // autoConnect: false — the library default (true) makes init() connect to an NWC string
    // in the page hash (#/?nwc=…) when no connect is in progress. A saved wallet now
    // reconnects only AFTER init(), so a crafted link would race it, and the first connect to
    // finish is the one saved. This app never uses the hash flow.
    bc.init({ appName: APP_NAME, showBalance: true, persistConnection: false, autoConnect: false });
    return { bc, migration };
  })();
  loading.catch(() => {
    loading = null;
  });
  return loading;
}
