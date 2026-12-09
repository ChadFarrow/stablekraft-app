# Boost notes: whom a boost names, and which feed

Read before you edit `lib/nostr/boost-note.ts` (`boostNotifiedPubkeys`), `components/Lightning/BoostButton.tsx` or one of its call sites, `NowPlayingScreen`, `lib/playlist/db-track.ts`, `/api/music-tracks/[id]`, `/api/feeds/[id]`, the AutoBoost recipients in `contexts/AudioContext.tsx`, `lib/lightning/vts-splits.ts` or `lib/lightning/platform-fee.ts`.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

- **A boost note names people from ONE list, and each entry is both a `p` tag and an @mention.**
  `boostNotifiedPubkeys` (`lib/nostr/boost-note.ts`) merges the feed's `<podcast:person>` / `<podcast:txt>` npubs —
  persons first — with the split recipients' resolved pubkeys. Built separately, an artist is notified but invisible
  in the body: that shipped, and Jumble showed only the booster, reached through the MSP 2.0 split. Only **five of
  fourteen** `BoostButton` call sites pass a `persons` prop, so the button also names whatever its own boost-time
  lookups return — `/api/music-tracks/[id]` (track and `Feed.persons`) and `/api/feeds/[id]`. Those two routes must
  keep returning `persons`, or every playlist, favorites, track-card and now-playing boost names nobody again, in
  silence. `channel-persons.test.ts` pins the write side, the read side and both lookups → `lightning-boost`.
- **`remoteFeedGuid` beats `BoostButton`'s own lookup ON PURPOSE, so a wrong one is published as fact.** For a VTS
  segment `NowPlayingScreen` passes the remote item's feed, which legitimately differs from the episode's; preferring
  the lookup would break that. The price is that every caller must be right. The playlist database fast path returned
  `Track.guid` — the ITEM guid — as `feedGuid` for 137 of 137 ITDV tracks, so every playlist boost published
  `podcast:guid:<item guid>`, a feed that does not exist, on a note that cannot be edited (#264). Fix a wrong guid at
  its source (`lib/playlist/db-track.ts` for playlists), never by reordering the button's fallbacks →
  `lightning-boost`.
- **A reparse clears a Wavlake track's split when the feed moved the split to the channel** (2026-12-06).
  Wavlake's naddr feeds carry `<podcast:value>` on the channel only (artist 90%, `wavlake@wavlake.com` 10% fee), and
  `applyParsedItemFields` used to write `v4vValue` only when an item had one, so every track kept its old item split
  — Wavlake's keysend node — and every boost path, which prefers the track's split, kept paying it. The reset needs
  positive proof: the item found BY GUID in the raw XML with no `<podcast:value` (`itemDeclaresValue`,
  `lib/feeds/item-block.ts`), never "the value parser found nothing", because that parser finds its item by title
  and a title miss reads as no split. It also needs a split on the CHANNEL (`channelDeclaresValue`, items cut out:
  `parsedFeed.v4vValue` is the first `<podcast:value>` anywhere, an item's when the channel has none, and the final
  review found that reading it would hand one track's boosts to another track's split), content fetched from a
  wavlake.com host and, after redirects, answered by one (the URL each path fetches: `refresh-by-url` reads the
  row's stored URL since #331, `refreshFetchUrl`), and a stored value with no `itemGuid`/`feedGuid`/`remoteStartTime`. The three reparse paths build it
  with one helper, `staleValueResetFor`, so those checks cannot drift between them. It writes `Prisma.DbNull` (a
  bare `null` is refused for a `Json?` column) and logs `[value-reset]`. Every boost site then pays the album's
  split: the album page, Now Playing and AutoBoost fall back in code, the playlist rows' manual boost through
  `/api/music-tracks/[id]` (`track.v4vValue || Feed.v4vValue`), and playlist auto-boost through
  `trackSplitOrFeed` (`lib/playlist/db-track.ts`) in both resolver paths. Before that last one, a playlist handed
  AudioContext a track with no split, and auto-boost skipped it with a `console.log` that production strips: it paid
  nobody and said nothing. Pinned by `lib/item-value-reset.test.ts` and `lib/playlist/db-track.test.ts`.
- **A VTS song boost's rows come from `lib/lightning/vts-splits.ts`, and each one keeps its routing key** (2026-12-09).
  A node recipient's `customKey`/`customValue` tells a shared node (Alby `696969`, Wavlake `16180339`, Fountain
  `906608`) whose account to credit. Chapter AutoBoost (`triggerChapterAutoBoost` in `contexts/AudioContext.tsx`)
  rebuilt every row as `{ name, address, split, type }` in six places, so on 2026-12-08 11,497 of the 23,531 remote
  rows behind 7,613 of 9,441 VTS segments reached the node with no account on them. It also merged rows by display
  NAME, so two different wallets with one name became one payment. Rows now merge by destination only: the address
  (case ignored) plus the routing key, because two artists on one Wavlake node share the address. The manual VTS
  boost in `NowPlayingScreen` had the same two faults and gets the same helper in its own (UI) change. Pinned by
  `lib/lightning/vts-splits.test.ts`, which also fails on a row built in `triggerChapterAutoBoost` without the key.
- **The 2 sat StableKraft fee is its own LNURL payment after a boost that paid** (`lib/lightning/platform-fee.ts`).
  The boost button and chapter AutoBoost send it; the track-end AutoBoost sends none (Chad, 2026-12-09). A failed fee
  never fails the boost: it goes into the report as `feeStatus: 'failed'`. No retry from the caller, because
  `sendPayment` retries itself and a second invoice pays twice. Pinned by `lib/lightning/platform-fee.test.ts`.
