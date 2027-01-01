# Secrets at rest in the browser

Read this before you edit `lib/secure-store.ts`, `lib/lightning/wallet-store.ts`,
`lib/lightning/bitcoin-connect-loader.ts`,
`lib/nostr/nip46-app-keys.ts`, the app-key functions in `lib/nostr/nip46-storage.ts`, the
wallet setup in `components/Lightning/BitcoinConnectProvider.tsx` (`ensureBitcoinConnect`,
`disconnectWallet`), `lib/auth/browser-account.ts`, any code that stores a key, a token or a connection string
in the browser, or a boost setting or wallet flag,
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
"a wallet is saved", read synchronously by Data Saver), `sk_last_account` (whose wallet it is), `sk_last_sign_out` (when somebody last signed out) and `sk_nip46_keys_encrypted` ("the app keys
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
- **Save in `onConnected`, clear in the user's Disconnect, at a sign-out and when another account signs in.** Never clear in
  `onDisconnected`: the library calls its own `disconnect()` when a connect fails, so one dead relay at page
  load would delete the wallet. A clear deletes the record and the meta key, and never the Nostr backup. The
  meta key goes first, in one synchronous step, and a record without it is deleted and never used: a page that
  closes in the middle of a clear leaves no wallet.
- **The wallet and the boost settings go with the account** (`lib/auth/browser-account.ts`; Chad, 2026-12-31).
  When another account than the last one signs in, no wallet is connected and the settings are the defaults. The
  same account finds its settings again. Only the last account is kept: after A, then B, then A again, A starts with
  the defaults too.
- **A sign-out disconnects the wallet, in every tab** (`endWallet` in the same file; Chad, 2026-12-31). The person gets it
  back from its Nostr backup at the next sign-in, or by hand. Before that date a sign-out left it connected,
  because people signed out to reseat a broken signer; "Reconnect" in the settings does that without a sign-out.
  - Only the person's own sign-out (`logout` in `NostrContext.tsx`). A sign-in that the app ends itself (the session is
    over, an old sign-in with no proof) calls `endSignIn`, and the wallet stays: nobody left the browser.
  - The keys go first, in one synchronous step. Then the page lets go of the wallet in use (`WALLET_ENDED_EVENT`), and of
    one that is still connecting: the library's `disconnect()` drops that connect, and it runs only after the page has begun
    to reconnect the saved wallet, or that connect would come back after the sign-out.
  - A boost that runs in the tab of the sign-out ends with its wallet, as after Disconnect. Another tab stops before its next
    payment (`sk_last_sign_out`) and loads again.
  - The wallet picker stays mounted, so it lets go too: of a pasted connection string, and of a restore from the backup that
    still waits for the signer (`WalletConnectModal.tsx`; part 6 of `lib/nostr/nwc-backup.browser-probe.mjs`).
  - A text that sends a person to the log-out ends with `LOG_OUT_COST`, and names first what helps without one (a retry, or
    "Reconnect signer" in the settings). The unit test finds the usual forms of such a text without it.
- **How both of these are done:**
  - Another account: in one place, at the start of a page load (`settleAccount`, called while `NostrContext.tsx`
    loads, before the first render), because every sign-in ends in a page load. A sign-in without one needs its own call.
  - `sk_last_account` holds the last account. On a browser from before it, the account that is signed in counts, else
    the last signer (`nostr_preferred_signer`; a NIP-05 sign-in writes none).
  - A wallet that is connected before anybody signed in goes to the first account. One that is connected after a
    sign-out counts as the last account's.
  - A browser extension that has a wallet of its own (`window.webln`) connects it after a sign-in, as on a new browser.
  - Another tab loads again (`NostrContext.tsx`), but not at the first sign-in of the browser. Until then `isStillOurAccount()` stands right before each wallet
    call, with no `await` between, so a boost that runs ends with the old wallet or stops. The settings, the boost name
    and a new connection of such a tab are not saved.
  - A new boost setting in localStorage belongs in `OF_THE_ACCOUNT`, and a key that says which wallet is connected in
    `OF_THE_WALLET`. Pins: `lib/auth/browser-account.test.ts`, and the lanes wallet to nip05 of `npm run e2e:sign-out`.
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
