# Secrets at rest in the browser

Read this before you edit `lib/secure-store.ts`, `lib/lightning/wallet-store.ts`,
`lib/lightning/bitcoin-connect-loader.ts`,
`lib/nostr/nip46-app-keys.ts`, the app-key functions in `lib/nostr/nip46-storage.ts`, the
wallet setup in `components/Lightning/BitcoinConnectProvider.tsx` (`ensureBitcoinConnect`,
`disconnectWallet`), or any code that stores a key, a token or a connection string in the browser,
and the backup settings of the Android app (`android/app/src/main/AndroidManifest.xml` and
`android/app/src/main/res/xml/`).

## What is stored, and where

| Secret | Where | Since |
|---|---|---|
| The wallet connection (bitcoin-connect's `ConnectorConfig`; for NWC it holds the connection string, a spending credential) | IndexedDB `stablekraft-secure`, record `secret:wallet-config`, AES-GCM | 2026-12-15 |
| The NIP-46 app keys (the current key and one older key) | the same database, record `secret:nip46-app-keys` | 2026-12-15 |
| The wrap key for both | the same database, `wrap-key`: a non-extractable AES-GCM `CryptoKey` | 2026-12-15 |

Before 2026-12-15 both were plain text in localStorage: `bc:config` (written by
`@getalby/bitcoin-connect`) and `nostr_nip46_app_keypair` plus up to ten old keys in
`nostr_nip46_app_keypair_history`. One script on the origin read them all (security review
2026-12-15, H1 and M1). They migrate on the first load after the change; nobody reconnects.

The non-secret localStorage keys beside them: `sk_wallet_meta` (`{connectorType, connectorName}`:
"a wallet is saved", read synchronously by Data Saver) and `sk_nip46_keys_encrypted` ("the app keys
are in the encrypted store", so "not loaded yet" is never taken for "absent").

## What the encryption buys, and what it does not

- It stops a scrape of localStorage, and no script can `exportKey` the wrap key.
- It does NOT stop a script that runs on this origin: that script can open the same database and
  decrypt while the page runs. The control for that is the CSP.
- It does NOT protect a copied browser profile or a device backup: IndexedDB stores the raw bytes of a
  structured-cloned `CryptoKey`, so a copy of the database carries the key with the ciphertext.
- The Android app therefore keeps its data out of every backup (review item M5, APK v1.6 / versionCode 7):
  `android:allowBackup="false"`, and two rules files that exclude every domain:
  `res/xml/data_extraction_rules.xml` (Android 12+, both `<cloud-backup>` and `<device-transfer>`) and
  `res/xml/backup_rules.xml` (Android 11 and lower). The flag alone is not enough: Android 12+ ignores
  it for device-to-device transfer when the app targets API 31 or higher (this one targets 36; on an
  Android 16 emulator the system still ran the app's backup agent), and only `<device-transfer>` stops
  it. Do not turn backup back on, and do not add an `<include>`: `lib/android-backup-rules.test.ts`
  fails on either. The cost: after a restore or on a new phone the app starts empty (wallet, signer
  pairing, downloads).
- The change reaches a phone only with the new APK: an installed APK older than v1.6 still backs up.
  A backup that v1.5 or earlier already made (Google backup, or Seedvault on GrapheneOS) stays where
  it is, with the ciphertext and the wrap key; v1.6 does not delete it. A user who had backup on and
  wants that copy useless revokes the NWC connection in the wallet, and removes the StableKraft
  connection in the signer app (Amber, Clave) before pairing again: the signer keeps the old NIP-46 app
  key authorized until that connection is removed, and a new pairing alone does not remove it.

## Rules (each one was a real failure mode)

- **Migrate before the import, and import only through the loader.** bitcoin-connect reconnects from
  `bc:config` at module load, and writes a plain copy on every connect until `init()` turns persistence
  off. `loadBitcoinConnect()` (`lib/lightning/bitcoin-connect-loader.ts`) migrates, imports, then calls
  `init({ persistConnection: false })`, once; `ensureBitcoinConnect` then connects from the encrypted copy.
  The wallet picker, `detectWalletProviderType` and the post-login restore used to import the library
  themselves: with Data Saver on, the restore ran before `init()` and wrote a plain `bc:config`. A guard
  test now fails on any other import of the library.
- **`init()` gets `autoConnect: false`.** The library default connects to an NWC string in the page hash
  (`#/?nwc=…`) unless a connect is already in progress. The library's own load-time reconnect used to be that
  connect; once the saved wallet reconnected only after `init()`, a crafted link raced it, and whichever
  connect finished first was saved over the user's record (review of #358). The app never uses the hash flow.
- **A page that clears localStorage also deletes the `stablekraft-secure` database** (`public/clear-cache.html`,
  `public/clear-all-caches.html`): `localStorage.clear()` used to remove the wallet and the app keys with it.
- **Delete a plain copy only after its encrypted copy reads back equal** (`putVerified`). With no usable
  store (outside a secure context: `crypto.subtle` does not exist on `http://<lan-ip>`; no IndexedDB),
  a plain copy that is already there stays and keeps working, and a NEW secret stays in memory only.
  Nothing writes a new plain copy.
- **Save in `onConnected`, clear only in the user's Disconnect.** Never clear in `onDisconnected`: the
  library calls its own `disconnect()` when a connect fails, so one dead relay at page load would
  delete the wallet. Disconnect deletes the record and the meta key, and never the Nostr backup.
- **No `requestProvider()` to restore a wallet.** It opens the library's modal when no provider exists,
  and while the saved wallet reconnects there is none.
- **Readers of the saved wallet are asynchronous** (`getConnectedNwcUri()`, `getSavedWalletConfig()`).
  A synchronous read during load gives a false "no wallet", and the post-login code then restores
  the Nostr backup over a wallet that exists.
- **"Not loaded" is not "absent" for the NIP-46 keys.** `getOrCreateAppKeyPair()` makes a new key when
  there is none, and a new key is a silent re-pair: the bunker no longer knows the app and every sign
  request hangs. It throws `NIP46_KEYS_NOT_LOADED` when the marker says encrypted keys exist and they are
  not loaded; every async entry point of `NIP46Client` awaits `ensureAppKeysLoaded()` first.
- **A new pairing gets past an unreadable record; a restore does not.** `ensureAppKeysLoadedForNewPairing()`
  (the pasted bunker URI in `LoginModal`, the nostrconnect QR in `useNip46Connection`) deletes a record it
  cannot decrypt (`SecretUnreadableError` from `lib/secure-store.ts`) and starts with no key: its pairings are lost
  either way, and without this no NIP-46 login could succeed on the device again. A backend error (IndexedDB busy,
  quota) is rethrown, never taken for "unreadable": it may pass, and the record may hold keys other pairings still use.
  Every restore path uses `ensureAppKeysLoaded()`, which never discards. `setCurrent`/`clearCurrent` before the load
  throw NOT LOADED for the same reason `getOrCreate` does: a write then would replace the saved keys.
- **No private key in sessionStorage.** `nip46_pending_connection` carries the public key and a relay only.
- **One wrap key per origin, made with `add`, not `put`,** so two tabs on a first visit cannot each write
  one and leave a record nobody can decrypt.

## Tests

```
npx tsx --test lib/secure-store.test.ts lib/lightning/wallet-store.test.ts lib/nostr/nip46-app-keys.test.ts
PROBE_ORIGIN=http://localhost:<port> node lib/lightning/wallet-store.browser-probe.mjs   # migration, connect, reload, Disconnect
E2E_ONLY=nip46 npm run e2e:signers   # a real nak bunker; checks the app key is encrypted at rest after login
```

The unit tests also guard the callers: `persistConnection: false`, the migration before the import, no
`requestProvider()`, no `bc:config` access outside the wallet store, and no plain app-key storage key
outside `nip46-app-keys.ts`, and no import of bitcoin-connect outside the loader.
