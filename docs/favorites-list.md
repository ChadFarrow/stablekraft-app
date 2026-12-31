# The shared favorites list (kind 10333): reading, merging and publishing

Read before you edit `lib/nostr/favorites-single-list.ts` (`mergeSingleList`, `frameForCompare`, `projectNodes`, `publishedRecordFrom`, `itemClaim`, `suppressOwnRemovals`, `nextListTime`), `lib/nostr/favorites-sync-client.ts` (`publishSingleList`), `lib/nostr/pc20-identifiers.ts` or `/api/favorites/sync-shared`, change `SHARED_FAVORITES_APPLY_DELETES`, or write a new form of the list.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "This file used to state" names `CLAUDE.md`.

- **The shared favorites wire format is sequenced reader-first, across two repos and a spec.** The order is: land
  it in [PC20-Nostr](https://github.com/ChadFarrow/PC20-Nostr/blob/main/pc20-favorites.md), teach
  **both** apps to *read* the new form, and only then start *writing* it. Writing a form the other app can't read
  doesn't fail — it silently makes favorites invisible on the far side, which is worse than the format it
  replaced. The channel is now **kind 10333**, one plain replaceable event; the kind:30078 two-list design it
  replaced is deleted, and its events survive on the relays only as a rollback path.
  **This is not theory, and the order is not a formality.** On 2026-08-25 this app shipped the private
  half and switched a real account to Private while Boost Me Bitch still hardcoded `content: ''`. For
  about an hour, one favorite toggled there would have erased 436 encrypted entries — silently, no
  undo, on an event that keeps no history. Nothing was wrong with any rule; the halves shipped in the
  wrong sequence. **Before switching on anything that writes a new form, go and read the other app's
  shipped `main` and confirm it handles it** — not its open PR → `favorites-cross-app`.
- **An item entry may name its own feed, and the ELEMENT COUNT is the only thing that says which is which.**
  `['i','podcast:guid:<feed>']` is a feed favorite; `['i','podcast:guid:<feed>','podcast:item:guid:<item>']` is one
  item of that feed; `['i','podcast:item:guid:<item>']` is the LEGACY form and still takes its feed from the entry
  above it. Position 1 is byte-for-byte the same string on the first two, so a reader that branches on it turns one
  saved episode into a followed show — it does not lose the item, it silently promotes it. A position 2 we do not
  recognise makes the whole entry unreadable, never a feed favorite. An entry's kind is the kind of its LAST
  identifier, or `podcast:item:guid` stops reaching the `k` tags and `#k` discovery misses every item favorite.
  **This app READS AND WRITES the new form, and all four stages are shipped.** A legacy item is rewritten once, with
  the identifier MOVED to position 2 — never appended as a third element — using the feed it was read under, and the
  rewrite is idempotent. An item whose feed nobody knows goes back exactly as it arrived: a placeholder guid is an
  invented one. **A feed entry is written only for a feed the user chose** (stage 3): an item names its own feed, so
  a group held only to supply that guid emits its items and no feed tag, and giving up a feed favorite while a track
  of it stays favorited is now an ordinary removal rather than the inexpressible case it used to be. Reading the
  legacy form stays mandatory — every list published before the revision writes items that way, and dropping the
  path makes them unresolvable rather than unlabelled → `favorites-cross-app`,
  [`pc20-favorites-feed-guid-migration.md`](https://github.com/ChadFarrow/PC20-Nostr/blob/main/pc20-favorites-feed-guid-migration.md).
- **The ITEM-FIRST item is READ, carried byte for byte, and never written here yet** (PC20-Nostr #59, rollout step 2).
  `['i','podcast:item:guid:<item>',<NIP-73 URL hint or ''>,'podcast:guid:<feed>']` is the same entry as the
  feed-first item — the pair — so it parses to an `item` node (`itemFirstOf`), projects under the feed it names,
  and the reconcile matches it by that pair. Before 2026-12-13 it parsed as a `loose` node and projected as an
  ORPHAN: `/api/favorites/sync-shared` then favorited whatever local track had that item guid, under any feed,
  and the next publish appended a feed-first twin of the same pair beside it (`e2e:signers` item-first phase
  reproduced both on the old code). Four places read an `i` tag by position and each needed it: the parser,
  `bandOf` (band 3), band 3's grouping key (`namedFeedOf`: position 3, not 1) and the `k` derivation in BOTH
  `tagsFromNodes` and `frameForCompare` (`entryKind`) — `tag[2] ?? tag[1]` does not fall back on the empty hint,
  so a list of only item-first items lost `k podcast:item:guid`, and rule 5 must derive the same `k` or it
  republishes on every load. **Only a two-element legacy tag is an orphan**: an item identifier with anything
  after it (a URL hint, an unreadable position 3) is carried and never resolved by its item guid alone. **This
  app originates item-first only at rollout step 4, after Chad's separate yes** — until then a new item is
  written feed-first. Pins: the item-first tests in `favorites-single-list.test.ts`, conformance vectors 6, 26,
  27, 32, `npm run e2e:signers` (`E2E_ONLY=item-first`).
- **An entry that names its feed is matched by the PAIR, never by the item guid alone.** `Track.guid` is unique
  in this database, but an item guid is unique only inside its feed, so the one row a guid finds can belong to
  another album. `matchSharedTracks` (`lib/favorites/shared-track-match.ts`) requires the row's `Feed.guid` to
  match (letter case ignored; the item guid byte for byte), with no guid-only fallback: a pair we cannot match
  is reported unresolved. This applies to feed-first entries too, so a track whose feed has a null `Feed.guid`
  no longer resolves from the list. Only an entry that names no feed (a legacy orphan) still matches by item
  guid alone.
- **Which copy is the list, and the `created_at` of the next one** (spec vector 33,
  `lib/nostr/replaceable-copy.ts`). The read takes the highest `created_at` and, on a tie, the LOWEST `id`
  (`preferAuthoredEvent` → `isNewerCopy`); before 2026-12-13 a tie went to whichever relay answered first. Both
  publish paths sign with `nextListTime(read.updatedAt)`, which is `nextCreatedAt` = `max(now, read.created_at + 1)`,
  so the conformance suite tests the rule that ships; before 2026-12-19 they signed with `now`, so a device whose clock ran behind could sign an event older than the one it read — the relay keeps the
  newer, may still answer OK, and the published record then claims a list that never landed.
- **An older copy on a relay gets the newest event back, UNCHANGED, and only when nothing is in doubt** (spec vector
  35, the old-copy rule). A relay that was down at a publish keeps its old copy. `repairOlderCopies` in
  `favorites-sync-client.ts` sends it the very event read: same `id`, `sig`, `created_at`, tags and `content`, no
  signer call. **But the older copy can be the last good list**, when the newest one is a wipe by another app, and
  the send destroys it. So `repairPlan` (`lib/nostr/favorites-privacy.ts`) sends to NO relay unless, on this same
  read, every relay answered (`everyRelayAnswered`, much stricter than `trustworthy`), both halves of the newest list
  are open, each older copy has no encrypted half or the same bytes, and the newest list keeps more than half of
  what each older copy names (a feed that only places legacy items is not counted, a tag we cannot read is). An older encrypted half is never opened for this (that asks the signer), so a private
  list whose encrypted half changed is not repaired. Neither is any list while one relay of the set is dead: a relay
  with an old copy is a small fault, a wiped list is a big one.
  - **A copy from an earlier read, or what this device saved, is no evidence**: the earlier read can have saved the
    wipe. Until 2026-12-25 this app sent after every read with no comparison, and lost the list in both cases that
    Reed Bender found on OnlyBoosts (ReedBTC/onlyboosts#5): 20 entries on a relay that was silent at first and a newer
    wipe to 1; and 81, 2 and 3 encrypted entries on three relays.
  - Right before the send the behind relays are read once more, and only the very copy that was compared is written
    over: a signer can take a minute to open the list, and another app can publish in that time.
  - The one call is in `publishSingleList`, where the relays already hold what this device would publish. A sync that
    publishes sends its own list to every relay, and one that refused has a doubt already. The signed-in account and
    the stored mode are asked again right before the send. Each (relay, event) goes once per page, and only to relays in the
    read set (which is the publish set, so `dev:isolated` reaches loopback only).
  - A relay that returned no copy is not sent anything: the rule covers an OLDER copy, not a missing one.
  - Pins: `favorites-privacy.test.ts` (Reed 1, Reed 2), `relay-read.test.ts`, `replaceable-copy.test.ts`, conformance
    vector 35, `npm run e2e:signers` (item-first: the send; old-copy: each doubt).
- **No URL in what this app writes** (spec 5b705e1b). A feed entry is two elements, the feed-first item spends
  position 2 on the item, and when item-first writing is turned on (step 4) its hint is `""`. A hint another
  writer put there is carried byte for byte. **Size warning, not a rule:** a private list of more than 40,960 bytes
  of plaintext makes an event over 65,536 bytes, strfry's default limit, so such relays refuse it. The 60,000-byte
  refusal (`PRIVATE_PLAINTEXT_MAX`) stays the only cap.
- **Rule 5 compares the read PUT THROUGH THIS WRITER'S OWN FRAMING, never as it arrived, and that is a different
  question from the digest.** The digest asks "did WE publish exactly this before"; rule 5 asks "does the RELAY
  already hold it" — and only the second notices another app editing the event, while a device that has never
  published has no digest at all and republishes a list nothing had changed on its first load. Two conforming
  events differ byte for byte: a `k` beside every `i` and one `k` per distinct kind at the end are both legal and
  mean the same list, and the positions of `alt` and `visibility` are free the same way. `frameForCompare` renders
  both sides the same way and carries the visibility the READ states, because ours would make a list that
  predates the tag differ from itself forever → `favorites-cross-app`.
- **A published-record claim on an ITEM is the PAIR, and the record is keyed by BARE GUID throughout.** An item
  guid is unique only inside its feed, so a record keyed on the guid alone cannot tell two items in two feeds
  apart: take one back and the merge reads the other as ours-and-removed and drops it. `itemClaim(itemGuid,
  feedGuid)` is `feed|item` — feed first, because a feed guid is a UUID and an item guid is routinely a permalink
  URL. `claimedItem` accepts the bare legacy form too, and that IS the migration: a stored record keeps working and
  is rewritten paired by the next publish. **`publishedRecordFrom` claims a feed only when `favorited !== false`** —
  a group held only to supply its items' feed guid writes no entry, so claiming one asserts something that was never
  on the event, and two cycles later the merge deletes another app's feed favorite for that guid. **The record is
  also what licenses a retraction**: a feed entry we claim and no longer hold is our removal and goes, while one we
  never claimed is another app's and stays, whatever this device holds. `suppressOwnRemovals` builds the pair from the track's own `feedGuid`
  and falls back to `claimsAnyItem` when it has none: failing to match there fails OPEN, and the entry it lets
  through is re-created as an inbound favorite minutes after the user deleted it → `favorites-cross-app`.
- **Rule 5's framing must NOT re-band.** `frameForCompare` regenerates `alt`, restates `visibility` and rebuilds the
  trailing `k` tags, and deliberately leaves the ORDER alone. Rendering the parsed read through `tagsFromNodes`
  instead — which is what this started as — normalises the order too, so a list that arrived interleaved compares
  equal to our banded output and the reordering is never published: the event stays unbanded forever while this
  writer believes it agrees with it. `SingleList.tags` carries the read's raw array for exactly this comparison →
  `favorites-cross-app`.
- **`projectNodes` may not edit the node list it projects from.** `groups` aliases each node's own group object, so
  folding an item entry's guid into one by pushing would add it to the NODE LIST too — and the republish would then
  emit that item twice, once as a group member and once as its own entry. Copy the group into the projection
  instead. The projection is what this app models; the node list is what it republishes → `favorites-cross-app`.
- **Kind 10333 has TWO live writers, so every publish must read first and merge.** Publishing replaces the whole
  event, so a writer that sends what it holds without reading deletes everything the other app added — silently,
  on someone else's device, with no undo. Boost Me Bitch started publishing 2026-08-13, which retired the
  single-writer assumption this file used to state. `publishSingleList` therefore reads, merges via
  `mergeSingleList` against the device-local `sk_single_list_published:<pubkey>` record, and refuses to publish on
  a degraded read → `favorites-cross-app`.
- **The parsed list is an ORDERED NODE LIST, and a republish must be rendered from `nodes` — never from
  `groups`.** `groups`/`orphanItemGuids` are a *projection* holding only what this app can model; the node list is
  what also carries foreign tag types, foreign `k` values, `podcast:publisher:guid` entries and malformed
  `podcast:guid:` values, whole and in position (spec §4, *Carry what you can't read*). Rendering the projection
  instead compiles, type-checks and silently deletes every one of them on the other app's behalf — which is what
  shipped until 2026-08-14. A loose node also must **not** close the open feed group: dropping a non-UUID
  `podcast:guid:` reparented every item after it to the previous feed, well-formed and invisible →
  `favorites-cross-app`.
- **Inbound removals do not propagate.** `favorites-sync-client.ts` hardcodes `baseline: []` on the
  `/api/favorites/sync-shared` call and `SHARED_FAVORITES_APPLY_DELETES` defaults off, so unfavoriting in the
  other app never reaches this one. This fails safe — nothing is destroyed — but it is not symmetric with our
  outbound removals, which do work → `favorites-cross-app`.
- **A favorites entry is ambiguous in TWO directions, and each guard is wrong without the others.** Naming a
  track's parent means emitting a feed entry, so a group appears whether or not the feed was favorited (196 groups
  for 82 favorited feeds), and an entry on the list we don't hold locally is either another app's or one we just
  removed. Four rules answer that, and 2026-08-13 shipped four production bugs by having some but not all of
  them (#210–#214): an **itemless** group is a real favorite and one with items is unknowable; the merge drops
  what we published and no longer hold but carries what we never published; the device-local
  `sk_single_list_published:<pubkey>` record that makes those answerable is written on the digest-**unchanged**
  path too, or it never bootstraps; and the **inbound reconcile applies the same filter**, because it runs
  *before* the push and otherwise re-creates what the publish has not yet removed → `favorites-cross-app`.
- **A song that is suppressed takes its feed with it, when no other song of that feed stays** (`suppressOwnRemovals`,
  2026-12-26). The feed is on `shows` only to place the song, or is unknowable (the legacy form), and
  `/api/favorites/sync-shared` reads a feed with no song under it as an album favorite. A reload between the removal
  of the only song and the push therefore added the album, and the push then published it. A feed that this device
  holds as a favorite keeps its entry. If another app did favorite the album, it arrives after our push. Pins:
  `favorites-single-list.test.ts`, `E2E_ONLY=removed-song`.
- **A page keeps the account it was opened with; the session cookie belongs to the whole browser** (2026-12-26). After a
  sign-in in a second tab the first one got the favorites of the second account, saved its hearts there, and could sign
  them into the list of the first. Every handler under `app/api/favorites/` therefore starts with
  `otherAccountResponse(request)`: 409 when the account that the page names in its header is not the one of the session.
  The header authorizes nothing, it can only refuse. `/api/favorites/sync-items` answers 401 without a session, never an
  empty list: its caller publishes what it gets, so "signed out" read as "no favorites" emptied the list. Pins:
  `lib/auth/favorites-account.test.ts` (it finds every handler by itself), `E2E_ONLY=two-accounts`.
- **A page with nobody signed in sends `x-session-id` and no `x-nostr-user-id`, and `requireUser` then answers `null`**
  (2026-12-31), also when the request carries a session cookie. `logout()` does not wait for its request, and that
  request can fail, so the cookie says nothing about what the page shows. A signed-in page must therefore name its account
  in every favorites request; one that sends both headers is the account's. On `/favorites` the lists belong to
  one owner (`listsOf`): another owner starts with empty lists, and a timer loads for the person of that moment, not of its
  render. Pins: `lib/auth/favorites-account.test.ts`, `npm run e2e:sign-out`.
- **A list is always newer than the one it replaces** (`nextListTime`, 2026-12-19): the clock, or the time of the list
  that was read plus one. Of two replaceable events with one `created_at` a relay keeps the LOWER ID, so the second
  of two taps in one second could be lost, and a list from a device with a fast clock beat every later
  one. The relay answers OK either way. Never put the bare clock in a list, and never a wait in the test: a 1.1 s
  sleep in `e2e:signers` hid this.
- **Favorites bugs are verified against the relay and the database, never the UI.** The heart clearing, the row
  being gone, and the entry leaving the list are three different facts, and on 2026-08-13 they disagreed three
  times in a row — a removed favorite still sitting in Postgres, then one deleted and silently re-created two
  minutes later while the published event never moved. Read the event with
  `npx tsx lib/nostr/favorites.relay-probe.ts` and the rows with `railway run`, and compare `createdAt` before
  believing anything changed → `favorites-cross-app`.
