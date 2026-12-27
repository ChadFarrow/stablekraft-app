# Data Saver, Cache Storage, the service worker and `/_next/image`

Read before you edit `lib/data-saver.ts` (`artworkPlan()`, `isNextOptimizable()`), `AlbumCard`, `CDNImage`, `ArtworkImage`, `lib/audio-blob-prefetch.ts`, `lib/legacy-audio-cache.ts`, `components/ServiceWorkerRegistration.tsx`, the next-pwa options or `images.remotePatterns` in `next.config.js`, or `ALLOWED_IMAGE_DOMAINS` in `lib/cdn-utils.ts`, open a Cache Storage bucket, or set `unoptimized` on an image.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "The N-places bug this file keeps describing" names `docs/catalog-data.md`. "The three external-host lists above" names `docs/outbound-fetch.md`.

- **There is a Data Saver mode, and OFF must stay byte-for-byte what it is today.** A manual switch
  (`sk_data_saver`, Settings → Data & Offline), never auto-enabled — `navigator.connection.saveData` is
  deliberately not consulted, for the reason Offline mode ignores `navigator.onLine`. It spans artwork, audio
  prefetch and the wallet chunk (it also gated the catalog fetch, which is on demand for everyone since
  2026-11-01), so the decision lives in **one** pure function,
  `artworkPlan()` in `lib/data-saver.ts` — a branch per component is the N-places bug this file keeps
  describing. **Three** of the four artwork paths ask it today (`AlbumCard`, `CDNImage`, `ArtworkImage`); the
  33 raw `<img>` tags do not, and simply save nothing. Wire a new one by calling `artworkPlan`, never by
  reading the flag directly. With the flag off that function returns each caller's own baseline
  field for field, and `lib/data-saver.test.ts` pins that for every surface: it is the contract, so it is the
  test. Audio is **prefetch only** — the `preload` attribute, the ping-pong elements and every playback URL are
  untouched, and the Android blob prefetch is *delayed* to the 15s mark rather than dropped, because it is what
  keeps a locked-screen handoff gapless → `catalog-display`, `downloads`.
- **Cache Storage holds only the user's downloads. An automatic audio cache filled 4.52 GB in one profile, and
  nothing ever read it.** `lib/audio-prefetch.ts` stored every warmed-up track — the next one at the 15s mark, the
  next three on every shuffle start — in `stablekraft-audio-cache-v1`, and nothing removed an entry
  (`MAX_CACHED_TRACKS` capped the look-ahead, not the cache): 606 entries in one Firefox profile on 2026-11-17. No
  service-worker route served it and playback never asked it for a blob, and the `fetch()` did not warm the media
  element either (Chrome took 0 of 273 media requests from disk), so every prefetched song was downloaded twice —
  through `/api/proxy-audio`, billed egress, for proxied hosts. Removed 2026-11-17. `purgeLegacyAudioCache()`
  (`lib/legacy-audio-cache.ts`) deletes the bucket on every load by its EXACT name — a `stablekraft-` prefix match
  would take `stablekraft-downloads-v1` with it — and `legacy-audio-cache.test.ts` fails if anything but the
  downloads layer opens a bucket. A new automatic cache needs a reader, a byte limit and eviction, or it is this
  bug again → `downloads`, `audio-playback`.
- **The service worker installs only since 2026-11-17, so everything it does is new in production.** Every install
  before then failed: `next.config.js` passed next-pwa an `exclude`, and next-pwa spreads options it does not know
  OVER its own config, so that list replaced the default that drops `server/*` and `build-manifest.json` — nine
  manifests went into the precache and 404'd, and one 404 throws the worker away. No offline start page, no offline
  `/downloads`, and a failed install attempt on every page load (the registration added `?v=${Date.now()}`, a new
  worker per visit). It is `buildExcludes` now, with a REGEX for "only `static/`" — Workbox 6.6 returns the result
  of the FIRST function in that list and checks nothing after it. Every runtime rule matches only same-origin
  requests, and the page rule only navigations: the old page regex matched every host, so a direct-played song or an
  HLS segment would have gone through a NetworkFirst cache. **Audio is matched by no rule**, so the worker never
  answers for it. Check a change here on a production build (`.next/standalone`, port 3009): `public/sw.js`'s
  precache list must be all-200, and `navigator.serviceWorker.controller` set. **next-pwa only builds the worker
  here; it does not run in the page.** Its client script `register.js` goes into the Pages Router entry, which no
  page loads, so `components/ServiceWorkerRegistration.tsx` registers the worker and next-pwa's client options
  (`reloadOnOnline`, `cacheOnFrontEndNav`) do nothing — both are set to `false` anyway → `downloads`,
  `catalog-display`.
- **`/_next/image` answers HTTP 400 for a host not in `remotePatterns` — it does not return a bigger image, it
  returns none.** So lifting `unoptimized` on an unlisted host *deletes* the artwork rather than merely leaving
  it large, and the 30-byte JSON error body is easy to mistake for a very small image. Measured 2026-09-20 against
  `hogstory.net`, `music.jimmyv4v.com` and `justcast.sfo2.digitaloceanspaces.com`, all of which carry real
  catalog covers. `ALLOWED_IMAGE_DOMAINS` (`lib/cdn-utils.ts`) is the in-app mirror of that list and is what
  `isNextOptimizable()` consults — the two are **hand-mirrored**, because `next.config.js` is CommonJS and loads
  before the app, so a host added to one alone is a missing cover on whichever feed uses it.
  `lib/data-saver.test.ts` compares them and fails on a seeded drift. This is the same hand-mirroring hazard as
  the three external-host lists above → `catalog-display`, `auth-and-security`.
- **An `onError` on a next/image must keep one identity between renders, and it must remove the `srcset`.** next/image
  puts `onError` in the dependencies of its ref callback, and that callback runs `img.src = img.src`. An inline
  handler is new at each render, so each render sets every image again, and Safari can request it again: on 2026-12-18
  one iPhone asked for one 1,397-byte thumbnail 752 times in 5 minutes, on an album page with a song playing. That page
  called `useAudioTime()` and used nothing from it, so it rendered about 4 times a second (119 renders in 38 s; now 0). And
  the handler set only `src`, which loses to the `srcset`: a track image that really failed loaded again without end.
  The cover had a loop of its own: the placeholder's `onLoad` cleared the error flag, which put the dead cover back.
  Use `onError={showPlaceholder.medium}`, or `showNextImage` in a module-level function or a `useCallback`
  (`lib/image-fallback.ts`). The player bar and Now Playing read the clock too, but with a plain `<img>`.
- **A cover that fails is asked for once, in every place, and then the placeholder stands there.** That repair was on
  the album page only until 2026-12-26: on the live home page the card of one feed asked for its dead cover 115 times
  in 15 s, and the same handler stood in the list views, the search, the publisher page and `/favorites`. The featured
  playlist did it to the feed's own host, with its cover as the fallback of itself. A plain `<img>` with no `onError`
  shows a broken picture: Now Playing, `/library`, `/radio` and `/downloads` had none. A new place that shows a cover
  gets a lane in `npm run e2e:covers`, which counts the requests; `lib/image-fallback.test.ts` reads every file.
  A person's picture is `components/PersonAvatar.tsx`: a dead one gives way to the outline of a person.
