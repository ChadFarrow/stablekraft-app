# The remote signer (NIP-46): who it is, its relays, and what a relay refuses

Read before you edit `lib/nostr/nip46-pairing.ts` (`readSignerEvent`, `mayHoldWalletBackup`), `lib/nostr/nip46-relays.ts` (`pairingRelays`, `SignerRelays`, `refusedRequestError`), `lib/nostr/nip46-client.ts`, `components/Nostr/hooks/useNip46Connection.ts`, the `relays` and `proven` of a stored connection in `lib/nostr/nip46-storage.ts`, `lib/nostr/signer-sign-in.ts` (`savedSignIn`, `clearSignIn`), `lib/auth/signed-out.ts`, `/api/nostr/auth/logout`, `settleOldSignIn`, `endSignIn` and `logout` in `contexts/NostrContext.tsx`, `lib/nostr/bunker-scan.ts`, `lib/nostr/bunker-qr.ts`, `components/Nostr/BunkerScanner.tsx`, `lib/nostr/favorites-sync-failure.ts` or the notice on /favorites that shows its reasons. The rest of the signer is in the skill `nostr-signer`.

## Who the signer is

- **`readSignerEvent` decides for every relay event, and nothing else reads one.** It takes only content that is
  sealed (NIP-44) for this app's key and tagged with it. While a `nostrconnect://` pairing is open, only the answer
  whose `result` is the secret of that link counts; its author is the signer from then on. After that, and for a
  `bunker://` link (which names the key) and a restored connection, only that key counts. Do not add a second
  reader, an "also accept" for one signer app, or a wider relay filter.
- **The secret is good once, and the pairing ends**: with the right answer, when the dialog closes, or after
  `PAIRING_LIMIT_MS`. An answer WITHOUT the secret does not end it. It changes nothing but the hint in the dialog
  (`unprovenAnswer`), which tells the user to update the signer or to use its `bunker://` link.
- **What the signers return** (their source, read 2026-12-19; not run): for a `nostrconnect://` link Amber, Clave,
  Primal (Android), nak, Aegis and nsec.app all return the secret. Each uses an id of its own, so match on `result`.
  Clave repeats the answer with a new id until it gets a request; Aegis sends `auth_url` first. Amber returns it
  since 3.0.0 (November 2024), and answered in NIP-04 until about 3.4.1: this app does not read that, it shows the hint. For a
  `bunker://` connect request Amber, nak and Aegis say `ack` and Clave returns the secret that was sent: both are
  fine there. Amber and Primal sign with a key that is not the account's, so ask `get_public_key` after the pairing.
- **A `bunker://` signer answers with the key of its link.** NIP-46 says so, the request is sealed for that key, and
  Amber, Clave, nak and Aegis sign with it (for Aegis: `server_nip46_signer.dart` at fb6c099 takes the private key of
  the `p` tag of the request for both). 3d8d42ca (2026-01) made room for an Aegis of that time that used two keys; the
  Aegis of today does not need it. A signer that answers the connect request with another key gets its own message at
  once (`SignerKeyError`).
- **Answers go to their request by id, and by id only** (`settleRequest`), never by the shape of the result. A signer
  that changes the id times out.
- **`proven` goes with the saved connection**, and only an answered pairing or a `bunker://` handshake sets it. A
  connection from before it was recorded (2026-12-19) has none, and nothing signs through it.
- **A remote-signer sign-in without `proven` ends at the next page load** (Chad, 2026-12-19), here and in the session
  cookie, with one line: "Please sign in again with your signer app." `savedSignIn` decides. A `bunker://` sign-in is
  asked first, for `PROVE_LIMIT_MS`, and stays when its signer answers for the same account. Extension, NIP-55 and
  NIP-05 sign-ins are not touched, and nothing but the sign-in is removed from the browser. The proof of a SIGN-IN is
  `nostr_signer_proved_account`, not the saved connection: that one expires after 7 days without use. When the
  logout request gets no OK, the sign-in is left for the next load, because its cookie could not be ended. A signer
  that answers after the limit saves nothing: a request to it waits 120 s, and the sign-in has ended by then.
- **Every restore goes through `restoreSigner`** (`nip46-client.ts`). It refuses a connection without `proven` and
  closes the client when the restore fails; before, each of five callers had its own copy and left the sockets open.
- **The saved connection ends 7 days after its signer last answered for the account** (`renewNIP46Connection`; Chad,
  2026-12-24: it stays as long as he uses the app). Until then it ended 7 days after the pairing, also with daily use.
  - **`restoreSigner` asks the signer for its account, in the background** (`renewIfAnswered`). A restore alone is no
    answer: `authenticate()` gives back the saved account when a relay is up. Amber (`addConnectDefaults` at f147ab8),
    Clave (`LightSigner.swift`) and Bunker46 answer `get_public_key` without a prompt (their source, read 2026-12-24;
    not run).
  - **Nothing before that question may wait in short timer steps.** Until 2026-12-26 a restored `nostrconnect://` sign-in
    waited 5 s, in 50 steps, for a relay that nobody opened: 5 s before the first signature after each page load, and a
    shorter visit was no use. A hidden tab gets one timer a second, so there it was 50 s. `authenticate()` opens the
    relay itself now. The test puts its tab in the background on purpose: headless Chrome on a Mac hides every tab but
    one, on Linux none, so the same commit was green on one machine and red on the other.
  - **A page load does not restore the signer by itself.** `UnifiedSigner` starts when something first needs it, and
    most visits sign nothing. So `NostrContext` asks on a visit, when the last answer is more than a day old
    (`takeRenewalTurn`), and once an hour while the signer stays silent. Not on each load: a signer can show a prompt
    for each question, or for each connection over a `bunker://` link without a secret.
  - A signature that fits the account renews too, for a signer on a phone that slept at the page load.
- **A renewal changes `expiresAt` in rows that are there, and nothing else.** Never call `saveNIP46Connection` after a
  restore: an answer can come after a sign-out in another tab, and a save puts the connection back
  (`signer-reconnect.ts` did, before its ping). The one save that stays is in `proveSavedSignIn`, to record the proof of
  an old `bunker://` sign-in. A renewal needs `nostr_user` and a remote login type for the same account, and
  the pairing that the next page load would restore. A row alone does not say that somebody is signed in: the row of
  another account can stand beside the sign-in.
- **A sign-out clears the saved signer connection, in one synchronous step** (`clearSignIn` in `signer-sign-in.ts`):
  the user, the login type, the current connection, each row of that account in the per-account list, the record of an
  open pairing, and what the `nostr-login` package saved for that account. A new place that holds a connection or a part
  of a pairing link goes into that function and its test in the same PR. Three rules hold:
  - the row of another account stays;
  - nothing puts a connection back: an answer of the signer that comes after a sign-out, also one in another tab,
    writes nothing (`renewNIP46Connection`, `proveSavedSignIn`, which also closes its client). `nostr-login` writes its
    record itself, so `endSignIn` (the part of `logout` that the app also calls itself) ends its signer first, with the package's own event `nlLogout`. A profile answer that comes
    late writes no user (`stillSignedIn` in `NostrContext.tsx`);
  - the app's own NIP-46 key stays, encrypted (docs/secrets-at-rest.md): it belongs to the browser, not to a sign-in.
- **The session ends with the sign-out, also when its request fails** (`lib/auth/signed-out.ts`, 2026-12-31). The session
  cookies are httpOnly, so only an answer of the server can delete them. `endSignIn` therefore first sets a cookie of the
  page's own, `sk_signed_out`: it needs no request and goes with every later one, and `requireUser` and `checkAdminAuth`
  then take no session from this browser. The mark only refuses. The answer to a sign-out deletes it with
  the sessions, and so does a sign-in. A page load that finds the mark sends the sign-out once more, once per load: no
  timer and no second try. Safari keeps a cookie that a page sets for 7 days, so there the next load must
  come within them.
  - The admin session (`sk_admin`) ends too: the admin page opens it with the signer of the person who is signed in,
    so it is that person's. The admin page's own "Logout" still ends that session alone. The bearer secret of the
    nightly jobs does not depend on any of this.
  - The sign-in and the sign-out refuse a request from a page of another site (`otherSiteResponse`, by `Sec-Fetch-Site`):
    they read no cookie, so SameSite does not cover them. Pins: `lib/auth/sign-out.test.ts`, `npm run e2e:sign-out`.
- **A page load with nobody signed in clears every saved signer connection** (`clearUnusedConnections` in
  `signer-sign-in.ts`, called by `NostrContext`): the current one, the per-account list of every account, and the records
  of `nostr-login`. With somebody signed in it changes nothing. One row stays: a current connection that is less than 10
  minutes old. The sign-in dialog of another tab looks for that row (`Nip46Connect.tsx`, every 2 s, and later in a
  background tab), and without it that sign-in runs into its time limit. A new place for a connection goes into both
  functions.
- **When the connection has ended, the sign-in stays and nothing can sign.** `ReconnectResult.ended` says so: a retry
  cannot help, so the toast has no "Reconnect" and the notice on /favorites opens the sign-in (`signer-ended`).
- **The wallet backup is for a sign-in in which a signer signed for the account** (`backupAccess`, `SIGNED_LOGINS`: a
  list of the login types that may, so a new type has none until it is added). It also compares the account of the
  signer with the account of the backup, and `signAndPublish` checks the author of the signed event before it opens a
  relay.
- **Only the signer names the account** (`signedInAs`). `restore(saved, account)` tells the client which account is
  signed in, and a signer that names another one ends the restore with `SignerAccountError`. A caller never writes the
  session's account into the connection; after a login it is the author of the event that the signer signed.

## Scan a bunker:// link

A web bunker shows its link as a QR code on a computer. On a phone, "Scan" beside the link field reads that code with the
camera (Chad, 2026-12-24). The code comes from Boost Me Bitch (its #1038). Test: `lib/nostr/bunker-scan.test.ts` and
`npm run e2e:bunker-scan`, where Chrome plays a clip as its camera. A real camera and its permission question are in no test.

- **A found link takes the path of a pasted one** (`connectUri` in `LoginModal.tsx`): one connect, the same errors. It
  accepts only `bunker://` with a key of 64 hex characters. For any other code, `nostrconnect://` too, one line says what
  it is, and the camera stays on.
- **One code, one attempt.** The code stays in view and its secret is good once, so the camera is off before the connect
  starts. Do not move `stop()` after `onLink`.
- **A scan says what it does.** It has no button press at the end, so a `role="status"` line outside the scanner says
  "Connecting to your signer…", and the error box of the dialog is a `role="alert"`.
- **Mounted is on, unmounted is off.** The cleanup of `Camera` stops the track. Every way out must unmount it: Stop, Back,
  ✕, Escape, a found link, a page in the background, a camera that the phone takes away.
- **No audio track, ever.** Asking for one moves iOS to its recording session, and the song stops.
- **The picture and the text of a code stay on the phone.** No message quotes a code (it can be a private key), and nothing
  logs, stores or sends it. The errors and debug lines of `nip46-client.ts` name the relays, never the link, the
  parameters of a request or the answer to `connect`: each can hold the secret of the link.
- **`camera=(self)` in `Permissions-Policy`** (`next.config.js`) is what lets the page ask at all. The camera also needs
  https (or localhost).
- **The reader is `qr`, an exact pin, on every browser**, because Safari has no `BarcodeDetector`. It loads when the camera
  opens. It is plain JavaScript, so the CSP needs nothing for it. After an update of `qr`, run both tests.
- **Phones and tablets only** (`canScan`), and not in the Android app: its manifest asks for no camera, so that needs a new
  APK.

## Its relays

- **A request to sign a list is larger than the list, and the relay measures the request.** NIP-46 puts the event to
  be signed in another event. NIP-44 pads a plaintext above 40,960 bytes to 49,152 and base64 adds a third, so from
  about 38 KB of list the kind 24133 event is 66 KB. strfry refuses an event above 65,536 bytes by default, and
  `wss://nos.lol` does: of 15,000 events read there on 2026-12-19 none was larger. The list itself (40.5 KB, 464
  entries) fits every relay, so a relay probe, a read and a small signature all look healthy. The signer's ANSWER
  is 273 bytes larger again, so there is a narrow band where the request passes and the answer is refused.
- **So the pairing link names TWO relays, and one of them must take large events** (`pairingRelays`: nos.lol, then
  relay.primal.net, where events up to 437 KB were seen). The signer listens and answers on the relays of the link
  and on no others: publishing a request anywhere else is no success, and adding a relay in the app alone does
  nothing. **A pairing made before 2026-12-19 has one relay and keeps it until the user signs in again.** Check a
  replacement relay for size before you use it: read its recent events and look for one above 65,536 bytes. Its
  NIP-11 document did not settle it.
- **A relay is up only when its socket AND its subscription are up** (`SignerRelays`). A relay that was reconnected
  by a publish took the request and nobody heard the answer, which looks like a signer that is silent for 120
  seconds. `RelayManager.subscribe` skips a relay that is not connected yet, without a word; that is how the
  "backup relays" of this client never had a subscription.
- **The pairing link waits for the FIRST relay, a request waits for both** (`listenOnAny`, `listen`). Waiting for a
  backup before the link was on screen cost 6 s once (df2a3345). A request cannot skip the wait: the late relay
  may be the only one that takes it.
- **A sign-in dialog that is closed closes its pairing.** The client used to go on listening until the page was
  reloaded, and a late answer of the signer finished the pairing.
- **Every answer arrives once per relay.** The first copy settles its request, and the second finds none to settle.
- **The list is published only when the signer signed the list** (`signedAsAsked`): same kind, same content, this
  account, and every tag that was asked for, in order. A publish replaces the event, so a wrong or short answer
  would be the whole list gone, in every app that reads it.
- **A failure keeps its reason** (`SignerRequestError.failure`, then `SyncFailure`). Until 2026-12-19 all of them
  became one flag and the page said "Couldn't reach the relays", while the relays answered the read in 7 ms. "Too
  large" is said only when EVERY relay of the signer refused for size: then a retry cannot help and a new pairing
  can. `syncFailureNotice` gives each reason its own words and one action: run the sync again, reach for the signer
  first, or open the sign-in (`components/favorites/SharedFavoritesNotice.tsx`). A new reason needs both.
- **The next limit is near 700 entries.** NIP-44 v2 as first published, and nostr-tools before 2.20, refuse a
  plaintext above 65,535 bytes. No relay choice helps there; a smaller or split list is a change of the shared
  format, so it starts in PC20-Nostr.

Tests: `lib/nostr/nip46-renewal.test.ts` (the 7 days, with a moved clock); `lib/nostr/nip46-pairing.test.ts` and
`E2E_ONLY=pairing npm run e2e:signers` (who the signer is, over one relay and two, a reload, the wallet backup, the end
of an old sign-in, and page loads on day 6, 12 and 20, and a page load in a second tab during a pairing); `lib/nostr/signer-sign-in.test.ts`; `lib/nostr/nip46-relays.test.ts`, `lib/nostr/favorites-sync-failure.test.ts`, and
`E2E_ONLY=large npm run e2e:signers` — a stand-in for Amber that pairs from the link, two local relays, one with
strfry's limit, and a list of 464 entries. It also drives each notice on /favorites and its button
(`E2E_SCREENS=<folder>` saves screenshots).
