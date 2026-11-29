# Stablekraft App

Next.js 15 music app for Podcasting 2.0 — RSS feeds, V4V/Lightning payments, Nostr, musicL playlists.

**Most of what was in this file now lives in project skills** (`.claude/skills/*/SKILL.md`), loaded on demand
rather than on every turn. See *Where things are documented* below. The detail is unchanged — it moved, verbatim.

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
npm run dev          # Start dev server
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
npx tsx --test lib/*.test.ts lib/*/*.test.ts        # everything (also `npm run test:all`)

# Testing a WRITE. There is no preview environment, so a local relay is the only
# place a publish can be exercised without writing the real event under the real key.
npm run relay                    # ws://127.0.0.1:7777, in-memory, replaceable-event semantics
npm run seed:relay -- <npub>     # copies the real kind:10333 in — read-only against production
npm run dev:isolated -- -p 3001  # dev, publishing ONLY to the local relay
npm run e2e:favorites            # the whole loop on a throwaway key, with real NIP-44
npm run e2e:signers              # the same loop in a real browser through REAL signers (nos2x, nak bunker),
                                 # public and private, on a LOCAL database — starts and stops everything itself
npm run e2e:block                # <podcast:block> in a real browser: refuse, hide on refresh, manual hide survives
                                 # an unblock — LOCAL database and feed server, starts and stops everything itself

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
`test:blob-cache` and `next lint --max-warnings 38 --no-cache`. About 20 s. On macOS it blocks outbound traffic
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
approver's escalate list covers this repo's deploy config — `Dockerfile`, `railway.toml`, `next.config.js`,
`.github/workflows/`, `ecosystem.config.js`, `capacitor.config.ts`, `zapstore.yaml` (the route flags the first four
as `deploy`; the rest come through the security route below). A `schema` flag means Chad runs `db:migrate` against
production BEFORE the merge, because Railway runs no migration (issue #122). A `NEXT_PUBLIC_*` value bakes in at
build time. Every new playlist edits `refresh-playlists.yml` (the nightly list) and adds a page, so a playlist PR
gets the `deploy` flag and goes to `ui-batch`: Chad decides it.

`route.mjs` reads this block from `main` only, on top of vibe-kit's path-word defaults. Those already send every
path with a word such as `api`, `feed`, `rss`, `fetch`, `proxy`, `nostr`, `signer`, `auth`, `session`, `lightning`,
`boost`, `wallet`, `nwc`, `split`, `podping`, `env` or `middleware` to reviewer-security — so `app/api/**` (the four
public podping endpoints too), `lib/nostr/**`, `lib/auth/**`, `lib/lightning/**`, `lib/feeds/**`,
`lib/podcast-index-api.ts`, `lib/safe-fetch.ts`, `lib/feed-fetch.ts`, `lib/proxy-host-allowlist.ts`, `lib/cors.ts`,
`components/Lightning/**`, `components/Nostr/**`, `middleware.ts`, `next.config.js`, `Dockerfile`, `railway.toml`,
`package.json`, `.env.example` and `.github/workflows/` — and every `.tsx`, `.css` and image outside `api/` and
`scripts/` to ui and ux. The block adds what those words miss: the SSRF guard and the external host lists, the admin
gate's policy, the guards and switches, favorites that end up on the published Nostr list, money in `AudioContext`
and the boost amounts in settings, the `BoostButton` call sites (each passes the splits, `remoteFeedGuid` and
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
    "lib/client-log.ts", "lib/monitoring.ts", "lib/prisma.ts",
    "lib/favorite*.ts", "lib/favorites/**", "lib/catalog/album-shape.ts",
    "lib/music-track-parser.ts", "lib/music-track-parser/**", "lib/playlist/**", "lib/playlist-*.ts",
    "lib/album-import.ts", "lib/publisher-*.ts", "lib/data-service.ts",
    "contexts/AudioContext.tsx", "contexts/BatchedFavoritesContext.tsx", "hooks/useAutoSyncFavorites.ts",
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
  the symptom was "couldn't reach the relays" from a relay that was answering on the same URL.
- **`dev:isolated` does NOT isolate the database.** `.env.local` still points it at Railway
  production, deliberately, because testing a mode switch needs real favorites to move. The reconcile
  can only ADD, but a heart you tap is a real favorite — snapshot with `scripts/backup-favorites.ts`
  first, or override `DATABASE_URL` from `.env` on the command line. Never edit `.env.local`.
  `npm run e2e:signers` does the override itself and refuses a database that is not on loopback.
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
  runtime, run the real thing: `npm run build`, copy `.env.local` into `.next/standalone/`, then
  `cd .next/standalone && PORT=3009 NODE_ENV=production node server.js` — on a local Node 24 that is the shape
  production has (`node:24-alpine`). Add `NODE_OPTIONS=--no-experimental-websocket` to also prove a relay path does
  not lean on the `WebSocket` global, which is how the missing install in six routes was confirmed. Read the
  server log, not just the response body: the first version of that fix returned correct JSON while throwing
  uncaught exceptions behind it. Delete the copied `.env.local` afterwards.
  **That server is attached to the PRODUCTION database.** The copied `.env.local` points at production, and
  `checkAdminAuth` fails OPEN when `ADMIN_SECRET` is unset — so every admin-gated route runs for real. On 2026-09-19,
  when `.env.local` had no `ADMIN_SECRET`, a test meant to prove `?refresh=true` returns 401 got 200 and rebuilt the
  `iam` playlist's `SystemPlaylistTrack` rows on production. `.env.local` now carries a local throwaway secret, so
  the gate is on — but still start the server with one of its own: a value on the command line beats the copied
  file (`@next/env` never overwrites a variable already set), and it covers a copy that lacks one:
  `ADMIN_SECRET=$(openssl rand -hex 24) PORT=3009 …`. With `NEXT_DIST_DIR=.next-build` the server is in
  `.next-build/standalone/`.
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
- Podcast Index API for all feed lookups and resolution (never fetch directly from Wavlake — use PI API)
- Nostr for auth, Lightning (Alby/WebLN) for payments


Two repos: **musicL-playlist-updater** generates playlist XML feeds; **stablekraft-app** (this one) consumes them.

## Cross-cutting invariants

These span several subsystems, so they stay here rather than in any one skill. The skill named at the end of each
line holds the full story.

- **`git push origin main` IS the production deploy.** There is no preview environment. `NEXT_PUBLIC_*` bakes at
  build time, so set it *before* the deploy that should use it. There WAS one, unnoticed: a `test` environment
  (a 2026-04-23 deploy of a feature branch, `test.stablekraft.app`, plus its own Postgres) ran for five months,
  served ~0.1 GB, and was ~42% of the project's memory bill. Deleted 2026-09-19. An environment is billed 24/7
  whether or not anyone uses it.
- **The production database is a SEPARATE Railway project ("Postgres"), reached over the public TCP proxy, and
  that is a decision, not an accident to fix.** Private networking does not cross projects, so every query result
  is billed as egress on that project — ~65 GB (~$3.25) for Aug 19 → Sep 19 2026, more than the app's own egress,
  and invisible on the StableKraft card. A move into this project was prepared and **declined on 2026-09-19**: the
  saving did not justify touching a working production database. Do not re-propose it. To cut that traffic, change
  what the app READS — it pulled 1–4 GB/day from a 129 MB database, mostly `albums-fast` re-reading the whole
  catalog (~20 MB: Prisma's per-feed `take` is applied AFTER the read) every 15 minutes although the rows had
  changed in ~3% of those windows. It now re-reads only when a Postgres-side md5 of the rows changes
  (`lib/caches/fingerprinted-cache.ts`); count its `[albums-fast-cache] … rebuilt` warnings to see how often
  that is. **That was not most of it.** The week after (Sep 19 → 26) rebuilds fell to ~3 a day, yet the database
  still sent ~2.3 GB/day, and the HTTP logs put 99% of it on two uncached readers: a `/api/albums/[slug]` that
  matched nothing read every active feed with all its tracks (33 MB per miss; 368 misses, mostly crawlers on bad
  `/album/` URLs that the page's own metadata and Open Graph fetches then asked again), and `/api/albums`
  (4.8 MB per call, sent on every page load by `AudioProvider` — on demand, at the first shuffle, since 2026-11-01)
  — issue #272. Attribute egress per route before
  fixing a reader; see *Reading PRODUCTION* under Commands. The public proxy is also why
  `railway run --service StableKraft` works from a laptop: the app's `DATABASE_URL` is the public URL, so any future move to `*.railway.internal` breaks every documented
  `railway run` command.
- **Railway does not run migrations on deploy.** The Dockerfile has no `prisma migrate deploy`, so after merging a
  migration run `railway run --service StableKraft --environment production npm run db:migrate` **before** the code
  that reads the new column goes live — otherwise every query selecting it 500s (issue #122).
- **Every server relay socket must bring its own WebSocket, and there are TWO paths that open one.** The Community
  sweep (`/api/nostr/global-favorites`, `lib/nostr/community-favorites.ts`) and every `NostrClient` a route builds —
  the boost note (the ONLY place one is published), `/auth/me`, NIP-05 login, share, follow, profile update — which
  must come from `connectServerNostrClient()` (`lib/nostr/server-client.ts`). This file used to say the sweep was
  the only one; the other six routes built clients directly and never installed a WebSocket, so on Node 20 a boost
  note could reach a relay only if the sweep had already patched `nostr-tools` in that process — and a failure
  logged nothing (found in code 2026-09-26). `server-client.test.ts` now fails if anything under `app/api` opens a
  relay another way. Production now runs `node:24-alpine`, whose `WebSocket` global is **undici's**; under the
  Node 22 image before it, that global recursed with nostr-tools on a failed connect (below), and under Node 20
  there was no global at all without `--experimental-websocket`. Next polyfills neither case. So both paths run on
  `ws`, installed by `installNodeWebSocket()` before any socket is opened — which is why `ws` is a **production** dependency and why
  `next.config.js` sets `serverExternalPackages: ['ws']`. Do not drop either: webpack inlines `ws`, its native
  helpers do not survive the bundle, and every frame then throws `TypeError: b.mask is not a function` as an
  `uncaughtException`. Marking it external is also what traces it into `.next/standalone/node_modules` →
  `favorites`, `nostr-signer`.
- **A relay sweep that reached nobody looks EXACTLY like one that found nothing.** `querySync` swallows a connect
  failure inside nostr-tools and resolves to `[]`, so a per-filter `catch` never fires and **nothing is logged** —
  the route answered `success: true`, `status: 'empty'`, zero people, in silence. Connectivity is a separate
  question from emptiness and has to be asked separately: `pool.listConnectionStatus()`, and zero reached is an
  **error**, never an empty result. Same exit as an unreadable private half → `favorites`.
- **Production runs Node 24, and every server relay socket stays on `ws` — which is what made Node 22 safe.**
  Node 22's undici re-fires `error` from inside `close()` on a socket that already failed, and `nostr-tools` >=
  2.25.2 calls `this.ws?.close?.()` from its own `onerror`, so the two recurse until `RangeError: Maximum call
  stack size exceeded`. Browsers make that `close()` a no-op, so only Node is affected. `ws` avoids it entirely.
  The move from Node 20 (end-of-life 2026-04-30) waited until the six routes above were on `ws` too;
  `server-client.test.ts` fails if a route opens a relay on anything else. #289 moved production to Node 24
  (2026-10-23) for the October 2026 security release. Measured 2026-10-24 against a closed port, an HTTP 404 and a
  DNS failure: Node 22.16.0 (undici 6.21.2) recurses, on the bare global and through nostr-tools; Node 24.22.1
  (undici 7.30.1) fires one `error` and one `close` and stops. That is no reason to drop `ws` — nostr-tools still
  calls `close()` from `onerror`, so the fix lives in whichever undici the runtime ships, and `ws` is what makes
  every server socket behave the same on any Node. Node 24 is end-of-life 2028-04-30 → `nostr-signer`.
- **Four guards decide who may use this backend, each behind its own switch, and three ship in LOG mode.**
  `NEXT_PUBLIC_FOREIGN_SHELL_GATE` (defaults to `block`), `PROXY_HOST_MODE`, `CORS_MODE` and
  `RATE_LIMIT_MODE` (all default to `log`). A log-mode guard must be **indistinguishable from before**, and
  the way that breaks is latency, not responses: `checkProxyTarget` consults the catalog in log mode too —
  it has to, to report what it *would* have refused — so a blocking cache there made every proxy request pay
  for a refresh in the mode that is meant to change nothing. Adding a route means asking which of the four
  applies: a costly route wants `enforceRateLimit`, a catalog JSON route wants `corsHeaders()`. The
  `NEXT_PUBLIC_*` pair bakes in at BUILD time; the other three are plain server variables and need no
  rebuild. Flip them **one at a time**, reading each guard's own log prefix in between → `auth-and-security`.
- **The Android APK is a WebView pointed at production, so a fork can serve itself off this instance.**
  `capacitor.config.ts` sets `server.url` and there is no `output: 'export'`. The gate keys on the Android
  `applicationId`, which a fork cannot keep, and it is **inert on any host but ours** — a fork that
  self-hosts is meant to work, and does. Every uncertain branch ALLOWS: not native, no Capacitor, no
  `@capacitor/app`, a rejected or hanging `getInfo()`. Checked 2026-09-06 against the installed
  `app.unstablekraft`: it runs a complete backend of its own and `stablekraft.app` appears **nowhere** in
  its APK, so the gate is deterrence against a one-line change, not a live rescue → `auth-and-security`.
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
  uncapped `text()` until 2026-11-24. `fetchFeed` is `safeFetch` (every redirect hop re-checked) plus a DNS check on
  every hop — a public name that resolves to a private address (`127.0.0.1.nip.io`) is refused, and so is one that
  does not resolve — plus ONE deadline over the lookups, the hops and the body (`safeFetch`'s own timer stops at the
  headers) and a 12 MiB body cap. A refusal throws `FeedFetchError`, as a network failure makes `fetch` throw, so a
  swap is one line. `isSafePublicUrl` and the DNS check share one address list (`isPrivateIp`), which since the same
  day also refuses `[::ffff:7f00:1]`, `[::]`, `0/8`, `100.64/10` and `localhost.` for every route that uses the
  guard. It does not pin the checked address, so DNS rebinding still passes. About 25 older bare feed
  fetches remain, nearly all behind the admin gate — the list is in the PR that added `fetchFeed`. `next dev` honours
  `FEED_FETCH_ALLOW_LOOPBACK=1` (set by `npm run e2e:block`) for a loopback literal only; production never does →
  `auth-and-security`.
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
- **`isSafePublicUrl()` returns `{ ok, ... }`, not a boolean.** `if (!isSafePublicUrl(u))` negates an object, is
  always `false`, and silently turns the SSRF guard into dead code — and `tsc --noEmit` stays clean. Always
  `const c = isSafePublicUrl(u); if (!c.ok)`. Verify empirically, never by reading it → `auth-and-security`.
- **A gate and the handler it guards must read the same input through the SAME function.** The admin gate asked
  `get('refresh') === 'true'` while the playlist handler asked `has('refresh')`, so `?refresh=1` skipped the gate
  and still rebuilt the playlist from an anonymous GET (#268). Both now call `isForceRefresh()`, and a test fails
  if a refresh-gated route reads `refresh` any other way. Adding a query-param gate means one shared predicate,
  never a second expression of it → `auth-and-security`.
- **User identity is the signed session cookie, never a request header.** `requireUser(request)` is the only way a
  route learns who is calling; `grep -rn "x-nostr-user-id" app/api` must stay empty → `auth-and-security`.
- **`Feed.image` / `Track.image` may carry OUR version, `?skv=<8 letters>`, which the feed never wrote.** An artist
  can replace a cover at the same URL and podping from anywhere, so the podping refresh asks the image host and puts
  its answer in the URL — the only thing every cache (proxy, `/_next/image`, browsers, offline) keys on. Compare a
  stored image with a feed's only after `stripImageVersion`, and a new path that overwrites an existing image must
  call `preserveImageVersion` or it strips the version every run → `feed-ingestion`.
- **Bump `API_VERSION` in `app/page.tsx`** whenever the `/api/albums-fast` response shape changes, or clients keep
  serving field-missing data out of localStorage indefinitely → `catalog-display`.
- **`compress: true` does NOT compress route handlers — return large JSON with `compressedJson()`.** Next copies a
  route's headers with `res.appendHeader()`, which makes `Content-Type` an array, and the compression middleware
  then calls it "not compressible". Pages, JS and CSS are gzipped; every `/api/*` JSON body went out raw — 645 KB
  for `albums-fast` (62 KB gzipped) and 1–10 MB per full playlist, most of this app's billed egress. There is no
  CDN in front of Railway, so `s-maxage` saves nothing. `lib/compressed-json.ts` gzips when the caller accepts it;
  use it for any success body over a few KB. Check with `curl -D - -o /dev/null -H 'Accept-Encoding: gzip'`, never
  a bare `curl`, which asks for no encoding and so always gets the raw body.
- **Next is pinned to exactly `15.5.28`, because 15.5.29 breaks `compressedJson()` in every browser.** 15.5.29's
  `sendResponse` drops `content-encoding`, `content-length` and `transfer-encoding` from every route response (its
  fix for GHSA-pc58-hwjq-p385), so the gzipped body goes out with no `Content-Encoding` and the catalog, album page,
  search and every playlist read gzip bytes as JSON. A green build, typecheck and unit run all missed it; a
  production build caught it (2026-11-22). The last test in `lib/compressed-json.test.ts` drives Next's real
  `sendResponse` over a socket and fails on any Next that strips the header — do not "fix" that test by loosening it.
  It also drops `Content-Length` from `/api/proxy-audio`, so every 206 goes out chunked: test Safari audio before
  moving. Moving past 15.5.28 means replacing route-level gzip first (Next's own `compress` skips route handlers,
  above), and that is Chad's call because the alternative is raw JSON egress. The advisory 15.5.29 fixes is the
  proxies copying an upstream `Content-Length` beside a body `fetch()` decoded; `lib/forwarded-framing.ts` closes it
  in our two proxies, and its test fails if a route streams a fetched body without it → `auth-and-security`.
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
- **`Feed.type` is this app's classification; `Feed.medium` is what the feed declared.** They are not
  interchangeable and the difference is load-bearing. `type` defaults to `"album"`, so it always has a value and
  that value is often a guess; `medium` is NULL until a feed actually says, and **nothing may default it**. Only
  `medium` goes on the cross-app favorites list, where a guess is sticky and no other app will correct it. Use
  `type` for local behaviour, `medium` for anything published or shown as fact → `favorites-cross-app`,
  `feed-ingestion`.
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
- **Favorites bugs are verified against the relay and the database, never the UI.** The heart clearing, the row
  being gone, and the entry leaving the list are three different facts, and on 2026-08-13 they disagreed three
  times in a row — a removed favorite still sitting in Postgres, then one deleted and silently re-created two
  minutes later while the published event never moved. Read the event with
  `npx tsx lib/nostr/favorites.relay-probe.ts` and the rows with `railway run`, and compare `createdAt` before
  believing anything changed → `favorites-cross-app`.
- **Verify UI changes by measuring, not eyeballing** — puppeteer-core against the real component, asserting all
  four edges. Several bugs here survived a sweep that only checked one → `mobile-layout`.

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
