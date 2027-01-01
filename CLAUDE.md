# Stablekraft App

Next.js 15 music app for Podcasting 2.0 — RSS feeds, V4V/Lightning payments, Nostr, musicL playlists.

**Most of what was in this file now lives in project skills** (`.claude/skills/*/SKILL.md`), loaded on demand
rather than on every turn. See *Where things are documented* below. The detail is unchanged — it moved, verbatim.

**The cross-cutting invariants live in area docs under `docs/`** since 2026-12-05: *Read before you edit* names the doc for each file.

## Reporting Language

Write every reply to the user in ASD-STE100 Simplified Technical English.

- Use only approved STE words, and use one meaning for each word.
- Write short sentences: 20 words maximum for an instruction, 25 for a
  description.
- Give one instruction in each sentence.
- Use the active voice and simple verb tenses.
- Do not use a noun cluster of more than three words.
- Keep the articles. Do not use slang, idioms, or jargon.

This rule applies to chat replies only. Code, code comments, commit messages,
pull request text, file contents, and quoted material keep their normal style —
do not rewrite existing prose into STE.

## Commands
```
npm run dev          # Start dev server ON THE LOCAL COPY of the database and the local relay (see "The real database" below)
npm run db:copy      # make or refresh that copy (22 s; -- reset | status). npm run db:on-copy -- <command> runs a program on it
npm run start:local  # a production build on the copy: -- -p 3030; NEXT_DIST_DIR names another build folder
npm run build        # Build for production
npm run db:studio    # Open Prisma Studio
npm run deploy       # Build deployment package (local)
git push origin main # Deploy to production (Railway auto-deploys from git)

npm run typecheck    # tsc --noEmit
npm run test:all     # everything
bash checks.sh       # what CI and the review gate run: deps, prisma validate, typecheck, test:all,
                     # test:blob-cache, lint (--max-warnings 38), offline — see *Review gate*

# Tests — there is NO jest/vitest. The pattern is node:test + tsx.
# `lib/*.test.ts` does NOT recurse — it misses lib/nostr, lib/caches and lib/downloads.
npm run test:one -- lib/nostr/nwc-backup.test.ts    # some files. Use this and test:all, NOT a bare `npx tsx --test`: they
                                 # load scripts/loopback-only.cjs. On 2026-12-19 a new unit test went past its stub and opened
                                 # sockets to the public relays

# Testing a WRITE. There is no preview environment, so a local relay is the only
# place a publish can be exercised without writing the real event under the real key.
npm run relay                    # ws://127.0.0.1:7777, in-memory, replaceable-event semantics
npm run seed:relay -- <npub>     # copies the real kind:10333 in — read-only against production
npm run dev:isolated -- -p 3001  # dev on the local copy, publishing ONLY to the local relay
npm run e2e:favorites            # the whole loop on a throwaway key, with real NIP-44
npm run e2e:signers              # the same loop in a real browser through REAL signers (nos2x, nak bunker),
                                 # public and private, on a LOCAL database — starts and stops everything itself
                                 # E2E_ONLY=nip07|nip46|item-first|old-copy|removed-song|two-accounts|pairing|large runs one part. A worktree has no .env:
                                 # pass E2E_DATABASE_URL=postgresql://<you>@localhost:5432/postgres
                                 # E2E_ONLY=item-first: an item-first tag (PC20-Nostr #59) is read by the pair and carried
                                 # byte for byte, no feed-first twin; then a relay that is behind, or on a tie, gets the
                                 # newest event back unchanged (vector 35), no signer call
                                 # E2E_ONLY=old-copy: when that older copy can be the last good list, it stays: a wipe, half
                                 # of the list gone, a silent relay, an encrypted half that is not open, another account
                                 # E2E_ONLY=removed-song: a reload right after a song is removed does not add its album
                                 # E2E_ONLY=two-accounts: a tab whose account is no longer the browser's reads, changes and publishes nothing
                                 # E2E_ONLY=large: a stand-in Amber paired over nostrconnect://, a 464-entry list
                                 # whose signing request one of the two relays refuses for size
                                 # E2E_ONLY=pairing: who counts as the signer, a reload, the wallet backup, the end of an old sign-in,
                                 # and a page load in a second tab during a pairing.
                                 # Browser and server reach loopback only (scripts/loopback-only.cjs): a test posts
                                 # NOTHING to a public relay, BoostBox, podping or a webhook (Chad, 2026-12-19)
npm run e2e:block                # <podcast:block> in a real browser: refuse, hide on refresh, manual hide survives
                                 # an unblock — LOCAL database and feed server, starts and stops everything itself
npm run e2e:autoboost            # track-end AutoBoost with a stub wallet: 2 of 5 rows paid reports the 3 unpaid rows
                                 # and warns; all paid and none paid unchanged; an unconfirmed row says "could not be
                                 # confirmed"; a manual boost whose keysend answers after the 15 s row timer starts no
                                 # LNURL fallback; a wallet that unlocks after that timer gets no keysend and no
                                 # invoice, and no retry starts after it; a paid manual boost leaves the sheet open
                                 # on its result (Done, no Send); a payee with no commentAllowed gets no
                                 # comment and is paid; a wallet that never answers the 2 sat fee, or a signer that
                                 # never answers, holds up neither Done nor the boost log — LOCAL database, Lightning
                                 # requests answered in the browser, no payment leaves. About 80 s: the cases run in
                                 # lanes side by side (E2E_LANES=silent,signer runs only those)
npm run e2e:wavlake-gate         # the one Wavlake gate in a running server: nightly Step 5 reads oldest first, 1.5 s
                                 # apart, stops at a stub's 429 and writes nothing on that row; another host's 503
                                 # is recorded and does not stop it; a second run in the cool-off sends nothing; refresh-by-url and POST /api/feeds answer 429 + Retry-After
                                 # and make no row — LOCAL database and stub, ONE real Wavlake read
npm run e2e:downloads-boost      # a song played from /downloads: Now Playing's Boost sheet names the artist and the
                                 # splits, as on the album page, for an album and for a single saved track; no
                                 # lookup in Offline mode — LOCAL database, a stub wallet, nothing is paid
npm run e2e:library-boost        # who gets the sats, and how many, for a song started from /library: the same as from its album
                                 # page, by hand and at its end (own split, the album's, none, time splits, a part of a
                                 # file); nothing when AutoBoost is off, for a song or a part left early (Next, a repeat,
                                 # Play again, a jump on the lock screen, a jump back into talk), at a change of the episode and from /music-tracks.
                                 # Lane `nostr`: the payment record says what the "Post this boost to Nostr" box showed at the press, and an
                                 # empty box sends nothing to Nostr. Lanes `nwc`, `address` and `refused`: a wallet over Nostr Wallet Connect, with the
                                 # real wallet library, pays a node when it offers keysend, a Lightning Address by its invoice, and is asked for nothing when it does not offer keysend — LOCAL database, a stub wallet, nothing is paid, a production build in .next-build. About 110 s. E2E_LANES=own,show runs only those
npm run e2e:two-copies           # an album on Wavlake and on another host is one tile on the artist page, the grid,
                                 # "New", search and the artist counts, and a pair that nobody confirmed stays two; the hidden copy still opens and plays with its
                                 # own splits; an artist with one copy is unchanged; an unfinished copy gives its place
                                 # only to a named Wavlake feed; on one side, two feeds with songs are two tiles on the
                                 # grid; a refresh asks the rule again at once; Step 5 hands
                                 # Longy's publisher row over once — LOCAL database and feed server, a production build:
                                 # NEXT_DIST_DIR=.next-build npm run build first
npm run e2e:signal-wait          # a song that loses the signal (docs/signal-wait.md): back in 10 s, no signal for the whole
                                 # 45 s, a dead file, Pause, another song, another page, a downloaded song, Android; a stub
                                 # wallet counts that a wait and a retry pay nothing — LOCAL database, songs behind a relay
                                 # that the test cuts, a production build in .next-build. E2E_LANES=long,dead runs only those
npm run e2e:bunker-scan          # Scan in the sign-in dialog: Chrome plays a clip with a bunker:// QR code as its camera,
                                 # a found link signs in once, a wrong code and each way out, then the sign-out, and a page
                                 # load with nobody signed in, clear the saved signer connection — LOCAL database, a signer that is its own relay, a production
                                 # build in .next-build. E2E_LANES=scan,none runs only those
npm run e2e:covers               # every cover answers 404: each address is asked for twice at most (main before: up to
                                 # 1,805 times in 3 s) and the placeholder stands there, on every page that shows a cover and in
                                 # the players, and for a person's picture — LOCAL database, a production build in .next-build. E2E_LANES=home,player
npm run e2e:hydration            # no page is drawn twice because the script file of app/error.tsx came late (React #418): the
                                 # file is held back to each of 16 steps of React, on 6 pages — no database, a production
                                 # build in .next-build
npm run e2e:account-picture      # the account picture and the menu button stay in every frame while a signed-in person goes
                                 # through the pages, a loading page and a playlist that fails too; a dead picture, a new
                                 # one, the sign-out, also while /favorites loads (NIP-05: its late answer is dropped) — LOCAL database, a production build in .next-build
npm run e2e:sign-out             # after a sign-out the favorites page and the hearts load again for this browser: at once, when the
                                 # sign-out request fails, when nothing answers, after a heart tap. It disconnects the wallet in every
                                 # tab, also one that is still connecting or that an extension has, and the same account finds its boost
                                 # settings again; a second account has its own list, no wallet and the default settings, with each kind
                                 # of sign-in; a session that ends by itself disconnects nothing (lanes wallet to nip05). Lane `note`:
                                 # a paid boost whose Nostr note fails says first that it is paid, and nothing leads to a second payment
                                 # — LOCAL database, a signed session, stand-in wallets, nothing is paid, a production build in
                                 # .next-build. E2E_LANES=list,next runs only those
npm run e2e:keyboard             # the app by keys only and as a screen reader gets it (docs/accessibility.md): play a track, seek
                                 # in every player, open and close the full player and the wallet picker; names, landmarks,
                                 # zoom, contrast of the teal and of /library; Share floats over nothing and is whole on the album page;
                                 # a song started from /library or /music-tracks has its names in every place, the lock screen and
                                 # the Boost sheet too; the radio's label is not on the cover; a seek by key pays nothing, a held key ends one song at most — LOCAL database, a stub wallet, a
                                 # production build in .next-build, or E2E_DEV=1. E2E_LANES=task,names runs only those;
                                 # E2E_HOLD=1 only keeps its server up to look at
# Every e2e script that starts `next` gives it scripts/loopback-only.cjs, so the server can post to no public host
# (lib/e2e-server-guard.test.ts). Only e2e:wavlake-gate may also reach wavlake.com (loopback-or-wavlake.cjs).

# Reading PRODUCTION. `railway login` needs a real TTY — it fails in any non-interactive
# shell, Claude Code's `!` prefix included ("Cannot login in non-interactive mode"), so run
# it in a terminal of your own; the credentials then persist to disk. The
# --service/--environment flags are NOT enough on their own, the directory must be linked:
railway link --project StableKraft --environment production --service StableKraft
railway logs -n 400              # ALWAYS pass -n; the default STREAMS and never returns
railway logs --build -n 400      # the build, when a deploy is the suspect
railway variables --json         # dump: filter in code, never print a secret's value
railway domain                   # which hostnames actually serve this instance
curl -s https://stablekraft.app/api/version  # `commit` is the LIVE deploy's SHA, no login needed —
                                 # poll it after a merge; `deployedAt` is only the request time
# Only the current deployment's buffer is kept, and Next logs no successful request — so
# a quiet log is not evidence of no traffic. Ask what WOULD have been logged before
# concluding anything from silence.
# Per-ROUTE traffic does exist: Railway keeps HTTP logs (path, status, ms, bytes, UA) even for
# REMOVED deployments. GraphQL httpLogs(deploymentId, anchorDate, beforeLimit, filter) pages
# backwards from anchorDate; startDate/endDate are NOT its arguments and silently return one
# row. filter takes "@path:/api/albums" or "@httpStatus:404". An old deployment's console:
# `railway logs <deploymentId> -n 5000` (5000 is the cap). This is how #272 found its readers.
# Per-QUERY: `pg_stat_statements` is enabled on the production database (created 2026-09-26, stats
# kept since the server's start) — `select calls, rows, query from pg_stat_statements order by rows
# desc`. No migration creates it, so a database rebuilt from migrations will not have it.

# COST. The Usage page's Network Egress chart is a running total for the billing period, so
# it only ever rises — it is not a rate. For per-day, per-hour or per-service numbers, POST to
# https://backboard.railway.app/graphql/v2 with the token in ~/.railway/config.json:
#   usage(projectId, measurements:[NETWORK_TX_GB, NETWORK_RX_GB, MEMORY_USAGE_GB],
#         groupBy:[SERVICE_ID, ENVIRONMENT_ID], startDate, endDate)
# The StableKraft card does NOT include the database — it is a separate project (see below).
```
Per-subsystem test commands live in the skill that owns the subsystem — each skill opens with its own.

## Review gate

**`checks.sh` gates every agent merge** (vibe-kit skill `review-gate`; the gate runs the copy on `main`): Node 24,
node_modules against the lockfile, the generated Prisma client against `prisma/schema.prisma`, `prisma validate`
(against a dead loopback `DATABASE_URL`), `tsc --noEmit` (tsbuildinfo in a temp folder), `test:all`,
`test:blob-cache` and `next lint --max-warnings 38 --no-cache`. All but the `deps` step run side by side (29 s in place of
47 s on the laptop). On macOS it blocks outbound traffic
**and DNS** with `sandbox-exec`, and it unsets every secret and mode switch, because `.env.local` points at
production. The test step fails on a test file outside `test:all`'s two globs, on no test, and on any skip but the
nip.io one in `feed-fetch.test.ts`, and that test must not PASS while DNS is blocked: if it did, a lookup got out.
A unit test that needs DNS is a bug: stub the lookup or use an IP literal (`rss-feed-fetch.test.ts` did,
2026-11-28). It leaves
out `next build`, `e2e:*`, the `*.browser-probe.mjs` probes, `check:conformance` (it runs `../PC20-Nostr`) and
migrations against a shadow database; those stay the builder's rule 10 test. `ci.yml` runs the same file, and its
`pull_request` has no branch filter, so PRs to `ui-batch` get the check too. A new worktree needs `npm ci`; a
schema change needs `npx prisma generate` before the gate.

**A merge to `main` is a production deploy** (Railway builds the Dockerfile from `main`; there is no preview). So the
approver's escalate list covers this repo's deploy config — `Dockerfile`, `next.config.js`,
`.github/workflows/`, `ecosystem.config.js`, `capacitor.config.ts`, `zapstore.yaml` (the route flags the first three
as `deploy`; the rest come through the security route below). A `schema` flag means Chad runs `db:migrate:real` against
production BEFORE the merge, because Railway runs no migration (issue #122). A `NEXT_PUBLIC_*` value bakes in at
build time. Every new playlist edits `refresh-playlists.yml` (the nightly list) and adds a page, so a playlist PR
gets the `deploy` flag and goes to `ui-batch`: Chad decides it.

`route.mjs` reads this block from `main` only, on top of vibe-kit's path-word defaults. Those already send every
path with a word such as `api`, `feed`, `rss`, `fetch`, `proxy`, `nostr`, `signer`, `auth`, `session`, `lightning`,
`boost`, `wallet`, `nwc`, `split`, `podping`, `env` or `middleware` to reviewer-security — so `app/api/**` (the four
public podping endpoints too), `lib/nostr/**`, `lib/auth/**`, `lib/lightning/**`, `lib/feeds/**`,
`lib/podcast-index-api.ts`, `lib/safe-fetch.ts`, `lib/feed-fetch.ts`, `lib/proxy-host-allowlist.ts`, `lib/cors.ts`,
`components/Lightning/**`, `components/Nostr/**`, `middleware.ts`, `next.config.js`, `Dockerfile`,
`package.json`, `.env.example` and `.github/workflows/` — and every `.tsx`, `.css` and image outside `api/` and
`scripts/` to ui and ux. The block adds what those words miss: the SSRF guard and the external host lists, the admin
gate's policy, the guards and switches, favorites that end up on the published Nostr list, money in `AudioContext`
(with the two hooks that seek and skip by key: without their guard a held key ends song after song, an auto boost
each) and the boost amounts in settings, the albums that a page builds for the player (`lib/player/**`, `DatabaseMusicPlayer`), the `BoostButton` call sites (each passes the splits, `remoteFeedGuid` and
`persons` that decide what a boost pays and which feed its note names — see *Cross-cutting invariants*), feed and
playlist parsing, the database, `scripts/` (production writes and Podcast Index calls), the Android shell
and the gate's own inputs. There is no key that takes a path out of security: a doc named `nostr-*.md` gets
reviewer-security too. `contexts/**` is out of ui on purpose — the providers render no layout (`AudioContext` only
its hidden `<audio>` elements), and `AudioContext` (keysend, msat, AutoBoost) and `BatchedFavoritesContext` are money
and Nostr paths — so a change there merges to `main`, not to `ui-batch`. `android/**` is out of ui because it ships
in an APK, not in the web deploy. A Podcast Index key in code is a finding: the pair lives in env
(`PODCAST_INDEX_API_KEY` / `_SECRET`), the key starts with `BHCP6U`, and a review shows at most its first 6
characters. `lib/podcast-index-key.test.ts` fails on a key-shaped literal, a `process.env.X || '<literal>'`
fallback, or a whole key or secret handed to `console.*` (three `scripts/utils/` files carried the old `MV5XQP` pair
as a fallback until 2026-11-29; git history still has it). Its failure names file:line only, never the line.

```review-routes
{
  "security": [
    "lib/url-security.ts", "lib/url-utils.ts", "lib/host-match.ts", "lib/cdn-utils.ts", "lib/audio-url-utils.ts",
    "lib/artwork-image-*.ts", "lib/forwarded-framing.ts", "lib/compressed-json.ts", "lib/gif-*.ts",
    "lib/server-color-utils.ts", "lib/user-agent.js", "lib/decode-entities.ts", "lib/podcast-funding.ts",
    "lib/admin-route-policy.ts", "lib/admin/**", "lib/rate-limit*.ts", "lib/native-app-identity.ts",
    "lib/client-log.ts", "lib/monitoring.ts", "lib/prisma.ts", "lib/database-target.js", "lib/database-guard.ts",
    "lib/wavlake-gate.ts", "instrumentation.ts", "lib/signal-wait.ts",
    "lib/favorite*.ts", "lib/favorites/**", "lib/catalog/album-shape.ts", "lib/player/**", "components/DatabaseMusicPlayer.tsx",
    "lib/music-track-parser.ts", "lib/music-track-parser/**", "lib/playlist/**", "lib/playlist-*.ts",
    "lib/album-import.ts", "lib/publisher-*.ts", "lib/data-service.ts",
    "contexts/AudioContext.tsx", "contexts/BatchedFavoritesContext.tsx", "hooks/useAutoSyncFavorites.ts",
    "hooks/useSeekBar.ts", "hooks/useKeyboardShortcuts.ts",
    "components/favorites/**", "components/UserMenu.tsx", "components/AdminPanel.tsx", "components/admin/**",
    "components/ForeignShellGate.tsx", "components/ServiceWorkerRegistration.tsx", "components/FundingButton.tsx",
    "components/Settings/DangerSettings.tsx", "components/Settings/UserSettings.tsx",
    "contexts/UserSettingsContext.tsx",
    "components/{AlbumCard,BaseMusicTrackCard,MusicTrackDetail,NowPlayingBar,NowPlayingScreen}.tsx",
    "components/{PlaylistAlbum,PlaylistTemplate,PlaylistTemplateCompact}.tsx",
    "app/album/[id]/AlbumDetailClient.tsx", "app/favorites/page.tsx",
    "app/admin/**", "app/test-amber/**", "app/layout.tsx",
    "prisma/**", "scripts/**", "android/**", "capacitor.config.ts", "zapstore.yaml", "ecosystem.config.js",
    ".eslintrc.json", "tsconfig.json", ".gitignore", ".dockerignore", ".nixpacksignore"
  ],
  "ui": ["lib/page-background-style.ts", "lib/layout-background.ts", "public/manifest.json"],
  "notUi": ["contexts/**", "components/ServiceWorkerRegistration.tsx", "android/**"]
}
```

**Hot spots: a fixed bug that came back.** A diff that touches one keeps its pin, or adds one where there is none.
- The kind:10333 merge deletes, re-creates or mislabels another app's favorites: #210, #211, #212, #213, #214, then
  #227 for the private half. Pins: `lib/nostr/favorites-single-list.test.ts`, `npm run e2e:signers` (rule 10).
- A second `Feed` row minted for an album that is already here: #251, then #283 on the second mint path. Pin:
  `lib/feed-mint-lookup.test.ts`.
- A boost note that names nobody, or names a feed that does not exist: #259, #260, #261 (`Feed.persons` dropped by
  each copy of the album shape), #264 (the item guid as `feedGuid`). Pins: `lib/feeds/channel-persons.test.ts`,
  `lib/playlist/db-track.test.ts`.
- The NWC backup on Nostr: destroyed on disconnect (dd88bb64), never published (3cfd2992), unusable with a remote
  signer (f830ba59, 490cdb12). Pin: `lib/nostr/nwc-backup.test.ts`.
- A wallet connection or NIP-46 app key written back as plain localStorage (`bc:config`, `nostr_nip46_app_keypair`),
  or a new app key minted while the encrypted one is still loading (a silent re-pair). Pins:
  `lib/lightning/wallet-store.test.ts`, `lib/nostr/nip46-app-keys.test.ts`, `lib/lightning/wallet-store.browser-probe.mjs`.

## Boundaries
- Never commit secrets (`.env`, API keys). The production `SESSION_SECRET` and `ADMIN_SECRET` live in Railway
  env. `.env.local` carries a `SESSION_SECRET` (it did on 2026-09-19 too — "carries neither" was wrong) and, since
  2026-09-26, a LOCAL throwaway `ADMIN_SECRET` that is not production's; admin calls to production use
  `~/.stablekraft-admin.env`. This matters for any local server; see the standalone recipe below.
- **`console.log` does not exist in production.** `next.config.js` sets `compiler.removeConsole` with
  `exclude: ['error', 'warn']`, so every `console.log` is compiled out of a production build and survives in dev.
  A diagnostic added with `log` is therefore absent from the one environment worth diagnosing — this cost a
  deploy-and-retest cycle on 2026-08-20, when stage timings added to chase a slow signing prompt printed nothing
  on stablekraft.app. Use `console.warn` for anything you intend to read in production.
- **A grep that returns nothing is not evidence that nothing exists.** Under zsh, an unquoted `--include=*.tsx` errors with `no matches found` and prints nothing — indistinguishable from a clean result. This produced three wrong conclusions during the security audit, including "this route has no callers" about a live endpoint that was nearly deleted. Quote the globs, and check the exit status before believing an empty result.
- **`next lint` keeps a cache, and it does not notice a plugin upgrade.** The cache key is ESLint's own version and
  the resolved config, so after changing `eslint-config-next` or any plugin, run `npx next lint --no-cache`. On
  2026-09-26 the bump to eslint-config-next 15 linted clean locally from the cache, and CI (which has no cache)
  failed on four new `no-html-link-for-pages` errors.
- **A local relay is not isolation on its own, and the difference is a real publish.** The commands
  are under Commands; the trap is here. Use **`npm run dev:isolated`**, never a hand-set
  `NEXT_PUBLIC_NOSTR_RELAYS` — the publish path unions the user's NIP-65 relays with the defaults, so
  a "local" test by a signed-in user published a real event under their real key, to their real
  relays, silently. `resolvePublishRelays` now returns only the defaults when every one is loopback;
  production is unchanged and pinned by `relay-isolation.test.ts`. Three separate places stripped
  loopback URLs before that worked — `getDefaultRelays`, the publish union, and
  `RelayManager.connect` — and the third one failed *only* the publish while reads kept working, so
  the symptom was "couldn't reach the relays" from a relay that was answering on the same URL. Since 2026-12-27
  `RelayManager.publish` itself holds back every event of such a build from a real relay: five other publishers added them.
- **The real database: ask Chad first** (his rule since 2026-12-27: he curated it by hand over a long
  time). `npm run dev`, `dev:isolated` and `start:local` run on a LOCAL COPY since then. `.env.local` still names the
  real one, but a server that would use it stops (`lib/database-guard.ts`), also a bare `npx next dev`. The one switch is
  `npm run dev -- --real-db`. Never edit `.env.local`. The relays are no copy: an old copy with a real account signed in writes
  its old favorites over the real list, so `dev` uses the local relay only (`-- --real-relays`: a throwaway key only). **Before a migration, or a script or SQL that changes rows on the
  real database: (1) a dry run, and show Chad what changes and how many rows; (2) his yes; (3) a fresh backup.** The app's
  own work (the nightly updates, a listener's favorite) is not meant. A script that writes calls `assertMayWrite`
  (`scripts/real-db-lock.mjs`), which wants `--real-db`. The rest: `docs/deploy-and-database.md`.
- Run `npm run build` before committing — but **stop `npm run dev` first**, *or* build into a
  different directory with `NEXT_DIST_DIR=.next-build npm run build`, which is what to do when a dev
  server is running. Changing the dev PORT does not help; the collision is the directory. Next
  rewrites `tsconfig.json` on every build, so `git checkout tsconfig.json` afterwards.
  Building over a live dev server replaces the chunks its running client already fetched, and every
  asset request 400s (`ERR_ABORTED` on `_next/static/...`) until the dev server is restarted. Symptom
  is a page stuck on its loading state with no obvious error. Recovery: kill dev, `rm -rf .next`,
  `npm run dev`. Any phone testing over the LAN needs a hard reload afterwards.
- **Testing on a phone over the LAN? The service worker will serve it stale content.** `next-pwa` is disabled in dev, but a production `npm run build` writes `public/sw.js` + `public/workbox-*.js`, and Next serves `public/` statically **even in dev** — so any device that registered the worker keeps getting its cached HTML shell and CSS from `http://<lan-ip>:3000`. Symptom: the phone shows a layout you already changed, often with CSS partly missing (flex `gap`s collapsing, so text runs together) because the shell and the stylesheet come from different builds. A plain reload does not fix it. Delete `public/sw.js` and `public/workbox-*.js` (both gitignored build artifacts) so `/sw.js` 404s — the browser then drops the registration on next load — and reload twice, or use a private tab. Worth deleting them after every local `npm run build` you didn't intend to deploy.
- **A clean `npm run build` is not evidence the server works.** It bundles; it does not run. Two separate
  server-only breakages passed a green build and only appeared when the built artifact was started —
  `ws` inlined by webpack throwing `b.mask is not a function` on every frame, and `ws` rethrowing a `close()`
  that landed on a still-connecting socket, both as `uncaughtException`. For anything touching a server route's
  runtime, run the real thing: `npm run build`, then `npm run start:local -- -p 3009` — on a local Node 24 that is the
  shape production has (`node:24-alpine`), on the local copy of the database. Add `NODE_OPTIONS=--no-experimental-websocket` to also prove a relay path does
  not lean on the `WebSocket` global, which is how the missing install in six routes was confirmed. Read the
  server log, not just the response body: the first version of that fix returned correct JSON while throwing
  uncaught exceptions behind it.
  **Do not start `server.js` by hand with a copied `.env.local`: that server is attached to the PRODUCTION database**
  (it now stops by itself). On 2026-09-19 a test on such a server rebuilt the `iam` playlist's `SystemPlaylistTrack` rows
  on production, because `checkAdminAuth` fails OPEN when `ADMIN_SECRET` is unset. `next dev` empties `.next`, so a build
  in it is gone: keep a build in `NEXT_DIST_DIR=.next-build`.
  **Stop it by port, never by name: `fuser -k 3009/tcp`.** Next renames its process to `next-server (v…)`, so
  `pkill -f "node server.js"` matches nothing but the shell running the `pkill`, and kills that. On 2026-10-24
  this left the production-attached server listening after the clean-up had "run". Confirm with
  `ss -ltnp | grep :3009` before believing it stopped.
- No `src/` directory — all source lives in `app/`, `lib/`, `components/`, `contexts/`
- No `deploy-*/` artifacts in the repo — add to `.gitignore` if generated
- No JSON-file databases — all data is in PostgreSQL via Prisma
- Android keystore at `~/keystores/stablekraft-release.jks`, creds in `~/.stablekraft-android.env` — never commit either. Losing the keystore = losing the ability to ship updates to installed users.

## Tech Stack
- Next.js 15 (App Router), React 18, TypeScript, PostgreSQL/Prisma
- Podcast Index API for all feed lookups and resolution (never fetch directly from Wavlake — use PI API). The one exception is the reparse, which must read the feed itself. Every server request to a Wavlake host goes through one gate (`lib/wavlake-gate.ts`, installed by `instrumentation.ts`): one at a time, at least 1.5 s apart, a cool-off after a 429/503 (`docs/outbound-fetch.md`)
- Nostr for auth, Lightning (Alby/WebLN) for payments


Two repos: **musicL-playlist-updater** generates playlist XML feeds; **stablekraft-app** (this one) consumes them.

## Cross-cutting invariants

These span several subsystems, so they stay here rather than in any one skill. The skill named at the end of each
line holds the full story.

Since 2026-12-05 most of them live word for word in the area docs that *Read before you edit* names. The five below apply across the whole app, so they stay here.

- **Railway does not run migrations on deploy.** The Dockerfile has no `prisma migrate deploy`, so after merging a
  migration run `railway run --service StableKraft --environment production npm run db:migrate:real` (Chad's yes and a backup first) **before** the code
  that reads the new column goes live — otherwise every query selecting it 500s (issue #122).
- **`isSafePublicUrl()` returns `{ ok, ... }`, not a boolean.** `if (!isSafePublicUrl(u))` negates an object, is
  always `false`, and silently turns the SSRF guard into dead code — and `tsc --noEmit` stays clean. Always
  `const c = isSafePublicUrl(u); if (!c.ok)`. Verify empirically, never by reading it → `auth-and-security`.
- **User identity is the signed session cookie, never a request header.** `requireUser(request)` is the only way a
  route learns who is calling; `grep -rn "x-nostr-user-id" app/api` must stay empty → `auth-and-security`.
- **`public/llms.txt` (served at `/llms.txt`) tells AI assistants how to use the app.** A change to a public read
  route, a page or link form, a Nostr kind or relay the app uses, or an agent rule (payments, keys, signers) updates
  it in the same PR. `lib/llms-txt.test.ts` fails when a path, home filter, kind or default relay it names is gone.
- **Verify UI changes by measuring, not eyeballing** — puppeteer-core against the real component, asserting all
  four edges. Several bugs here survived a sweep that only checked one → `mobile-layout`.

## Read before you edit

The docs in `docs/` hold the reasons behind the code: what broke once, and what a change must keep. **Read the doc for an area before you edit a file in it**, then the skill that each of its bullets names. Write a new architecture note or lesson in the area doc, not in this file, and add a row here when a changed file has no doc. The older files in `docs/` (`ADDING_PLAYLISTS.md`, `NOSTR_ARCHITECTURE.md` and the others) are not area docs.

| Doc | Read before touching |
| --- | --- |
| [`docs/deploy-and-database.md`](docs/deploy-and-database.md) | Any change of the REAL database by hand (a migration, a script, SQL), `scripts/db-copy.mjs`, `scripts/local-server.mjs`, `scripts/local-db/`, `scripts/real-db-lock.mjs`, `scripts/prisma-db.mjs`, `lib/database-target.js`, `lib/database-guard.ts`, and a backup or a restore. A push or merge to `main` (it is the production deploy; there is no preview), a setting of the Railway service (health check, builder, restart: they are on the service, no file holds them), a `NEXT_PUBLIC_*` value (it bakes in at build time), Railway usage, egress or a bill (the database is a separate project, a decision: do not re-propose a move), `lib/caches/fingerprinted-cache.ts`, `lib/caches/albums-fast-cache.ts`, and any reader of the whole catalog (`/api/albums`, `/api/albums/[slug]`). Attribute egress per route before you fix a reader |
| [`docs/server-relay-sockets.md`](docs/server-relay-sockets.md) | `noteRelays()` in `lib/nostr/relay.ts` (where a boost or share note goes, and why that is not `getDefaultRelays()`), `lib/nostr/relay-address.ts` (the one rule for a relay that the server opens: `wss`, a public host name, checked DNS answers, 50 at most; the socket itself asks it), `lib/nostr/server-client.ts` (`connectServerNostrClient()`, `withRelayLimit()`: 60 requests a minute from one address, 6 at the same time; `relayRequestBody()`: 256 KiB at most), `lib/nostr/node-websocket.ts` (`installNodeWebSocket()`, and how much a relay may send: 1 MiB a message, 256 KiB a connection, 3 MiB for the community read), `lib/nostr/community-favorites.ts`, `/api/nostr/global-favorites`, any `app/api` route that opens a relay, the `ws` dependency, `serverExternalPackages` in `next.config.js`, the Node version in the `Dockerfile`, and a `nostr-tools` upgrade. Every server socket runs on `ws`: do not drop it from the dependencies or from `serverExternalPackages`. Zero relays reached is an error, never an empty result |
| [`docs/backend-guards.md`](docs/backend-guards.md) | The four guard switches (`NEXT_PUBLIC_FOREIGN_SHELL_GATE`, `PROXY_HOST_MODE`, `CORS_MODE`, `RATE_LIMIT_MODE`: flip them one at a time), `lib/proxy-host-allowlist.ts` (`checkProxyTarget`), `lib/cors.ts`, `lib/rate-limit.ts` (`clientIp`: `x-real-ip`; a change needs a run on the live site), `lib/rate-limit-guard.ts` (`enforceRateLimit`), `lib/native-app-identity.ts`, `components/ForeignShellGate.tsx`, `capacitor.config.ts`, `lib/admin-route-policy.ts` (`isForceRefresh()`), `middleware.ts`, a new route (which guard applies?) and a new query-param gate (the gate and the handler read it through one shared predicate). A log-mode guard must not change latency |
| [`docs/outbound-fetch.md`](docs/outbound-fetch.md) | `lib/wavlake-gate.ts` and `instrumentation.ts` (the one Wavlake gate: one request at a time, 1.5 s apart, a cool-off after 429/503, a local 429 past a 10 s wait; one replica only), `lib/feeds/refusal-response.ts`, `lib/url-security.ts` (`isSafePublicUrl`, `isPrivateIp`), `lib/safe-fetch.ts`, `lib/feed-fetch.ts` (`fetchFeed`), `/api/nostr/auth/nip05-login`, `lib/music-track-parser/chapters-fetch.ts` (`fetchChaptersJson`), `lib/lightning/lnurl.ts` (its server path, `fetchServerJson`) and `lib/lightning/lnurl-description-hash.ts` (the LUD-06 check, report only), `lib/proxy-host-allowlist.ts`, the three external-host lists (`CORS_PROBLEMATIC_DOMAINS` and `DIRECT_FIRST_DOMAINS` in `lib/audio-url-utils.ts`, `ALLOWED_IMAGE_DOMAINS` in `lib/cdn-utils.ts`) and `images.remotePatterns`, `PLAYLIST_MEDIA_HOSTS` and the playlist files in `data/`, `/api/proxy-image` (a refusal is a 200 placeholder), `/api/proxy-audio`, `lib/user-agent.js` (`USER_AGENT`), `POST /api/feeds`, a Podcast Index batch call (`batch/byguid` answers at most 25: `PI_BATCH_BYGUID_MAX`) and the nightly PI lookup in `/api/admin/reparse-feeds`, and any new server-side HTTP request. A feed URL is fetched with `fetchFeed`, any other address from a request with `safeFetch` or `fetchFeed`, never a bare `fetch` (`lib/open-route-fetch.test.ts`); host matching is dot-boundary, never `includes`; no User-Agent string literal |
| [`docs/catalog-data.md`](docs/catalog-data.md) | Any list of albums, and `lib/catalog/self-hosted-first.ts` with `superseded-copies.ts` and `self-hosted-artists.ts` (one copy of an album that is on Wavlake and on another host, only for the artists on the confirmed list; hidden means "not in a list", never "cannot be opened"), `lib/catalog/listed-songs.ts` (which songs `/library` and track search list, and the 500 songs at most of `GET /api/tracks`; never for `?feedId=`), `lib/catalog/one-tile-per-feed.ts` (the grid, for copies on one side), `lib/feeds/publisher-handover.ts` (the hand-kept `PUBLISHER_HANDOVERS`) and `lib/feeds/declared-guid.ts`. A new or changed field of `Feed` or `Track` and every `prisma.<model>.create` or `upsert` that writes it ("the same field is often written or read from N places"), `lib/catalog/album-shape.ts` and `/api/albums/[slug]` ("two album shapes"), `/api/albums-fast` (bump `API_VERSION` in `app/page.tsx` when its shape changes), `app/album/[id]/AlbumDetailClient.tsx`, `refresh-by-url` (`lib/feeds/refresh-target.ts`: it reads the stored URL, and `feedId` and `type` are admin-only), `feeds/[id]/process-remote-items` and `lib/feed-lookup.ts` (`findFeedForRemoteItem`), `lib/favorites/resolve-favorite-rows.ts`, `lib/feeds/image-version-url.ts` (`?skv=`), `lib/feeds/podcast-block.ts` and `Feed.blocked`, `lib/feeds/refresh-failure.ts` (a 429/503 writes nothing; a transient error never hides a row) and nightly Step 5 (`lib/feeds/publisher-parse-run.ts`), a `v4vValue` write and `lib/lightning/fee-recipients.ts` (which fee rows are paid; `/api/lightning/value-splits` pays only those rows, through `lib/lightning/value-split-recipients.ts`; every reader of a stored block, `lib/v4v-utils.ts` included, applies the rule at read time), and `Feed.type` against `Feed.medium` ("`Feed.type` is this app's classification"), which feed may be stored as a publisher (`isPublisherFeedXml` in `lib/publisher-discovery.ts`), and which feeds a job fetches or sweeps: `lib/feeds/unparsed-feeds.ts` (nightly Step 4: never a publisher), `lib/feeds/reparse-plan.ts` (`reparseBaseWhere`; the weekly Wavlake re-read, `planWavlakeReread` and `lib/feeds/wavlake-reread.ts`: a 429/503 writes no row) and `lib/feeds/dead-feed-decision.ts` (`deadFeedSweepWhere`, `keepHiddenUnlessMoved`; no Wavlake hide before `WAVLAKE_HIDE_HOLD_UNTIL`). Nothing may default `Feed.medium`; a feed's own block never goes through `markedDead`; the nightly skips a hidden feed only when its last refresh said 404 or 410, and a hidden row may only move |
| [`docs/http-responses.md`](docs/http-responses.md) | Any large JSON from a route handler (return it with `compressedJson()`: `compress: true` skips route handlers), `{children}` in `app/layout.tsx` and a new `error.tsx` or layout (the page sits in a keyed Fragment, or React draws it twice), `lib/compressed-json.ts` and its test, `lib/forwarded-framing.ts`, a route that streams a fetched body, a route that returns a body this app did not write (`/api/fetch-rss`, `/api/podcastindex`, `/api/proxy-image`, `/api/proxy-audio`, `/api/placeholder-image`: every answer goes through `lib/proxy-safe-response.ts`), and the `next` version in `package.json` ("Next is pinned to exactly `15.5.28`"; a move past it is Chad's call) |
| [`docs/signal-wait.md`](docs/signal-wait.md) | `lib/signal-wait.ts` (`SIGNAL_WAIT_MS`: 45 s, the same in Boost Me Bitch), `components/SignalLine.tsx`, and in `contexts/AudioContext.tsx`: `handleError`, `handlePause`, `checkForStall`, `pause`, `resume`, `seek`, and any new path that starts or stops a song (it must end a wait). A lost signal and a dead file look the same to the browser: our server decides. During a wait the element's clock must not reach state: a VTS segment change is a payment |
| [`docs/accessibility.md`](docs/accessibility.md) | `hooks/useSeekBar.ts` (the seek bar of every player), `components/PlayerAnnouncer.tsx` (the one live region), `components/StretchedButton.tsx`, `components/CurrentTrackMark.tsx`, `hooks/useKeyboardShortcuts.ts`, a new player, a new pop-up (`hooks/useDialogFocus.ts`), a block that is clicked, a form field, a color pair on the teal, and the `viewport` export of a layout. A key on a focused control belongs to that control; text on teal is dark; a field is 16px on a phone, because the page can be zoomed |
| [`docs/pwa-and-data-saver.md`](docs/pwa-and-data-saver.md) | `lib/data-saver.ts` (`artworkPlan()`, `isNextOptimizable()`) and the artwork paths (`AlbumCard`, `CDNImage`, `ArtworkImage`), `lib/audio-blob-prefetch.ts`, `lib/legacy-audio-cache.ts`, any code that opens a Cache Storage bucket, `components/ServiceWorkerRegistration.tsx`, the next-pwa options in `next.config.js`, and `unoptimized` on an image host, and an `onError` on a next/image (`lib/image-fallback.ts`, `showPlaceholder`: one identity between renders, and the `srcset` goes). Data Saver OFF stays byte for byte as it is; an automatic cache needs a reader, a byte limit and eviction; `/_next/image` answers 400 for a host not in `remotePatterns` |
| [`docs/boost-notes.md`](docs/boost-notes.md) | `lib/nostr/boost-note.ts` (`boostNotifiedPubkeys`), `components/Lightning/BoostButton.tsx` and each of its call sites (the splits, `remoteFeedGuid` and `persons` that they pass), `NowPlayingScreen`, any page that builds its own album for the player (`lib/player/one-song-album.ts`: `payableSongAlbum` for `/library` pays as the album page does, and its `album.id` is the SONG's id; `oneSongAlbum` for `/music-tracks` is names only and pays nobody; `lib/downloads/download-group-album.ts` for `/downloads`: the track id, the value block and the feed must reach Now Playing), `lib/playlist/db-track.ts`, `/api/music-tracks/[id]` and `/api/feeds/[id]` (both must keep returning `persons`), `GET /api/tracks` (the feed's split, guid, address and `persons` for `/library`), `applyParsedItemFields` in `lib/rss-parser-db.ts` (a reparse clears a Wavlake track split only on proof, by guid, that the item declares none), the AutoBoost recipients in `contexts/AudioContext.tsx`, `lib/lightning/vts-splits.ts` (a VTS boost row keeps `customKey`/`customValue`; every split entry is its own payment, never combined) the 2 sat fee (only a person's Boost button click sends it, never an automatic payment), and `sendKeysend` / `payKeysend` / `sendPayment` (`lib/lightning/keysend-support.ts`, `lib/lightning/keysend-outcome.ts`, `lib/lightning/routing-record.ts`, `lib/lightning/wallet-call.ts`: the wallet library renames `pay_keysend` to `payKeysend`, a keysend is sent once, an unknown result is never paid again by another route, a feed's routing record is checked, a wallet call still waiting when its row timer fires pays nothing), and what follows a paid boost (the log, the fee in `lib/lightning/platform-fee.ts`, the note and the words when it fails in `lib/nostr/note-failure.ts`: none may hold up the result or wait for another). Fix a wrong guid at its source, never by reordering the button's fallbacks |
| [`docs/favorites-list.md`](docs/favorites-list.md) | `lib/nostr/favorites-single-list.ts` (`mergeSingleList`, `frameForCompare`, `projectNodes`, `publishedRecordFrom`, `itemClaim`, `suppressOwnRemovals`, `itemFirstOf`, `nextListTime`), `lib/nostr/favorites-sync-client.ts` (`publishSingleList`), `lib/nostr/pc20-identifiers.ts`, `lib/nostr/replaceable-copy.ts` (`newestCopy`, `nextCreatedAt`, `resendPlan`, `resendTargets`), `repairPlan` in `lib/nostr/favorites-privacy.ts`, `lib/nostr/relay-read.ts` (`copies`, `everyRelayAnswered`), `/api/favorites/sync-shared` and `lib/favorites/shared-track-match.ts`, `SHARED_FAVORITES_APPLY_DELETES`, any route under `app/api/favorites/` (it starts with `otherAccountResponse`), and any new wire form (reader first, in both apps and the spec). Every publish reads first and merges; a republish renders from `nodes`, never from `groups`; the item-first tag is read and carried, never originated before rollout step 4; a track that names its feed is matched by the pair; an older copy on a relay gets the newest event back unchanged, never re-signed, and only when that same read compared every copy and has no doubt (the older copy can be the last good list); reading alone never sends; verify a favorites bug against the relay and the database, never the UI |
| [`docs/remote-signer.md`](docs/remote-signer.md) | `lib/nostr/nip46-pairing.ts` (`readSignerEvent`: who counts as the signer; `mayHoldWalletBackup`), `lib/nostr/signer-sign-in.ts` (a saved sign-in without `proven` ends at page load; `clearSignIn`: a sign-out clears the saved connection in every place; `clearUnusedConnections`: so does a page load with nobody signed in), `lib/auth/signed-out.ts` and `/api/nostr/auth/logout` (the session and the admin session end with the sign-out, also when its request fails), the QR scan of the sign-in dialog (`lib/nostr/bunker-scan.ts`, `lib/nostr/bunker-qr.ts`, `components/Nostr/BunkerScanner.tsx`, the package `qr`, `camera=(self)` in `next.config.js`), `restoreSigner` (the one restore), `renewNIP46Connection` in `lib/nostr/nip46-storage.ts` (a saved connection ends after 7 days without use; after a restore never save, only renew), `lib/nostr/nip46-relays.ts` (`pairingRelays`, `SignerRelays`), `lib/nostr/nip46-client.ts`, `components/Nostr/hooks/useNip46Connection.ts`, the stored `relays` and `proven` of a connection, `backupAccess` in `lib/nostr/nwc-backup.ts`, `lib/nostr/favorites-sync-failure.ts` and `components/favorites/SharedFavoritesNotice.tsx` (why the sync stopped, and the one action that helps). Only the answer with the secret of the pairing link names the signer, once; after that only its key counts. The pairing link names two relays and one must take an event above 64 KB; a relay without its subscription is not up; the list is published only when the signer signed exactly that list |
| [`docs/favorites-privacy.md`](docs/favorites-privacy.md) | The public/private/off choice, `lib/nostr/favorites-privacy.ts` (`publishPlan`, `seedModeFromWire`), `lib/nostr/favorites-private-half.ts`, `decodePrivateFavorites`, and the encryption of the list. Private to public never takes another app's entries; an unreadable private half is a degraded read, never an empty one |
| [`UPGRADES.md`](UPGRADES.md) | A dependency update or an `npm audit` patch: `package.json` (its `overrides` block: `effect` under the Prisma CLI, `next > postcss`) and `package-lock.json`. Non-major fixes only without Chad; the advisories left open and the majors they need are listed there. After `npm audit fix`, run `npm ci` and the build; after an override, `lib/package-overrides.test.ts` must pass |
| [`docs/secrets-at-rest.md`](docs/secrets-at-rest.md) | `lib/secure-store.ts`, `lib/lightning/wallet-store.ts`, `lib/lightning/bitcoin-connect-loader.ts` (the only import of `@getalby/bitcoin-connect`), `lib/nostr/nip46-app-keys.ts` and the app-key functions of `lib/nostr/nip46-storage.ts`, `ensureBitcoinConnect` and `disconnectWallet` in `components/Lightning/BitcoinConnectProvider.tsx`, `getConnectedNwcUri`, `lib/auth/browser-account.ts` (a sign-out disconnects the wallet; another account that signs in starts with the default settings too; `isStillOurAccount()` stands before each wallet call), a new boost setting or wallet flag in localStorage, any code that keeps a key, a token or a connection string in the browser, and the Android app's backup settings (`android:allowBackup` in `android/app/src/main/AndroidManifest.xml`, `android/app/src/main/res/xml/data_extraction_rules.xml` and `backup_rules.xml`: no app data in a backup or a device transfer). Migrate before bitcoin-connect loads; delete a plain copy only after the encrypted copy reads back; "not loaded" is never "absent". |
| [`docs/lightning-payments.md`](docs/lightning-payments.md) | `lib/lightning/lnurl.ts` (`requestInvoice`), `lib/lightning/bolt11-amount.ts` (`checkInvoiceAmount`), `/api/lightning/lnurl/invoice`, and any code that pays an invoice from a recipient's server. Pay only a `pr` that came through `requestInvoice`; it also decides the comment (`fitComment`: none without a positive `commentAllowed`) |
| [`docs/testing.md`](docs/testing.md) | Any `e2e:*` script or `*.browser-probe.mjs`, `scripts/page-clock.mjs`, `scripts/e2e-standin-signer.ts` and `scripts/e2e-standin-wallet.mjs`: wait for a sign, not for a time; skip the app's own timers with the page clock, then leave 0.4 s of real time before a check that nothing happened. Sound, payments and a wait of the server stay in real time |
| [`docs/content-security-policy.md`](docs/content-security-policy.md) | `lib/csp-policy.js`, the CSP part of `middleware.ts` (both exits, the matcher), the inline `<script>` in `app/layout.tsx` and any new `<script>`, `eval`, worker or connection, the `Content-Security-Policy` rules in `next.config.js`, `CSP_MODE`, `/api/csp-report` and `lib/csp-report.ts`. The policy is ENFORCED with a per-request nonce since 2026-12-15, so every page renders per request; a static page would be blank. |

## Where things are documented

Each is a skill under `.claude/skills/`; invoke it when the work touches its area.

| Skill | Covers |
|---|---|
| `feed-ingestion` | How feeds get in: podping consumer, the `lib/feed-lookup.ts` URL ladder, nightly cron, RSS parsing, adding a music podcast |
| `feed-curation` | How feeds get hidden or removed: `markedDead`, blacklists, dead-feed sweep, admin feed management, orphan cleanup |
| `catalog-display` | What the catalog shows: `albums-fast`, sorting, release date, search, album links, publisher pages, artwork |
| `auth-and-security` | `ADMIN_SECRET`, `SESSION_SECRET`, the SSRF guard, CORS/CSP/response headers, CI |
| `nostr-signer` | NIP-46/55/07 signers, the login modal, post-login flow, the publish queue |
| `favorites` | The favorites data model, polymorphic `feedId`, album-vs-track, the status cache, the Community tab |
| `favorites-cross-app` | The shared kind:10333 list StableKraft seeds and Boost Me Bitch reads |
| `audio-playback` | `AudioContext` playback: end of album, background audio, Android ping-pong, VTS |
| `android-native` | The Capacitor/zapstore APK: foreground service, wake lock, MediaSession, back button |
| `mobile-layout` | Safe-area insets, the player bar reserve, Now Playing, the mobile album page |
| `lightning-boost` | Wallets, NWC backup, BoostBox/Helipad, value splits, AutoBoost, failure triage |
| `downloads` | Offline downloads and manual Offline mode |
| `diagnostics` | Client error reporting and the admin diagnostics panel |
