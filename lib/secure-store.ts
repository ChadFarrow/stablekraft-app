/**
 * Secrets at rest in the browser: AES-GCM under a NON-EXTRACTABLE key that lives
 * in IndexedDB.
 *
 * Two secrets use it: the wallet connection (an NWC string is a spending
 * credential — `lib/lightning/wallet-store.ts`) and the NIP-46 app keys (each one
 * can ask the user's bunker to sign or decrypt — `lib/nostr/nip46-app-keys.ts`).
 * Both used to sit in plain localStorage (`bc:config` and the NIP-46 app key pair),
 * where one `JSON.stringify(localStorage)` in any script on the origin took them.
 *
 * What this buys, precisely (the same pattern and the same limits as Boost Me
 * Bitch's `lib/nostr/local-key-store.ts`):
 *   - No plaintext secret in localStorage for a generic scrape to pick up, and no
 *     way for script to `exportKey` the wrap key.
 *   - NOT protection from a targeted script on this origin: it can open the same
 *     database and call `decrypt` with the key handle while the page runs. The CSP
 *     is the control for that.
 *   - NOT protection from a copied profile or device backup: structured-cloning a
 *     CryptoKey into IndexedDB writes the raw key bytes into the record.
 *
 * The store is unavailable (`getBrowserSecretStore()` returns null) outside a secure
 * context — `crypto.subtle` does not exist on `http://<lan-ip>` — and where
 * IndexedDB is missing. Callers decide what to do then; neither caller ever deletes
 * a plain value before the encrypted copy has been read back (see their headers).
 *
 * The backend is injected so the logic tests under Node, which has WebCrypto but
 * no IndexedDB (`lib/secure-store.test.ts`).
 */

/** The storage under the crypto. IndexedDB in the browser, a Map in tests. */
export interface SecretBackend {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
  /** Write only when the key is absent. Resolves false when it already exists. */
  add(key: string, value: unknown): Promise<boolean>;
  delete(key: string): Promise<void>;
}

export interface SecretStore {
  /** Encrypt and store `plaintext` under `name`, replacing any earlier value. */
  put(name: string, plaintext: string): Promise<void>;
  /** The decrypted value, or null when nothing is stored. Throws when a stored value cannot be decrypted. */
  get(name: string): Promise<string | null>;
  delete(name: string): Promise<void>;
}

interface EncryptedRecord {
  v: 1;
  iv: Uint8Array;
  ct: ArrayBuffer;
}

const WRAP_KEY_ID = 'wrap-key';
const recordKey = (name: string) => `secret:${name}`;

function isEncryptedRecord(value: unknown): value is EncryptedRecord {
  if (!value || typeof value !== 'object') return false;
  const r = value as Record<string, unknown>;
  return r.v === 1 && r.iv instanceof Uint8Array && r.ct instanceof ArrayBuffer;
}

/**
 * A record exists but can never be read: not a record, no wrap key, or the decrypt fails
 * (the key it was written with is gone). Distinct from a backend error, which may pass.
 */
export class SecretUnreadableError extends Error {
  constructor(detail: string) {
    super(`secure-store: ${detail}`);
    this.name = 'SecretUnreadableError';
  }
}

export function isSecretUnreadable(err: unknown): boolean {
  return err instanceof SecretUnreadableError || (err as Error | null)?.name === 'SecretUnreadableError';
}

export function createSecretStore(backend: SecretBackend, subtle: SubtleCrypto): SecretStore {
  let wrapKeyPromise: Promise<CryptoKey> | null = null;

  /**
   * One wrap key per origin, created on first use. `add`, not `put`: two tabs that
   * both find no key must not each write one, or the loser's ciphertext could never
   * be decrypted again. The loser of the `add` reads the winner's key instead.
   */
  function wrapKey(): Promise<CryptoKey> {
    if (!wrapKeyPromise) {
      wrapKeyPromise = (async () => {
        const existing = await backend.get(WRAP_KEY_ID);
        if (existing) return existing as CryptoKey;
        // extractable: false is the point of this module. Do not relax it.
        const created = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
        if (await backend.add(WRAP_KEY_ID, created)) return created;
        const winner = await backend.get(WRAP_KEY_ID);
        if (!winner) throw new Error('secure-store: wrap key vanished during creation');
        return winner as CryptoKey;
      })();
      // A failed attempt must not stick for the life of the page.
      wrapKeyPromise.catch(() => {
        wrapKeyPromise = null;
      });
    }
    return wrapKeyPromise;
  }

  return {
    async put(name, plaintext) {
      const key = await wrapKey();
      const iv = new Uint8Array(12);
      globalThis.crypto.getRandomValues(iv);
      const ct = await subtle.encrypt({ name: 'AES-GCM', iv }, key, new TextEncoder().encode(plaintext));
      const record: EncryptedRecord = { v: 1, iv, ct };
      await backend.put(recordKey(name), record);
    },

    async get(name) {
      // A failure of the backend itself (IndexedDB) propagates as it is: it may pass.
      // A record that is there and cannot be read throws SecretUnreadableError: it will not.
      const record = await backend.get(recordKey(name));
      if (record === undefined || record === null) return null;
      if (!isEncryptedRecord(record)) throw new SecretUnreadableError('unreadable record');
      const key = (await backend.get(WRAP_KEY_ID)) as CryptoKey | undefined;
      if (!key) throw new SecretUnreadableError('record without a wrap key');
      let plain: ArrayBuffer;
      try {
        plain = await subtle.decrypt({ name: 'AES-GCM', iv: record.iv as Uint8Array<ArrayBuffer> }, key, record.ct);
      } catch (err) {
        throw new SecretUnreadableError(`decrypt failed (${(err as Error)?.name || 'error'})`);
      }
      return new TextDecoder().decode(plain);
    },

    async delete(name) {
      // The wrap key stays: it also protects the other secrets in this store.
      await backend.delete(recordKey(name));
    },
  };
}

/**
 * Write `plaintext`, then read it back and compare. A caller that is about to delete
 * the only other copy of a secret (a migration) must use this, never a bare `put`.
 */
export async function putVerified(store: SecretStore, name: string, plaintext: string): Promise<boolean> {
  try {
    await store.put(name, plaintext);
    return (await store.get(name)) === plaintext;
  } catch {
    return false;
  }
}

/** In-memory backend, for tests. Values are kept by reference, as IndexedDB's structured clone would keep them equal. */
export function createMemoryBackend(): SecretBackend & { map: Map<string, unknown> } {
  const map = new Map<string, unknown>();
  return {
    map,
    async get(key) {
      return map.get(key);
    },
    async put(key, value) {
      map.set(key, value);
    },
    async add(key, value) {
      if (map.has(key)) return false;
      map.set(key, value);
      return true;
    },
    async delete(key) {
      map.delete(key);
    },
  };
}

// ── browser ───────────────────────────────────────────────────────────────

const DB_NAME = 'stablekraft-secure';
const DB_VERSION = 1;
const STORE = 'kv';

function idbBackend(): SecretBackend {
  let dbPromise: Promise<IDBDatabase> | null = null;

  const open = (): Promise<IDBDatabase> => {
    if (!dbPromise) {
      dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = () => {
          if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
        };
        req.onsuccess = () => {
          const db = req.result;
          // Another tab upgrading the schema must not be blocked by this one.
          db.onversionchange = () => {
            db.close();
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
        req.onblocked = () => reject(new Error('IndexedDB open blocked'));
      });
      dbPromise.catch(() => {
        dbPromise = null;
      });
    }
    return dbPromise;
  };

  const run = async <T>(mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest): Promise<T> => {
    const db = await open();
    return new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = op(tx.objectStore(STORE));
      let result: T;
      req.onsuccess = () => {
        result = req.result as T;
      };
      // Resolve on commit, not on the request: a write is durable only then.
      tx.oncomplete = () => resolve(result);
      tx.onerror = () => reject(tx.error ?? req.error ?? new Error('IndexedDB transaction failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted'));
    });
  };

  return {
    get: (key) => run('readonly', (s) => s.get(key)),
    put: async (key, value) => {
      await run('readwrite', (s) => s.put(value, key));
    },
    add: async (key, value) => {
      try {
        await run('readwrite', (s) => s.add(value, key));
        return true;
      } catch (err) {
        if (err instanceof DOMException && err.name === 'ConstraintError') return false;
        throw err;
      }
    },
    delete: async (key) => {
      await run('readwrite', (s) => s.delete(key));
    },
  };
}

let browserStore: SecretStore | null | undefined;

/**
 * The origin's secret store, or null where it cannot work: on the server, outside a
 * secure context (no `crypto.subtle`), or with no IndexedDB. A store that is returned
 * can still fail on use (a private window that refuses IndexedDB): every caller
 * treats a rejected call like a null store.
 */
export function getBrowserSecretStore(): SecretStore | null {
  if (browserStore !== undefined) return browserStore;
  if (
    typeof window === 'undefined' ||
    !window.isSecureContext ||
    typeof indexedDB === 'undefined' ||
    !globalThis.crypto?.subtle
  ) {
    browserStore = null;
    return browserStore;
  }
  browserStore = createSecretStore(idbBackend(), globalThis.crypto.subtle);
  return browserStore;
}
