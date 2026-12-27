# Catalog data: one field, many copies

Read before you add or change a field of `Feed` or `Track` or a `prisma.<model>.create` or `upsert`, or edit `lib/catalog/album-shape.ts`, `/api/albums-fast`, `/api/albums/[slug]`, `app/page.tsx` (`API_VERSION`), `app/album/[id]/AlbumDetailClient.tsx`, `lib/feed-lookup.ts` (`findFeedForRemoteItem`), `feeds/[id]/process-remote-items`, `refresh-by-url`, `lib/favorites/resolve-favorite-rows.ts`, `lib/feeds/image-version-url.ts` or `lib/feeds/podcast-block.ts`.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

- **`Feed.image` / `Track.image` may carry OUR version, `?skv=<8 letters>`, which the feed never wrote.** An artist
  can replace a cover at the same URL and podping from anywhere, so the podping refresh asks the image host and puts
  its answer in the URL — the only thing every cache (proxy, `/_next/image`, browsers, offline) keys on. Compare a
  stored image with a feed's only after `stripImageVersion`, and a new path that overwrites an existing image must
  call `preserveImageVersion` or it strips the version every run → `feed-ingestion`.
- **Bump `API_VERSION` in `app/page.tsx`** whenever the `/api/albums-fast` response shape changes, or clients keep
  serving field-missing data out of localStorage indefinitely → `catalog-display`.
- **The same field is often written or read from N places, and fixing one is the standard bug here.**
  `/api/albums-fast` has **two** Track selects; `podcastImages` has
  **three** write paths; the release date has **seven** read paths; `Feed.medium` has **ten** create/upsert paths
  and the first pass at it caught one; `AlbumDetailClient` duplicates props across its mobile and desktop rows.
  Adding or fixing a field means finding all of them → the owning skill. `grep -rn "prisma.<model>.create\|upsert"`
  before believing you have. Watch for **re-key** paths especially — `refresh-by-url` deletes a row and recreates it
  from a field-by-field copy, so a column missing from that list is silently dropped rather than merely unset.
  The favorites id ladders were three such copies and are now **one** — `lib/favorites/resolve-favorite-rows.ts`,
  used by `favorites/albums`, `favorites/tracks` and `favorites/sync-items`. Keep new readers on it: both stored ids
  are polymorphic (`Feed.id` vs `Feed.guid`; `Track.id` vs `Track.guid` vs `audioUrl`), every rung carries real
  rows, and a rung present on one path and not another means a favorite that renders on the page and is missing
  from the published Nostr list → `favorites-cross-app`.
  **There are two album shapes, not one.** `lib/catalog/album-shape.ts` serves `albums-fast` and `feeds/recent`;
  `/api/albums/[slug]` — the album page — builds its own, and `app/page.tsx` then copies the albums-fast album field
  by field. A field added to the shared shape reaches neither. `Feed.persons` was written on every parse (#259, #260)
  and still reached no album-page boost until #261, because both copies dropped it → `catalog-display`.
  **Two loops mint Feed rows from `<podcast:remoteItem>`**, `feeds/[id]/process-remote-items` and the publisher step
  of `refresh-by-url`, and both must ask `findFeedForRemoteItem` (`lib/feed-lookup.ts`): the URL ladder plus the
  remoteItem's `feedGuid`. #251 put the first on the ladder and missed the second, whose exact `originalUrl` compare
  minted an empty copy of every album a publisher feed listed under a new host — again on every podping of that
  publisher (Strange Love, 2026-10-18, #283) → `feed-ingestion`.
  **The URL ladder has a fourth rung, `wavlake-naddr`** (2026-12-06). Wavlake moved its album feeds to
  `feeds.wavlake.com/v1/album/naddr1…`: a NIP-19 address whose identifier is the album UUID of the old
  `wavlake.com/feed/music/<uuid>` URL that rows store. The new URL shows no UUID, so the uuid-in-URL rung misses it,
  and the UUID is not the feed's `podcast:guid`, so `Feed.guid` cannot answer either. `wavlakeNaddrAlbumId`
  (`lib/feeds/wavlake-naddr.ts`) decodes it; the rung matches a Wavlake `originalUrl` that contains it, and
  `isBlacklistedFeedUrl`/`isPlaylistSourceFeedUrl` decode it too, so a blacklisted album stays out under its new
  URL. Pinned by `lib/feeds/wavlake-naddr.test.ts`.
  **`v4vValue` has fourteen write paths, and a fee row is not always a fee on top** (2026-12-07). Four value parsers
  in `rss-parser-db.ts` dropped every `fee="true"` row ("Podcastindex.org fee injection"), and ten Podcast Index
  import copies stored them as they came. Wavlake's naddr feeds put the fee INSIDE the block (artist 90,
  `wavlake@wavlake.com` 10 fee="true", sum 100), so the artist got 100% and Wavlake nothing. Chad's rule: a block
  that adds up to 100 pays its fee row as a normal split; any other fee row stays unpaid. All fourteen paths go
  through `lib/lightning/fee-recipients.ts` (`payableRecipients` where fee rows were dropped, `applyFeeRule` where
  they were stored), and `fee-recipients.test.ts` fails on a path that does its own fee filter. Podcast Index's API
  adds its own 1% row (`podcastindex@getalby.com`, fee="true") to every block it serves, so Wavlake's 90 + 10 comes
  back as 101. Chad, 2026-12-07 and 2026-12-08: pay what the feed's block says, as always, and not the Podcast Index
  1%. So the rule sets that row aside when the block with it does not add up to 100 ("99 + Podcast Index 1" adds up
  to 100, so the feed put it there, and it is paid). The 194 stored tracks with "100 + Podcast Index 1" came in
  through the API: their feeds have no such row (three checked on 2026-12-08). A block of fee rows only pays its
  rows. The live Podcast Index lookup in `/api/lightning/value-splits` is the one place the API's 1% is paid
  (`podcastIndexFee: true`): "only if we're actually using the API in real time". Chad, 2026-12-09 (Telegram 597):
  every other fee row is a split too, on top of 100 as well ("if it's a split in the value block, it doesn't matter
  what it's called"), paid as its share of the block's total (blubrry 3 of 103). A block with a missing, zero or
  unreadable split keeps its fee rows unpaid, because a reader counts that split as 100. Podcast Index's 1% has two
  forms: `podcastindex@getalby.com` today and its node `03ae9f91…` in older imports. The one stored blubrry track
  holds the node form, so a rule that knew only the address would have paid the API's 1% there.
  **The rule must see the RAW split.** The four value parsers in `rss-parser-db.ts` turned `split="0"`, a missing split
  or `split="0.5"` into 100 (`parseInt(x) || 100`) before the rule ran, so such a fee row on top of 100 looked like a
  valid split of 100 and would have taken half of every boost (review of #339). Parsers pass the attribute as written;
  `paidSplit` / `withPaidSplit` (`fee-recipients.ts`) give the 100 default only AFTER the rule, and keep 0.5 as 0.5.
  `fee-recipients.test.ts` drives all four parsers with those splits.
  **A stored count cannot measure this change:** those parsers dropped an unpaid fee row before they stored the block,
  so only the Podcast Index import paths kept such rows (one track on 2026-12-09). The nightly reparse starts to pay a
  feed's fee row on top of 100 in feeds whose stored blocks never showed it.
  **A stored block keeps the flags of the rule it was written with, so the readers apply the rule at READ time.**
  `lib/v4v-utils.ts` (`getV4VRecipients`, `formatValueSplitsForBoost`, `getPrimaryRecipient*`, `hasV4V`) dropped
  `fee: true` rows itself, so a stored host fee on top of 100 stayed unpaid on album and track boosts after the rule
  changed, until the track was reparsed. They now call `payableRecipients`; `lib/v4v-utils.test.ts` fails on a reader
  there that filters fee rows itself. Five UI readers still do (`BoostButton`'s own track fetch, `PlaylistAlbum`,
  `PlaylistTemplate`, `PlaylistTemplateCompact`, `app/favorites/page.tsx`): their fix goes through ui-batch.
  **A reader can undo the rule:** `/api/lightning/value-splits` (VTS segments, remote items) set `fee: false` on every
  row it read, so a VTS boost paid the 1% that 194 stored tracks carry on top of 100 while album and track boosts
  dropped it. It now answers `valueSplitRecipients` (`lib/lightning/value-split-recipients.ts`), the rows of the rule;
  `value-split-recipients.test.ts` fails on a route that maps rows itself. The 2-sat StableKraft fee is a separate
  payment from `BoostButton` and is not a row of any block. Known gap: the
  manual `scripts/` (`backfill-v4v-data.ts`, `refresh-all-feed-v4v.ts`, `reimport-stay-awhile.ts` copy
  `fee: r.fee || false`; `refresh-all-feed-v4v-podcastindex.ts` filters fee rows itself) do not use the rule, and
  `tsconfig.json` leaves `scripts/` out of the typecheck → `lightning-boost`.
- **`refresh-by-url` reads the row's stored URL; the caller's URL only finds the row** (2026-12-06). The lookup
  ladder finds the row (exact, loose or uuid-in-URL), then `refreshFetchUrl` (`lib/feeds/refresh-target.ts`) fetches
  `Feed.originalUrl`, as the nightly reparse does. A feed that moved is moved by the dead-feed sweep, with proof; the
  route warns `[refresh-by-url] <id>: named by <host>, reading its stored <host>` when the two hosts differ. `feedId`
  (mint or re-key a row) and `type` are admin options: without an admin session (`isAuthenticatedAdmin`, never
  `checkAdminAuth` alone, which fails open) either one answers 401, so `adminFetch` signs in again (`sendsAdminOnlyOptions`). Before the change, 32
  visible rows had a stored URL that answered 404/410 (25 on Wavlake): the only rows where reading the caller's URL
  could have mattered. Since 2026-12-06 UpBeats and the other Podhome feeds are stored on their `serve.podhome.fm`
  URL, so their podpings match exactly. Pins: `lib/feeds/refresh-target.test.ts` → `feed-ingestion`.
- **A feed's own `<podcast:block>` hides it through `Feed.blocked`, a column of its own — never `markedDead`.**
  `markedDead` is Chad's manual hide; a feed that drops its block must come back without undoing a hide he set
  by hand, and one column cannot remember both. The rule (`isBlockedFor`, `lib/feeds/podcast-block.ts`) is the
  spec's: a `no` naming our slug wins, then a `yes` naming it, then a bare `yes`. Our slug is
  `STABLEKRAFT_SERVICE_SLUG` (`stablekraft`), which is NOT yet in the namespace's `serviceslugs.txt`, so today only
  a bare `yes` reaches us. Every parse writes it — `false` as readily as `true` — through `podcastBlockFields`, and
  `podcast-block.test.ts` fails when a parse-fed feed write omits it, or when a file filters `markedDead: false`
  without `blocked: false` beside it. Beyond that pairing: the album page never resolves a blocked feed (even as its
  only match), `POST /api/feeds` answers 403 and mints nothing, and playlists and track search skip its tracks.
  Paths that create a row from Podcast Index data alone (Step 5b, `import-from-pi`) cannot see the tag; Step 5c's
  reparse hides it minutes later. The column needs migration `20261121000000_add_blocked_to_feed` **before** the
  deploy: Prisma selects every scalar, so the new code against a database without the column 500s every feed
  query → `feed-curation` (for `markedDead`).
- **A hidden feed (`markedDead`) that is gone is not fetched by the nightly reparse, and only the opt-in sweep looks
  at it again** (2026-12-06). `reparseBaseWhere` (`lib/feeds/reparse-plan.ts`) leaves out a hidden row whose
  `lastError` holds `HTTP 404` or `HTTP 410` (`GONE_ERROR_MARKERS`, the same two as `refreshSaysGone`, held together by
  a test): ~190 hidden RSS Blue feeds answered 410 every night. A hidden row that still answers is fetched, because
  the parse is what writes `Feed.blocked`, and a hidden row still shows by album link and in playlists. The filter is
  an OR, never a NOT: SQL's NOT over a NULL `lastError` is NULL and would drop a hidden row that never failed. It does
  NOT leave out `blocked` rows: the parse is what sees a feed drop its block, so `podcast-block.test.ts` lists the
  file under `NOT_DISPLAY_FILTERS` with that reason. The dead-feed sweep pages
  visible rows only, so a feed hidden before the move step existed (#294, 2026-11-01) was never offered its new home:
  56 RSS Blue albums sat hidden while PI listed them on epochradio.com under the same guid. `POST
  /api/admin/check-dead-feeds` with `{ hiddenOnly: true }` pages the hidden rows (`deadFeedSweepWhere`) and may only
  MOVE one (`keepHiddenUnlessMoved`): the same proof as a normal move (own URL 404/410, same channel guid, every
  stored item guid, not blacklisted, no other row), then `markedDead: false`. Any other verdict leaves the row hidden
  and lists it under `stillHidden`, so a hide Chad set by hand is never undone on a guess, and a hidden row is never
  probed for audio. It is not in the weekly workflow or the admin card; run it by hand (`dryRun` first).
- **`Feed.type` is this app's classification; `Feed.medium` is what the feed declared.** They are not
  interchangeable and the difference is load-bearing. `type` defaults to `"album"`, so it always has a value and
  that value is often a guess; `medium` is NULL until a feed actually says, and **nothing may default it**. Only
  `medium` goes on the cross-app favorites list, where a guess is sticky and no other app will correct it. Use
  `type` for local behaviour, `medium` for anything published or shown as fact → `favorites-cross-app`,
  `feed-ingestion`.
- **The weekly dead-feed sweep hides no Wavlake feed until `WAVLAKE_HIDE_HOLD_UNTIL` (2027-03-01)**
  (`applyWavlakeHold`, `lib/feeds/dead-feed-decision.ts`). Chad, 2026-12-06: Wavlake is migrating, so a Wavlake
  feed that is turned off is not taken down right away; it may come back. A hide becomes `needsReview` with the
  reason "Wavlake migration hold until …", before the audio probe, so a held feed costs no probe. Once the nightly
  Wavlake lane runs again (2026-12-06 fix), its 404s reach `lastError`, which is a sweep signal: without the hold,
  those albums would start to go. Chad can move the date → `feed-curation`.
- **Every Wavlake feed is read again once a week, with no Podcast Index check** (2026-12-17,
  `.github/workflows/reread-wavlake-weekly.yml`, Friday 19:37 UTC, `POST /api/admin/reparse-feeds?wavlake=all`). The
  nightly Wavlake lane trusts PI to say which feeds changed, and the podping consumer trusts the host to ping; for
  Wavlake neither holds. A week of the Hive chain (10-17 Dec 2026, 656,523 podping feed URLs) held no Wavlake URL, and
  PI did not see Wavlake's rebuilds: "Ganglio" moved to Lightning address splits (90 artist, 10 `wavlake@wavlake.com`)
  on 2026-12-16 while PI still showed one keysend node and a 2024 `lastUpdate`. So the moved albums kept the old
  keysend split here, on the album and on every track. The belief that the nightly lane keeps Wavlake current was
  wrong in a second way: on 2026-12-17, 2,642 of the ~3,350 Wavlake album rows still had their last attempt from the
  429 burst of 2026-10-30, so their data predated the move. The re-read goes through `reparseSingleFeed`, the same
  parse, `staleValueResetFor` and fee rule as the nightly, so a moved album's track splits are cleared and the album's
  new split applies; no parse code is its own. Its rules (`lib/feeds/reparse-plan.ts`, `lib/feeds/wavlake-reread.ts`):
  the feeds of `reparseBaseWhere('all')` on a wavlake.com host, never-read first then longest unread (`lastFetched`
  is the cursor, so the calls of one run resume, and a cut-short run leaves the oldest for the next); one at a time,
  never under 1.5 s apart; lane 1 skipped. **A 429 or 503 writes nothing on the row** (`keepRowOnRefusal`): a written
  refusal sets `lastFetched` and would skip the feed for a week. The call ends at the refusal, the workflow waits 60 s
  then 180 s, and the third refused call in a row ends the run, recording that one feed so a feed Wavlake always
  refuses cannot block every later week. **No failure in the re-read hides a row**
  (`recordRefreshFailure(…, { keepStatus: true })`): it reads every active Wavlake publisher, and a publisher has no tracks, so the
  plain rule would set it `error` for good. No ETag is stored, so there is no 304: "unchanged" in its log means no
  split changed and no track was added. "Splits changed" compares the rows a block pays (`lib/feeds/value-split-diff.ts`),
  never the JSON: jsonb reorders keys, and older imports hold `customKey` as a number. A moved URL is only logged
  (`wouldMove`); storing it waits for Chad. **Left out on purpose: the 547 Wavlake publisher rows in `status: 'error'`**
  (2026-12-17). A refusal sets `error` on a row with no tracks, and a publisher never has tracks, so one failed fetch hid each
  of them (April to September 2026; most say "Non-whitespace before first tag … Char: T", a 429 body read as XML). A successful reparse writes `status: 'active'`, and Step 5b of the nightly imports
  the albums of every active publisher, so reading them would grow the catalog. Chad chose (2026-12-17) to revive them in batches, after the Wavlake gate below.
- **A Wavlake refusal never writes a row, and a transient error never hides one** (2026-12-17,
  `recordRefreshFailure`, `lib/feeds/refresh-failure.ts`). A 429 or 503 for a Wavlake URL (from Wavlake, or from the
  Wavlake gate in its cool-off, `docs/outbound-fetch.md`; `isWavlakeRefusalFor` checks the text AND the URL, and
  every call passes `url`) returns `'none'`: no `lastError`, no `lastFetched`, no status, so a job that reads the
  oldest first finds the feed first again. `recordRefusal` is the exception: the weekly re-read uses it for the feed
  of its third refused call, and the nightly lane and Step 5 for a refusal of their FIRST read (no cool-off was
  before it, so Wavlake refused that feed), so a feed Wavlake always refuses moves back instead of stopping the job
  at the same row every night. Both skip every request while `wavlakeGateRefusesNow()`. A 429 or 503 from any other
  host is recorded like a timeout and never stops a job: the first review of #365 found that one row on a host
  that always answers 503 (anyone can add one through `POST /api/feeds`) would stop Step 5 there every night. A timeout, a dropped or refused connection or any HTTP 5xx records the
  error and keeps the row visible, with or without tracks; only a real feed failure (404, 410, a bad parse) hides a
  row with no tracks. The 547 hidden publishers went to `error` that way: one 429 body read as XML each, in bursts of
  135, 78 and 42 rows in April 2026. `reparseSingleFeed` returns `refused` on every run now, and the nightly Wavlake
  lane stops at it (`wavlake.stoppedForRefusal`; the Wavlake feeds are left out of `remaining`, so the workflow does
  not call again only to meet the cool-off). **Nightly Step 5** (`parseExistingPublishers`, run in
  `lib/feeds/publisher-parse-run.ts`) reads the active publishers oldest `lastFetched` first, through `fetchFeed`,
  starts none after `BUDGET_SECONDS_DEFAULT`, stops at the first refusal, and records any other failure with
  `keepStatus`. Until then it read every publisher in one request, bare `fetch`, 100 ms apart, with no stop: harmless
  for 12 Wavlake publishers, the 429 burst again for ~560. It shares `lastFetched` with the weekly re-read, so the two
  read the same rows in turn, not twice.
- **"No tracks" is always true for a publisher, so a query for unparsed feeds must leave publishers out**
  (`UNPARSED_FEEDS_WHERE` in `lib/feeds/unparsed-feeds.ts`, for nightly Step 4 and the admin "Parse Missing Tracks").
  Step 4 missed it until 2026-12-19 and read every active publisher 10 times a night. Nobody saw it with 80 of them;
  the revive to 280 pushed a pass past Railway's 300 s, and the cut pass went on in the server beside Step 5 and took
  the Wavlake gate from it. Two lessons: before a job gets more rows, look for every query that selects them, and give
  a nightly call a time budget of its own, because a 502 does not stop the work. Test:
  `lib/feeds/unparsed-feeds.test.ts`, which calls the route.
- **Only a publisher feed is stored as a publisher** (`isPublisherFeedXml` in `lib/publisher-discovery.ts`,
  2026-12-20). For a new album that names no publisher, `lib/feed-discovery.ts` asks Podcast Index by artist name, and
  `findPublisherFeed` keeps only music feeds with more than one episode: it answers with the artist's biggest album, not
  a publisher. `discoverAndStorePublisher` stored that album with `type: 'publisher'`, and the artist's other albums
  then got its id as `publisherId`. Five rows with tracks were made that way between February and April 2026 (Let Em
  Riot's "Graffiti" is one); the check stops new ones and changes no row. To find them: `type = 'publisher'` with
  tracks. Test: `lib/publisher-discovery.test.ts`.
- **An album on Wavlake and on another host is shown once: the copy on the other host** (Chad, 2026-12-21). ONE rule,
  `lib/catalog/self-hosted-first.ts`, answered by `getSupersededCopies()` (`superseded-copies.ts`, cached with the
  catalog) and asked by every list: `albums-fast`, `albums`, `feeds/recent`, `search`, `tracks/search`,
  `fuzzy-search`, `publishers`, `publishers/[id]`, `publishers-by-id`, `parsed-feeds` and the artist page. Until then
  only `albums-fast` had it, and nine of Longy's albums stood twice on the artist page and in search. A new list of
  albums asks it too. The match is the artist and the title (case and outer spaces do not matter); a title that is
  equal only without "(Single)", "EP" and punctuation needs the same number of songs and half of the song titles in
  common, because the single "X" of an album "X" is its own release. The other copy must have songs with audio, a
  value block that can be paid, and not fewer songs; otherwise a **named** Wavlake copy stays the shown one. A block
  that pays only closed nodes (`CLOSED_NODES` in `copy-keys.ts`) cannot be paid: Anxious Observers' own copy paid only
  the old getalby.com node.
  Named means: the album id is in the `wavlake` list of the artist's entry (since 2026-12-22; for a few hours before
  it, #381 compared the age of the two rows instead). Any other Wavlake copy hides nothing, and both are shown. So
  Anxious Observers' "Simpletons and Charlatans" shows Wavlake's copy, a proven feed. Prosperous Soul's "Shadowracer"
  (one song, the Wavlake copy has two) shows both: Wavlake answers 404 for that feed and 403 for its songs, so nobody
  could prove it. An naddr address never counts as named, because it names a key too.
  A refresh by podping (`refresh-by-url`) of a feed of a listed artist asks the rule again at once (`isListedArtist`);
  every other change waits for the 15-minute check of the catalog.
  **Only for a confirmed artist** (`SELF_HOSTED_ARTISTS` in `lib/catalog/self-hosted-artists.ts`: the artist, the
  place of the feeds, and on a shared host such as Fountain every address that is paid; with another address in any
  share, a time split, or half or less for the artist, the copy is not confirmed). A name and a title do not prove who
  published a feed. An unconfirmed copy never takes the place of a Wavlake copy, and the server log names the pair:
  `[superseded-copies] both copies are shown`.
  **To add an artist**, a person fills in one entry of `SELF_HOSTED_ARTISTS`:
  1. `artist`: the name as the feed writes it.
  2. `from`: the start of the address of the artist's own feeds, with the slash at the end: their own host, or their
     own folder. First compare the song lengths and the sound of one song on both hosts.
  3. `pays`, on a shared host such as Fountain: the artist's address first, then each other address that the artist
     pays. Look in the catalog if that address pays this artist only.
  4. `wavlake`: the id of each Wavlake album that is proven to be theirs, with its title as a comment. A feed is proven
     when one of its songs has the same sound as the song on the artist's own copy, or when Wavlake's list of an account
     (`wavlake.com/feed/artist/<id>`) names it and a feed with the same sound. The same title, artist name, song
     length or `publisherId` is no proof: `publisherId` can come from the name. Read Wavlake one request at a time. Leave
     out what you cannot prove: that feed then hides nothing. A new Wavlake album of a listed artist is not named
     until somebody adds it, and that matters only while their own copy of it is not ready.
  The first 13 were checked so on 2026-12-21 (#380). On 2026-12-22, 73 of their 100 Wavlake feeds were proven. The other
  27 are albums that Wavlake no longer lists or serves, one other recording (Rampage Boys' "Burn Through the Sky"), and
  the albums of an account whose list does not name a compared album (Let Em Riot).
  **The grid, for copies on one side** (all on Wavlake, or all elsewhere): `oneTilePerFeed()` in
  `lib/catalog/one-tile-per-feed.ts`. The copy that the rule above chose is the only tile. Else a copy without songs gives
  way to one with songs, two rows of one feed (the same address, or the same Wavlake album id) are one tile, the row
  with more songs, and two feeds that both have songs are two tiles. Until 2026-12-22 the copy with more songs always
  won, and the single "Willow" was missing because an EP "Willow" has three other songs. Of the 20 titles that stood
  twice on one side that day, five got a second tile and 15 stayed as they were; the test has each kind.
  **Hidden means "not in a list".** `/api/albums/[slug]`, favorites, playlists, boosts, the OPML and the admin lists do
  not ask the rule, so a link to the hidden copy opens it and a boost there pays that copy's own splits. A list drops
  the hidden copy only when the shown one is in the same list (`visibleCopies`); a search in SQL excludes by id, so
  its pages keep their size. On 2026-12-21 it covered 62 copies of 12 artists, and no pair was unconfirmed.
  It is no platform filter (`catalog-display`): an album with no second copy always stays. On the artist page the rule
  runs over the official releases and the artist matches together, because the shown copy can be in either list.
  Two lessons from the browser test. A feed that no list shows (blacklisted, a Henrik Flyman mirror) must leave BEFORE
  copies are compared: in `albums-fast` it could win and be dropped afterwards, and then the album was gone. And a list
  of one `Feed.type` misses the copy to show when the two rows have different types: "New" lists `album` rows, and
  the new copy of "Live at the 606 club" is `music`. Tests: `self-hosted-first.test.ts`, `one-tile-per-feed.test.ts`,
  `npm run e2e:two-copies`.
- **A list of songs leaves out the albums that every list leaves out** (`listedSongWhere` in
  `lib/catalog/listed-songs.ts`, 2026-12-27): an active feed, not `markedDead`, not `blocked`, not on the blacklist, not
  the hidden copy of a pair, and a song that plays. `GET /api/tracks` (`/library`: its rows, search and page count) had
  no such condition and `/api/tracks/search` (the artists and albums that `/library` can filter by) had two of them, so
  the page listed feeds that Chad hid and songs of our own test feed. **`?feedId=` does not ask it:** the heart page and a
  download ask for one album, and an album that is in no list still opens, plays and pays (but a blocked one, whose page
  refuses it). `limit` is 500 at most, which is what those two ask for. Not in the condition: the rules that some lists of
  albums have by name (`isHenrikFlymanWavlakeMirror`, `isBowlAfterBowlPodcastEntry`, `musicShowOnly`). `/api/search`
  still finds songs of a `markedDead` feed. Tests: `listed-songs.test.ts`, part 5 of `npm run e2e:two-copies`.
- **Two publisher feeds with one GUID: the row with the GUID follows the new host only by a hand-kept list**
  (`PUBLISHER_HANDOVERS` in `lib/feeds/publisher-handover.ts`, 2026-12-21). `Feed.guid` is unique, so the second row's
  whole nightly update failed ("Unique constraint failed on the fields: (`guid`)") and it stayed in error for eight
  months. A reparse now keeps a publisher row's own GUID when another row holds the declared one (`declaredGuidFields`
  in `lib/feeds/declared-guid.ts`). No automatic takeover: any feed can declare any GUID, and Podcast Index takes a
  new URL for one from anyone. Nightly Step 5 applies the list first: the two rows change URLs, so ids, GUIDs,
  favorites and Nostr references stay, and the second row keeps reading the Wavlake list. New Wavlake albums also come
  in through Step 5b, which searches by artist name. For the artist card, a row that follows a handover goes before the
  others, and then the oldest row (`byHandoverThenAge`); the host alone decides nothing. The artist
  page's heading is the row's `artist`, as on the artist card, and only then the feed's title: Longy's row is titled
  "Longy - Everything" after its first reparse.
