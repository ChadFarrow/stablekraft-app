# Outbound fetches: the SSRF guard, the host lists, feed URLs and the User-Agent

Read before you edit `lib/url-security.ts` (`isSafePublicUrl`, `isPrivateIp`), `lib/safe-fetch.ts`, `lib/feed-fetch.ts` (`fetchFeed`), `lib/proxy-host-allowlist.ts`, `lib/audio-url-utils.ts`, `lib/cdn-utils.ts`, `images.remotePatterns` in `next.config.js`, `/api/proxy-image`, `/api/proxy-audio`, `lib/user-agent.js` or a playlist file in `data/`, or add a server-side HTTP request.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: The rule that `isSafePublicUrl()` returns `{ ok, ... }` stayed in `CLAUDE.md`.

- **`isSafePublicUrl` answers SSRF, not abuse — and there are THREE external-host lists, not one.**
  It blocks *private* addresses and permits *every public host*, so it never made the media proxies
  anything but an open proxy for the internet; `lib/proxy-host-allowlist.ts` is the separate control that
  binds them to the catalog, and it runs **after**. The lists it must stay in step with are
  `CORS_PROBLEMATIC_DOMAINS` and `DIRECT_FIRST_DOMAINS` (`lib/audio-url-utils.ts`) and
  `ALLOWED_IMAGE_DOMAINS` (`lib/cdn-utils.ts`) — seeding from only the first two left two hosts carrying
  real playlist artwork matching nothing. `next.config.js` `images.remotePatterns` hand-mirrors the third
  and cannot import it (CommonJS, loaded before the app). Matching is **dot-boundary, never `includes`** —
  `includes` accepts `wavlake.com.attacker.net`. And the HGH/ITDV playlists hardcode ~1800 media URLs in
  `data/`, whose source feeds are in `PLAYLIST_SOURCE_FEED_URLS` and therefore *deliberately absent from
  the catalog*, so the catalog binding does not cover them — `PLAYLIST_MEDIA_HOSTS` and a test over those
  data files does. The binding is also only as strong as the catalog's door: `POST /api/feeds` is open on the
  server (the admin gate covers only `PUT`/`PATCH`/`DELETE`; the podping consumer is what limits minting), so
  anyone can add a host to it → `auth-and-security`.
- **`/api/proxy-image` answers every refusal with a 200 PLACEHOLDER, so a cover it refused looks like one that
  loaded.** An empty cover square reads as a feed that did not parse, and Pixel Palace (2026-10-24) was reported
  as exactly that — the feed had parsed completely. The tells are the `X-Image-Placeholder: true` header and a
  `⚠️` warn naming the reason, so ask the proxy before the parser:
  `curl -s -o /dev/null -D - -H 'Sec-Fetch-Dest: image' 'https://stablekraft.app/api/proxy-image?url=<encoded>'`.
  Send that header: without it an oversized image gets the placeholder by design. That cover was 18 MB, over
  `MAX_IMAGE_BYTES` (12 MB, #229), as every larger cover had been since August; over the cap an `<img>` now gets a
  302 to the artist's host (#290). The redirect is gated on `Sec-Fetch-Dest: image` because a host check alone
  would make it an open redirect, for the reason in the bullet above → `auth-and-security`.
- **A feed URL is fetched with `fetchFeed` (`lib/feed-fetch.ts`), never a bare `fetch`.** The URL is not ours:
  `POST /api/feeds`, `refresh-by-url`, `GET /api/music-tracks?feedUrl=` and `GET /api/generate-playlist-rss?feedUrl=`
  are open, and a feed names further URLs (`remoteItem`, `chapters`). `parseRSSFeed` used a bare `fetch` with an
  uncapped `text()` until 2026-11-24. `fetchFeed` is `safeFetch` (next bullet) plus ONE deadline over the lookups,
  the hops and the body (`safeFetch`'s own timer stops at the headers) and a 12 MiB body cap. That deadline is
  a `setTimeout` and ends the body stream itself: until 2026-12-31 it was `AbortSignal.timeout` inside `AbortSignal.any`,
  which keeps its sources weakly, so after a run of the garbage collector a feed that never ended held its read for ever
  (shown in Node alone; in the running server Next kept the signal, by luck). Do not use that pair for a body. On that day every good feed outside Wavlake (975) loaded in under 5 s; the limits are
  10, 15 and 30 s. A refusal throws `FeedFetchError`, as a network failure makes `fetch` throw, so a
  swap is one line. `isSafePublicUrl` and the DNS check share one address list (`isPrivateIp`), which since the same
  day also refuses `[::ffff:7f00:1]`, `[::]`, `0/8`, `100.64/10` and `localhost.` for every route that uses the
  guard. It does not pin the checked address, so DNS rebinding still passes. About 25 older bare feed
  fetches remain, nearly all behind the admin gate — the list is in the PR that added `fetchFeed`. "Nearly all" hid
  four in the music track parser that the open `GET /api/music-tracks` and `GET /api/generate-playlist-rss` reach
  (the three chapters fetches of an item and the podroll feed) and one in `V4VResolver.getFeedXml`, until 2026-12-10: the
  chapters now go through `fetchChaptersJson` (`lib/music-track-parser/chapters-fetch.ts`, 1 MiB, 10 s, the same
  limits as `fetchChapters` in `lib/rss-parser-db.ts`), the rest through `fetchFeed`, and
  `lib/music-track-parser/outbound-fetch.test.ts` fails on a bare `fetch(` in that folder. `next dev` honours
  `FEED_FETCH_ALLOW_LOOPBACK=1` (set by `npm run e2e:block`) for a loopback literal only; production never does →
  `auth-and-security`.
- **An address that comes from a request is fetched with `safeFetch` or `fetchFeed`, never with a bare `fetch`.**
  `safeFetch` checks every redirect hop: the scheme (https only, unless the caller allows http), the host as written
  (`isSafePublicUrl`), and since 2026-12-31 every address that DNS returns for it (`checkResolvedHost`). A public name
  that resolves to a private address (`127.0.0.1.nip.io`) is refused, and so is a name that does not resolve. The
  caller of the route reads the same words for both; `dnsRefusal` is for the log only. `readCappedText` and
  `readCappedArrayBuffer` add the size limit and a time limit for the body (30 s; 120 s for a catalogue GIF cover in
  `/api/gif-placeholder`). http stays allowed for feeds, covers and audio, because real ones still use it.
  A NIP-05 name (`/api/nostr/auth/nip05-login`) is looked up with `fetchFeed`: https only, 1 MiB, 10 s for all of it, and
  10 s for the body with the timer of `readCappedText`, redirects followed as before, and the name gives the host only, no path. `lib/open-route-fetch.test.ts` lists the
  open routes that may call `fetch` itself, with the fixed host of each: a new one fails it. A unit test needs no DNS:
  `scripts/loopback-only.cjs` answers the question of `safeFetch` with a public address and refuses the connection.
- **Every server request to a Wavlake host goes through ONE gate, `lib/wavlake-gate.ts`** (2026-12-17).
  `register()` in `instrumentation.ts` wraps `globalThis.fetch` once at server start, so `fetchFeed`, `safeFetch` and
  every older bare `fetch` pass it, each redirect hop on its own (`wavlake.com/feed/…` 302s to `feeds.wavlake.com`).
  The rules: one request at a time, each start at least 1.5 s (`WAVLAKE_MIN_SPACING_MS`) after the previous start
  (from the start, so a job that already pauses 1.5 s waits no longer); a 429 or 503 starts a cool-off, the longer of
  `Retry-After` and a backoff of 60 s doubling to 15 min; a request that would wait more than 10 s in the queue or
  the cool-off gets a 429 written by the gate itself (`Retry-After`, header `x-stablekraft-wavlake-gate: refused`)
  and nothing is sent. So every caller's existing 429 handling applies, and `recordRefreshFailure` writes nothing for
  a refusal (`docs/catalog-data.md`). Before it, each job had its own pace — the nightly lane 1.5 s, nightly Step 5
  100 ms, a podping refresh none — and nothing stopped two running at once. The state is on `globalThis` and in
  process: correct while Railway runs ONE replica (2026-12-17); a second replica needs the gate in the database.
  Every caller of a Wavlake URL shares the gate, the anonymous routes too (`/api/fetch-rss`, `POST /api/feeds`,
  `refresh-by-url`, and `/api/proxy-image` / `/api/proxy-audio` for a wavlake.com URL: the proxy allowlist has
  wavlake.com). Wavlake media bytes are not on a Wavlake host (audio on CloudFront, art on storage.googleapis.com),
  so playback does not queue. `/api/fetch-rss` sleeps at most 10 s on a 429. Not gated: `scripts/` (their own
  process). A 429 or 503 counts as a refusal only for a Wavlake URL (`isWavlakeRefusalFor`: the text AND the host;
  the remote host writes the status text); from any other host it is a transient error (`docs/catalog-data.md`). `WAVLAKE_GATE_TEST_HOST` (`host:port`) adds a loopback
  stub to the gate outside production only, for the e2e proof. The open feed routes (`refresh-by-url`,
  `POST /api/feeds`) answer a refusal with 429 and `Retry-After` (`lib/feeds/refusal-response.ts`), never 400/500,
  and `POST /api/feeds` makes no `feed-error-*` row for it → `catalog-display`.
- **Every server-side HTTP request sends ONE User-Agent: `USER_AGENT` from `lib/user-agent.js`,
  `StableKraft/<major.minor> (+https://stablekraft.app)`.** No email, no browser imitation, no other app's name.
  (The relay WebSockets that `ws` opens send none; that was not changed.)
  `safeFetch` and `fetchFeed` add it when a caller sets none (a caller's own wins, under any capitalisation —
  two spellings make `fetch` send `a, b`); a bare `fetch` must pass it itself. Until 2026-11-27 there were about
  50 private names, `ITDV-PlaylistMaker/1.0 (+https://example.com)`, other apps' names (DoerfelVerse,
  PodtardsImageProxy, HGH-Resolver) and two browser strings, and most `fetchFeed` callers sent Node's default
  `node` — which `feeds.podcastindex.org` answers with **403** (it serves any named client; so does
  `stats.podcastindex.org`). The Chrome string in `proxy-audio` (2025-11-29, "servers that block obvious
  proxies") helped no host when 81 audio hosts were probed from a home IP address (not Railway), and `thebearsnare.com` drops the connection for
  every `Mozilla/5.0` name. The file is **CommonJS on purpose**: plain `node scripts/*.js`, `tsx` and webpack all
  load it, and a `.ts` cannot be required by plain node. `next.config.js` inlines `NEXT_PUBLIC_APP_VERSION`, so
  webpack drops its `require('../package.json')` — package.json reaches no bundle, not even the browser chunk
  `lnurl.ts` pulls it into; check `.next/static` for `podcast-music-site` after touching it. `user-agent.test.ts`
  fails on any User-Agent written as a string literal in `app/`, `lib/`, `components/`, `contexts/`, `hooks/` or
  `scripts/`. A literal may come back only for a host a probe showed refusing ours, with the host and the date
  beside it and the file in the test's `KEEP` → `auth-and-security`.
- **Podcast Index `podcasts/batch/byguid` answers at most 25 feeds per call** (`PI_BATCH_BYGUID_MAX`,
  `lib/podcast-index-api.ts`). A call with 50, 200 or 1,000 guids answers fast, with 25 feeds and
  `allFound: false`; `max=` changes nothing (measured 2026-12-06). The nightly Wavlake lane sent 1,000 per call
  from 2026-11-01, so ~3,200 Wavlake feeds read as "not in PI" and none was refreshed for five weeks, while the
  Actions log showed a quick, successful lookup. A fast answer from a batch endpoint is not proof that it
  answered everything: compare the count you got with the count you asked for. `getPodcastIndexLastUpdateByGuid`
  logs both (`PI batch/byguid: asked N, found M`) and paces 250 ms per call; the nightly route asks once a night
  (`lib/feeds/pi-lastupdate-cache.ts`). The nightly route runs it BEFORE lane 1 with `deadlineAt` = half its
  budget: no request starts after that, and the lookup throws (`wavlake.piError`, lane 1 still runs). Without it,
  ~134 chunks at up to 30 s each could hold the call past Railway's 300 s cut, and the workflow's 502 ends the
  whole night. Pinned by `lib/podcast-index-batch.test.ts`.
- **`fetchFeed` returns `finalUrl`, the URL the feed was served from after redirects** (the input when none), and
  `parseRSSFeedWithSegments` carries it, with the channel's `<atom:link rel="self">`, as `finalUrl`/`selfUrl`.
  Wavlake's old feed URLs 302 to `feeds.wavlake.com/v1/…` since 2026-12. `reportMovedFeed`
  (`lib/feeds/moved-feed-url.ts`) logs `[feed-moved] would move <id>: <old> -> <new>` when the final URL equals the
  self link, the guid matches and both URLs are on Wavlake; the nightly and admin reparse count it as `wouldMove`.
  It does NOT store the new URL: that waits for Chad, and first needs a check of every exact-`originalUrl` compare
  off the lookup ladder and of the `wavlake.com/feed/artist/…` URLs in `lib/url-utils.ts`.
- **`LNURLService` fetches through `safeFetch` on the server too** (2026-12-09). In the browser its methods call
  the three `/api/lightning/lnurl/*` proxies, which already used `safeFetch`; the server branches of
  `resolveLightningAddress`, `resolveLNURL`, `requestInvoice` and `checkPaymentStatus` used a bare `fetch` on a
  URL that comes from a feed or an LNURL server. They now share `fetchServerJson` (https only, no private host
  name or IP literal, every redirect hop re-checked, body capped at `MAX_JSON_BYTES`), and
  since 2026-12-31 `safeFetch` checks the DNS answer here too. No route uses the class on the server today: the
  unused `POST /api/lightning/boost` was removed (0 requests in Railway's HTTP logs, 2026-11-01 to 2026-12-09), and
  `lnurl-server-fetch.test.ts` fails when an `app/api` route builds invoices or keysend records by itself. Payments
  are made by the client → `auth-and-security`.
- **The LUD-06 description hash of an LNURL-pay invoice is checked, REPORT ONLY** (2026-12-09).
  `lib/lightning/lnurl-description-hash.ts` reads the invoice's `h` tag and compares it with SHA-256 of the
  payRequest `metadata` exactly as the server sent it (plus the payer-data JSON under LUD-18; no caller sends payer
  data today). `payLightningAddress` and `payLNURL` run it after `requestInvoice`; they are its only callers, and a
  test fails on a new one. A mismatch, a missing `h` or a missing `metadata` goes to `monitoring.warn` with the host
  and the reason only, and the invoice is still paid: servers differ in what they hash, and a refusal would stop
  every boost to such a payee. Read the `LNURL invoice description hash does not match the metadata` rows in
  `/admin` diagnostics before `ENFORCE_DESCRIPTION_HASH` goes to true (Chad decides). An `http://` page has no
  `crypto.subtle`, so there the check compares nothing → `lightning-boost`.
