# The remote signer (NIP-46): its relays, and what a relay refuses

Read before you edit `lib/nostr/nip46-relays.ts` (`pairingRelays`, `SignerRelays`, `refusedRequestError`), the relay part of `lib/nostr/nip46-client.ts` (`startRelayConnection`, `sendRelayRequest`), `components/Nostr/hooks/useNip46Connection.ts`, the `relays` of a stored connection in `lib/nostr/nip46-storage.ts`, `lib/nostr/favorites-sync-failure.ts` or the notice on /favorites that shows its reasons. The rest of the signer is in the skill `nostr-signer`.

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
- **Every answer now arrives once per relay.** The client drops the second copy by event id, and drops an answer to
  a request that is already settled BEFORE the fallbacks for signers that change the id. Those fallbacks give an
  unknown answer to any pending `sign_event`, and a heart tap has two in flight: the kind 30001 item and the list.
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

Tests: `lib/nostr/nip46-relays.test.ts`, `lib/nostr/favorites-sync-failure.test.ts`, and
`E2E_ONLY=large npm run e2e:signers` — a stand-in for Amber that pairs from the link, two local relays, one with
strfry's limit, and a list of 464 entries. It also drives each notice on /favorites and its button
(`E2E_SCREENS=<folder>` saves screenshots).
