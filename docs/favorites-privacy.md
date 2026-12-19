# Favorites privacy: public, private and off

Read before you edit `lib/nostr/favorites-privacy.ts` (`publishPlan`, `seedModeFromWire`), `lib/nostr/favorites-private-half.ts` or `decodePrivateFavorites` in `lib/nostr/favorites-single-list.ts`, or change how the list is encrypted.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "Same exit as a silent relay" names `docs/server-relay-sockets.md`. `strandedInPublicHalf` is gone: `carriedInOtherHalf` of `publishPlan` (`lib/nostr/favorites-privacy.ts`) replaced it.

- **What the private half names stays out of the public tags** (`withoutCarried`, through `namedFavoritesIn`), for an
  item that names its own feed (feed-first or item-first), an item under a feed entry, and any tag with an item guid at
  position 1. `namesFavorites` asks the same of a half for "is it empty?", and the mode decisions use it. A tag whose
  position 2 or feed guid we cannot read is carried and not counted. Until 2026-12-19 an item that names its own feed was
  not counted, so a track that this account had adopted from an encrypted list could go out as a public `i` tag on a
  list with no `visibility` tag. A new wire form of an item must be added there too. Pins: "an adopted private TRACK is
  not republished" and "an encrypted half is not empty" in `favorites-privacy.test.ts`.
- **Favorites have a public/private/off choice, and the private half is a SECOND list in `content`.**
  Public entries are `i` tags; private ones are a NIP-44 encrypt-to-self of a tag array. Three rules
  only work together, and each shipped as a production bug in the sibling app: the digest compares
  **decrypted tags, never ciphertext** (NIP-44's nonce makes ciphertext differ every time, so a
  ciphertext digest republishes forever); the baseline is **two records**, with the inactive half's
  claims **carried forward and cleared by the move, never re-derived** (nothing feeds that half, so a
  derived claim goes unbacked and cycle 2 deletes what cycle 1 merely carried — it takes **two
  cycles** to show); and the inactive half is carried on the wire but **never painted into local
  state**, because local state comes back as `local` and is republished into the *active* half, which
  private→public is a disclosure. Seeding a device's mode from the wire must have **each half answer
  only for itself** — public-first fails open and republishes a private list as plaintext, indexed
  tags → `favorites-cross-app`.
- **The privacy choice belongs to the LIST, not to this app.** Whichever half holds entries is the
  mode, and going private takes **everything** — including entries this app did not write and cannot
  resolve. The alternative was measured: 436 entries encrypted and **13 left public** because the
  other app wrote them, with nothing on screen saying which. 97% private is worse than a clear no.
  The move is **one direction only**: public→private may take another app's entries (it only reduces
  exposure, carries them whole, and anything that can decrypt undoes it), private→public may not (it
  publishes an `i` tag relays index and cannot be taken back). **Moved foreign entries are NOT
  claimed in the baseline** — nothing local backs the claim, so it reads as our own removal next
  cycle and deletes them. `strandedInPublicHalf` reports anything a switch could not move, and the
  control says it out loud: silence was the actual defect, the split was only the cause →
  `favorites-cross-app`.
- **An unreadable private half is a degraded read, not an empty one.** Same exit as a silent relay.
  `decodePrivateFavorites` returns `null` rather than `[]` for valid JSON that is not a tag array —
  a `JSON.parse` that succeeds on a non-array marks the blob readable-and-empty, and the next
  republish rewrites `content` from those empty lists. NIP-55 and read-only nip05 sessions **cannot
  encrypt at all**, which is a normal state, not an error → `favorites-cross-app`, `nostr-signer`.
