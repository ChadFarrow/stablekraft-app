/**
 * The NIP-46 app keys at rest: the client keypair this app uses to talk to the user's
 * bunker (Amber, Primal, nak, …). Whoever copies one can ask that bunker to sign or
 * decrypt for the user — the NWC backup too — until the user removes the app in the
 * bunker. They used to sit in plain localStorage (`nostr_nip46_app_keypair`, plus up to
 * ten old ones in `nostr_nip46_app_keypair_history`); now they are encrypted with
 * `lib/secure-store.ts` (security review 2026-12-15, M1).
 *
 * The NIP-46 client reads the key SYNCHRONOUSLY in many places, and the encrypted copy
 * can only be read asynchronously. So the state has three cases, and "not loaded" must
 * never be mistaken for "absent": absent makes a NEW key, and a new key is a silent
 * re-pair — the bunker no longer knows the app, and every sign request hangs.
 *   - not loaded, plain copy present  → use it (and start the migration);
 *   - not loaded, encrypted marker set → throw NIP46_KEYS_NOT_LOADED; the caller
 *     awaits `ensureLoaded()` first (every async NIP46Client entry point does);
 *   - not loaded, nothing anywhere     → a new key is correct.
 *
 * History keeps the current key and ONE older key (it kept ten): a signer that cached an
 * older app pubkey still gets an answer, and fewer old keys sit on disk.
 *
 * With no usable secret store the plain copy that is already there stays and is used, as
 * before; a NEW key is kept in memory only (nothing writes a new plain copy).
 *
 * Tests: `lib/nostr/nip46-app-keys.test.ts`.
 */

import { putVerified, type SecretStore, isSecretUnreadable } from '../secure-store';

export interface AppKeyPair {
  privateKey: string;
  publicKey: string;
  createdAt: number;
}

export const LEGACY_APP_KEY = 'nostr_nip46_app_keypair';
export const LEGACY_HISTORY_KEY = 'nostr_nip46_app_keypair_history';
/** No secret: says the keys are in the encrypted store, so "not loaded" is not "absent". */
export const ENCRYPTED_MARKER_KEY = 'sk_nip46_keys_encrypted';
/** The current key and one older key. */
export const MAX_KEYPAIR_HISTORY = 2;
export const NIP46_KEYS_NOT_LOADED = 'NIP-46 app keys are not loaded yet';
const SECRET_NAME = 'nip46-app-keys';

type KeyValueStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface AppKeyStoreDeps {
  storage: KeyValueStorage;
  store: SecretStore | null;
  generate: () => { privateKey: string; publicKey: string };
  now?: () => number;
}

interface KeyState {
  current: AppKeyPair | null;
  history: AppKeyPair[];
}

function isKeyPair(value: unknown): value is AppKeyPair {
  if (!value || typeof value !== 'object') return false;
  const k = value as Record<string, unknown>;
  return typeof k.privateKey === 'string' && !!k.privateKey && typeof k.publicKey === 'string' && !!k.publicKey;
}

function normalizeKeyPair(k: AppKeyPair): AppKeyPair {
  return {
    privateKey: k.privateKey,
    publicKey: k.publicKey,
    createdAt: typeof k.createdAt === 'number' ? k.createdAt : 0,
  };
}

/** Newest first, no duplicate pubkeys, the current key always kept, at most MAX_KEYPAIR_HISTORY. */
export function trimHistory(current: AppKeyPair | null, history: AppKeyPair[]): AppKeyPair[] {
  const seen = new Set<string>();
  const out: AppKeyPair[] = [];
  const ordered = [...history].sort((a, b) => b.createdAt - a.createdAt);
  for (const k of current ? [current, ...ordered] : ordered) {
    if (seen.has(k.publicKey)) continue;
    seen.add(k.publicKey);
    out.push(k);
    if (out.length >= MAX_KEYPAIR_HISTORY) break;
  }
  return out;
}

function parseState(raw: string | null): KeyState | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const current = isKeyPair(parsed?.current) ? normalizeKeyPair(parsed.current) : null;
    const history = Array.isArray(parsed?.history) ? parsed.history.filter(isKeyPair).map(normalizeKeyPair) : [];
    return { current, history: trimHistory(current, history) };
  } catch {
    return null;
  }
}

/** The plain copies, if any. */
export function readLegacyKeys(storage: KeyValueStorage): KeyState | null {
  let current: AppKeyPair | null = null;
  let history: AppKeyPair[] = [];
  try {
    const raw = storage.getItem(LEGACY_APP_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (isKeyPair(parsed)) current = normalizeKeyPair(parsed);
  } catch {
    /* unreadable: treated as absent */
  }
  try {
    const raw = storage.getItem(LEGACY_HISTORY_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (Array.isArray(parsed)) history = parsed.filter(isKeyPair).map(normalizeKeyPair);
  } catch {
    /* unreadable: treated as absent */
  }
  if (!current && history.length === 0) return null;
  return { current, history: trimHistory(current, history) };
}

function removeLegacy(storage: KeyValueStorage): void {
  storage.removeItem(LEGACY_APP_KEY);
  storage.removeItem(LEGACY_HISTORY_KEY);
}

export class AppKeyStore {
  private state: KeyState | null = null;
  private loading: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** True when the keys this page holds are already in the store, or the plain copies stay as they were. */
  private settled = false;

  constructor(private readonly deps: AppKeyStoreDeps) {}

  isLoaded(): boolean {
    return this.state !== null;
  }

  /**
   * Load the keys, migrating plain copies into the encrypted store. Idempotent. Rejects
   * when an encrypted copy exists but cannot be read — the caller must not go on and
   * make a new key; a later call tries again.
   */
  ensureLoaded(): Promise<void> {
    if (this.state && this.settled) return Promise.resolve();
    if (!this.loading) {
      this.loading = this.enqueue(() => this.load());
      this.loading.catch(() => {
        this.loading = null;
      });
    }
    return this.loading;
  }

  private async load(): Promise<void> {
    const { storage, store } = this.deps;
    const legacy = readLegacyKeys(storage);
    if (legacy) {
      // A key this page has already started using (sync fallback) wins over the plain copy.
      const merged: KeyState = this.state ?? legacy;
      // An encrypted copy can exist beside a plain one only after a deploy without this
      // module ran in between. Keep its keys in the history rather than overwrite them.
      let saved: KeyState | null = null;
      try {
        saved = store ? parseState(await store.get(SECRET_NAME)) : null;
      } catch {
        saved = null;
      }
      merged.history = trimHistory(merged.current, [
        ...merged.history,
        ...legacy.history,
        ...(saved ? (saved.current ? [saved.current, ...saved.history] : saved.history) : []),
      ]);
      this.state = merged;
      if (store && (await putVerified(store, SECRET_NAME, JSON.stringify(merged)))) {
        storage.setItem(ENCRYPTED_MARKER_KEY, '1');
        removeLegacy(storage);
      }
      // No store, or the write did not read back: the plain copy stays, as before.
      this.settled = true;
      return;
    }

    if (store) {
      // Throws when the record exists but cannot be read: never guess "absent" then.
      const raw = await store.get(SECRET_NAME);
      const saved = parseState(raw);
      if (saved) {
        storage.setItem(ENCRYPTED_MARKER_KEY, '1');
        if (this.state) {
          // A key made while this load ran (nothing was found anywhere then) must not be
          // dropped, nor may it drop the saved one: keep both, newest first.
          const current = this.state.current ?? saved.current;
          this.state = { current, history: trimHistory(current, [...this.state.history, ...saved.history]) };
          await this.persistNow();
        } else {
          this.state = saved;
        }
        this.settled = true;
        return;
      }
    }
    this.state = this.state ?? { current: null, history: [] };
    if (this.state.current) await this.persistNow();
    this.settled = true;
  }

  /**
   * For a NEW pairing only (a bunker:// URI the user pasted, or a nostrconnect:// QR).
   * Loads like ensureLoaded(); if the encrypted record cannot be read, deletes it and
   * starts with no key. The pairings of that record are lost either way (their keys cannot
   * be read), and without this no NIP-46 login could ever succeed on this device again.
   * A restore of a saved connection must use ensureLoaded(), which never discards.
   */
  async ensureLoadedForNewPairing(): Promise<void> {
    try {
      await this.ensureLoaded();
    } catch (err) {
      // Only a record that can never be read is dropped. A backend error (IndexedDB busy,
      // quota) may pass, and the record may hold keys that other pairings still use.
      if (!isSecretUnreadable(err)) throw err;
      console.warn('⚠️ NIP-46 app keys unreadable; starting a new key for this pairing:', err);
      await this.enqueue(async () => {
        if (this.deps.store) await this.deps.store.delete(SECRET_NAME);
        this.deps.storage.removeItem(ENCRYPTED_MARKER_KEY);
        this.state = this.state ?? { current: null, history: [] };
        this.settled = true;
      });
    }
  }

  /** The app keypair, made on first use. Synchronous: see the header for the three cases. */
  getOrCreate(): AppKeyPair {
    if (!this.state) {
      const legacy = readLegacyKeys(this.deps.storage);
      if (legacy?.current) {
        this.state = legacy;
        void this.ensureLoaded().catch(() => undefined); // starts the migration
      } else if (this.deps.storage.getItem(ENCRYPTED_MARKER_KEY) !== null) {
        void this.ensureLoaded().catch(() => undefined);
        throw new Error(NIP46_KEYS_NOT_LOADED);
      } else {
        this.state = legacy ?? { current: null, history: [] };
      }
    }
    if (this.state.current) return this.state.current;

    const { privateKey, publicKey } = this.deps.generate();
    const created: AppKeyPair = { privateKey, publicKey, createdAt: (this.deps.now ?? Date.now)() };
    this.state.current = created;
    this.state.history = trimHistory(created, this.state.history);
    this.persist();
    return created;
  }

  /** Current key first. Empty before load unless a plain copy is there. */
  getHistory(): AppKeyPair[] {
    if (this.state) return trimHistory(this.state.current, this.state.history);
    const legacy = readLegacyKeys(this.deps.storage);
    return legacy ? trimHistory(legacy.current, legacy.history) : [];
  }

  /**
   * The state to change, or NOT_LOADED when the keys are in the encrypted store and not loaded:
   * a write then would replace the saved keys with a near-empty set.
   */
  private stateForWrite(): KeyState {
    if (this.state) return this.state;
    const legacy = readLegacyKeys(this.deps.storage);
    if (legacy) return legacy;
    if (this.deps.storage.getItem(ENCRYPTED_MARKER_KEY) !== null) {
      void this.ensureLoaded().catch(() => undefined);
      throw new Error(NIP46_KEYS_NOT_LOADED);
    }
    return { current: null, history: [] };
  }

  /** Make an older key current again (the signer answered to it). */
  setCurrent(keyPair: AppKeyPair): void {
    const base = this.stateForWrite();
    const current = normalizeKeyPair(keyPair);
    this.state = { current, history: trimHistory(current, base.history) };
    this.persist();
  }

  /** Forget the current key (the history stays, for a signer that cached it). */
  clearCurrent(): void {
    this.state = this.stateForWrite();
    this.state.current = null;
    this.persist();
  }

  /** Resolves when every write so far has finished. */
  flush(): Promise<void> {
    return this.queue.then(() => undefined);
  }

  private persist(): void {
    void this.enqueue(() => this.persistNow()).catch(() => undefined);
  }

  private async persistNow(): Promise<void> {
    const { storage, store } = this.deps;
    if (!this.state) return;
    const snapshot: KeyState = {
      current: this.state.current,
      history: trimHistory(this.state.current, this.state.history),
    };
    if (store && (await putVerified(store, SECRET_NAME, JSON.stringify(snapshot)))) {
      storage.setItem(ENCRYPTED_MARKER_KEY, '1');
      removeLegacy(storage);
      return;
    }
    // No usable store. A plain copy that was already there is updated in place (as before
    // this module); a key that has no plain copy stays in memory only.
    if (storage.getItem(LEGACY_APP_KEY) !== null || storage.getItem(LEGACY_HISTORY_KEY) !== null) {
      if (snapshot.current) storage.setItem(LEGACY_APP_KEY, JSON.stringify(snapshot.current));
      else storage.removeItem(LEGACY_APP_KEY);
      storage.setItem(LEGACY_HISTORY_KEY, JSON.stringify(snapshot.history));
    }
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const next = this.queue.then(op, op);
    this.queue = next.catch(() => undefined);
    return next;
  }
}
