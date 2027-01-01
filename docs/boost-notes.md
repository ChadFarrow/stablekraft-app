# Boost notes: whom a boost names, and which feed

Read before you edit `lib/nostr/boost-note.ts` (`boostNotifiedPubkeys`), `components/Lightning/BoostButton.tsx` or one of its call sites, `NowPlayingScreen`, `lib/playlist/db-track.ts`, `/api/music-tracks/[id]`, `/api/feeds/[id]`, the AutoBoost recipients in `contexts/AudioContext.tsx`, `lib/lightning/vts-splits.ts` or any code that sends the 2 sat fee.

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
  NAME, so two different wallets with one name became one payment. **Every split entry is its own payment, never
  combined** (Chad, 2026-12-09, Telegram 617: "that's how the features are built"): not by name, and not by the same
  address and routing key either, because a show whose host plays their own music lists that person in the song block
  and the show block. A first fix merged by address plus key; Chad's rule removed it. The manual VTS boost in
  `NowPlayingScreen` merges by name and gets the same helper in its own (UI) change. Pinned by
  `lib/lightning/vts-splits.test.ts`: one row out for every row in, and a fail on a row built in
  `triggerChapterAutoBoost` without the key or on any combine step there.
- **The 2 sat StableKraft fee goes only with a boost a person sends from a Boost button** (Chad, 2026-12-09, Telegram
  619 and 621: "anything it's automated in the background doesn't get it"; the fee is how he tracks the messages
  people send). No AutoBoost sends it, chapter or track-end, and no other automatic payment. `BoostButton`'s
  `sendPlatformFeeMetaboost` runs once, from `sendBoost`, which only the modal's Send click starts. Telegram 599 had
  added the fee to chapter AutoBoost for a few hours; 619 took it back. Pinned by
  `lib/lightning/boost-fee-scope.test.ts`, which also fails when any file but `BoostButton.tsx` reads the fee address.
- **A keysend is sent once, and a row whose result is unknown is never paid again** (Chad, 2026-12-09: "Keysend
  should just send once"). A keysend has no invoice, so every call is a new payment. `sendKeysend` makes one wallet
  call and no retry. An error that does not prove that nothing was sent (a timeout, a generic "payment failed")
  comes back as `outcome: 'unknown'` with `PAYMENT_OUTCOME_UNKNOWN_ERROR`, and value-splits then skips the LNURL
  fallback for that row; a row the wallet does not answer in 15 s (30 s on Coinos) is reported the same way.
  When that row timer fires, the wallet call keeps running, so value-splits sets `rowTimedOut`: after it
  value-splits starts no new wallet call for that row — no LNURL fallback after a late definite error, and no
  invoice handed to `sendPayment` after a slow LNURL server (`sendPaymentForRow`). The person was already told to
  check the wallet before sending again. A wallet call that started before the timer can still be waiting in
  `BitcoinConnectProvider`: for `connect()` or `enable()` (a wallet unlock), or for the 1 s pause before
  `sendPayment` retries the same invoice (up to 2 times on "no route", once on a timeout). So the timer also aborts
  the row's `rowStop` signal, which value-splits hands to every wallet call of the row (`WalletCallOptions`,
  `lib/lightning/wallet-call.ts`, 2026-12-10). The provider checks it with `walletCallStopped` right before
  `keysend()` and `sendPayment()`, with no `await` between the check and the call, and before each retry; a stopped
  call answers `WALLET_CALL_STOPPED_ERROR` and nothing is sent. A payment the wallet already holds cannot be taken
  back (WebLN has no cancel), so the row keeps "may have been paid". A caller that wraps `sendKeysend` or
  `sendPayment` must pass the last argument through, or its calls cannot be stopped.
  `keysendFailureKind` (`lib/lightning/keysend-outcome.ts`) holds the short list of errors that prove nothing was
  sent: add a wallet error there only with that proof. The boost dialog and the AutoBoost toast say "may have been
  paid", and the report has the category `outcome-unknown`. `sendPayment` still retries a timeout with the SAME
  invoice, which can pay only once. Pinned by `lib/lightning/keysend-once.test.ts`, and the row timer by
  `npm run e2e:autoboost` cases E and F (a manual boost in the browser), and G to I2 (a wallet that unlocks after
  the timer, a retry after the timer, and their controls).
- **A wallet offers keysend when its `getInfo()` lists `payKeysend` or `keysend`** (2026-12-31). A wallet over Nostr
  Wallet Connect lists `pay_keysend`, and the wallet library renames every NIP-47 method before the app sees it. The
  app looked for the NIP-47 names, so a generic wallet with keysend was refused for every node payee; only the types
  that `BitcoinConnectProvider` trusts by name (Alby, Alby Hub, Coinos, an extension) could pay one.
  `advertisesKeysend` (`lib/lightning/keysend-support.ts`) is the one place that reads the names. `multiKeysend` does
  not count: `keysend()` sends `pay_keysend`, which a wallet with only `multi_pay_keysend` refuses. A Lightning Address
  that also publishes a node stays on its invoice for a plain link (`walletProviderType === 'nwc'` in `BoostButton`): a
  boost by hand tries the node first only with the trusted types, because an unclear keysend error ends the row as "may
  have been paid", with no invoice after it. Pinned by `lib/lightning/keysend-support.test.ts`, which runs the library's
  own code against a stand-in wallet, and by the lanes `nwc`, `address` and `refused` of `npm run e2e:library-boost`.
- **Nothing that follows a paid boost may hold up its result** (2026-12-18). A real 50 sat boost stayed on
  "Sending..." for minutes with every payment made. The fee was the first suspect, and it was wrong: the production HTTP
  log shows `POST /api/lightning/log-boost` 1.3 s after the fee invoice, then no `/api/feeds` and no `/api/nostr/boost`.
  The page waited in `ensureSignerAvailable()`, which had no limit. ("Boost logged" is a `console.log`, so production
  never prints it: its absence says nothing. Read the HTTP log.) `sendBoost` now ends "Sending..." when the wallet's
  part is over, and the log, the fee and the note run beside each other, each with its own time limit. Do not `await` one
  before another. The fee is paid as one split row (`lib/lightning/platform-fee.ts`): one invoice, one payment, and
  `unknown` at the limit, which reads "probably paid", never "failed". Its state goes to `log-boost` in a second request
  with `feeReportFor`, which adds to the boost's entry and is no second boost. A row that the wallet does not answer is
  checked once at the payee's LUD-21 `verify` URL: "settled" with the preimage of that invoice (`isPreimageOf`)
  makes it paid, anything else stays unknown. A wallet
  timeout on an invoice is unknown too. When no row is confirmed the sheet offers Done and no Send. A sheet closed on a
  running payment shows that payment when it opens again. That state is in `runningBoosts`, outside the component:
  Now Playing and the album card unmount the button when its sheet closes, so a ref in it was lost, and the next tap
  offered a fresh Send beside the running payment (the review gate found it; the first test used the album page only,
  where the button stays mounted). Pinned by `lib/lightning/platform-fee.test.ts` and
  `npm run e2e:autoboost` cases K to Q.
- **Under a paid boost, nothing may read as "send it again"** (2026-12-31). The note can fail after the payment, and the
  reason comes from a signer, a relay or the server: some said "try again", and our own message said "try the boost
  again". `PAID_NOTE_PROBLEM` (`lib/nostr/note-failure.ts`) stands before every reason, in the sheet and in the message of
  a closed sheet. `noteFailureText` prepares every reason there and after a "Reconnect" that failed, and drops a sentence that starts with "(Please) try":
  the first version cleaned the texts one by one at their source and missed some (the review gate found them). A signer
  error must not end a sentence in "... and try again", and the unit test reads the files for that. Lane `note` of
  `npm run e2e:sign-out` has a signer that refuses and one that sleeps.
- **A routing record from a feed is checked before it goes into a keysend** (2026-12-09). `buildKeysendCustomRecords`
  (`lib/lightning/routing-record.ts`) is the one place that writes keysend TLV records. A routing record needs a
  numeric key from 65536 to 2^64 - 1 that is not a record the wallet or the app writes itself (5482373484, 34349334,
  7629169), and a non-empty value of at most 1024 characters with no control characters. `payKeysend` checks the
  same before the call. A refused record fails that row only (`ROUTING_RECORD_REFUSED_ERROR`, category
  `feed-routing-record`): never send the row without its record, which would credit the shared node's owner. Pinned
  by `lib/lightning/routing-record.test.ts`.
- **A track-end AutoBoost that leaves a row unpaid says so** (2026-12-09). `sendMultiRecipientPayment` calls a boost a
  success when ONE row is paid, and `isPartialSuccess` is false below 50% paid, so a real AutoBoost that paid 2 of 5
  rows reported `succeeded` with no `failedRecipients` and toasted the full amount: the unpaid rows reached neither the
  Railway log nor `BoostFailure`. `triggerAutoBoost` now takes the unpaid rows and the toast from
  `lib/lightning/autoboost-outcome.ts`, which decides from `failedPayments`, never from the rate. Pinned by
  `lib/lightning/autoboost-outcome.test.ts` and `npm run e2e:autoboost`. The chapter path already sent its unpaid rows;
  its toast still says the full amount. A row with `outcome: 'unknown'` may have been paid, so the toast never counts
  it as "could not be paid": with such a row it says "N of M sats confirmed … could not be confirmed. Check your
  wallet." (2026-12-10).
- **A page that builds its own album for the player must carry the track id, the value block and the feed**
  (2026-12-11). Now Playing reads the Boost sheet's artist, splits, feed URL, feed guid and people from
  `currentTrack` and `currentPlayingAlbum` only; with no track id `BoostButton` cannot look anything up either. The
  Downloads page built its album from the download records alone, so a listener's sheet said "Boosting O Come, O
  Come by Unknown Artist" and "No V4V payment info" for a song with a 6-row block on the channel and on the item, and
  the track-end AutoBoost skipped every downloaded song in silence. It now takes each record's row from
  `/api/music-tracks/[id]` (`lib/downloads/download-group-album.ts`), and puts a feed on the album only when every
  row names that one feed: "Individual tracks" mixes feeds, and an album-wide feed there would name the wrong feed on
  the other songs' boosts (#259 to #264). `download-group-album.test.ts` asserts that the props Now Playing hands
  `BoostButton` from `/downloads` equal the album page's; `npm run e2e:downloads-boost` drives it in a browser.
- **A song from /library pays as it does from its album page; one from /music-tracks pays nobody** (2026-12-27,
  `lib/player/one-song-album.ts`). Both pages gave the player only the address of the file (`playTrack(url)`, gone
  since), so the bar, Now Playing, the lock screen and the Boost sheet said "Track" by "Unknown Artist", the sheet said
  that a song with a split had none, and AutoBoost skipped it in silence. `/library` hands over `payableSongAlbum`: the
  song's own split on the track, the split of its feed on the album, and what a boost names. `/music-tracks` hands over
  `oneSongAlbum`: names only. Three rules for `payableSongAlbum`:
  - **`album.id` is the id of the song, never of the feed.** The player tells one song from the next by the album's id
    and the index (`trackKey` in `AudioContext`, `albumSessionKey`), and here the index is always 0. With the feed's id,
    a listener who went from one episode to another paid the song of the part that they left.
  - **The feed's split goes along also when the song has its own.** The show's share of a time split comes from the
    album (`triggerChapterAutoBoost`, Now Playing); without it that share is not paid.
  - **The first song's split never stands in for the album's.** `/api/albums/[slug]` does that (`Track[0]`), so from its
    album page a song with no split, in a feed with no split, pays the first song's payees; from /library it pays nobody.
  - **Next out of an episode pays nothing** (`listenCount` in `AudioContext`). An album of one song has no next song, so
    Next, a repeat and Play on the same row all put the clock of the same song back to 0. The time-split effect saw a
    change of the part, and paid the part that the listener left, or the talk around it. `listenCount` is in its
    `trackKey` and goes up in `playAlbum`, `playShuffledTrack` and the rewind when no real end caused them. It is state, set beside `setCurrentTime`:
    a ref would reach the effect of an older render, with the old clock. A real end leaves it alone, because that same
    jump to 0 is what pays the last part (when a part starts at 0). Two more jumps paid a part, on every page: one on
    the lock screen, which wrote the element's clock and not `seek()`, and Next in an episode that was saved for offline
    while it played: `cueTrackPaused` waits for the saved file, and the last `timeupdate` of `pause()` brought the old
    clock back. So it empties the element first. A new way to move the clock goes through `seek()`.
  - **A jump of the clock is no listening** (2026-12-27, `jumpInSegments` in `AudioContext`). After every jump the
    time-split tracking starts anew at the new place: the part that was left is not paid, then or later. Until then a
    jump back into talk kept the part that was left, and paid its artist when the next part began; the talk's end pays
    the show, as after a jump forward. One exception: a jump from a part back into the talk right before it pays nothing
    when that same part begins again (`left` in `inVtsGapRef`), because as a rule that talk was heard on the way there.
    The effect knows a jump by a flag, and it may run late: an effect of the draw before the jump holds the old clock,
    used up the flag, and the jump then paid as listening. `noteJump` raises `jumpCount` in the same step as the clock,
    and the effect of an older draw returns at once. A slow computer showed it (2026-12-27); a phone is slow too.
  - **Behind a lock screen the page can be drawn as late as the return, so a jump may not wait for the effect.** The
    check for missed parts runs before the effect then, and it paid each part that a jump went over. So `seek()` moves the
    tracking itself (`markJump`), and in this order: first pay the parts that were heard to their end since the page was
    last drawn (`payHeardSegments`, the same as on the return; up to the element's own clock, because
    `listenerPlace()` still names the old place right after a jump to 0:00), then start anew. Without the first step a rewind on the
    lock screen took the boost of every song that was heard with the phone locked. Next needs none of this: it
    draws the page at once, with the new song (seen in Chrome with the other draws held back).
  `npm run e2e:library-boost` compares the payee, the amount and the records with the album page's, by hand and at the
  end; `one-song-album.test.ts` pins the shape and what `GET /api/tracks` must return for it.
- **The Boost sheet has three parts, and only the middle one scrolls** (Chad, 2026-12-24, iPhone 11: "The boost
  button for this is off the bottom of the screen"). The title, the messages (`data-boost-status`: the error, the
  result, the fee note, the Nostr status, the keysend warning) and the buttons (`data-boost-actions`) are siblings of
  `data-boost-scroll`. A new thing that a person must see when they pay goes in `data-boost-status`, else it hides in
  the scroll; a new field goes in `data-boost-scroll`. Do not make the buttons sticky inside the scrolling part: a
  field then ends up under them. `lib/boost-modal-layout.browser-probe.mjs` measures it at five screen sizes.
