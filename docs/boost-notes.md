# Boost notes: whom a boost names, and which feed

Read before you edit `lib/nostr/boost-note.ts` (`boostNotifiedPubkeys`), `components/Lightning/BoostButton.tsx` or one of its call sites, `NowPlayingScreen`, `lib/playlist/db-track.ts`, `/api/music-tracks/[id]` or `/api/feeds/[id]`.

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
