# Deploy and the production database

Read before you change the REAL database by hand, start a server on it, or restore a backup, and before you push or merge to `main`, set a `NEXT_PUBLIC_*` value, read Railway usage, egress or a bill, or add a database reader that runs on every page load or on a timer (`lib/caches/fingerprinted-cache.ts`, `lib/caches/albums-fast-cache.ts`, `/api/albums`, `/api/albums/[slug]`, `AudioProvider` in `contexts/AudioContext.tsx`).

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "*Reading PRODUCTION* under Commands" is in `CLAUDE.md`.

## The settings of the Railway service

Railway stops reading `railway.toml` and `railway.json` on 2027-01-01, so the file is gone since 2026-12-27 and its values are on the
service itself (dashboard: *StableKraft* → *Settings*). A change there is a change of the live site: Chad's yes first.

| Setting | Value |
| --- | --- |
| Builder | Dockerfile, path `Dockerfile`. No build command and no start command: the Dockerfile has both |
| Health check | `/api/health`, 300 s. **Without it a build that starts but does not answer goes live** |
| Restart | On failure, 10 times (Railway's default, so its API shows nothing for it) |
| Memory limit | 2 GB, one replica (these two were never in the file) |

Nothing in the repo can show that a setting was lost. After a change, read the build log of the next deploy: it names the Dockerfile
and says `Healthcheck succeeded!`.

## A change of the real database by hand

Chad's rule since 2026-12-27. Before a migration, or a script or SQL that changes rows on the real database:

1. **A dry run.** Show Chad what changes and how many rows. Try it on the local copy first (`npm run db:on-copy -- <command>`);
   for a migration, `npm run db:status` through `railway run` lists what is pending.
2. **His yes, for this change.**
3. **A fresh backup, just before it:** `railway postgres pitr backup create --name before-<what> -p <id of the project
   "Postgres"> -e production -s Postgres` (the ids: `railway list --json`; at most 10 manual backups are kept).

Then `railway run --service StableKraft --environment production npm run db:migrate:real`, or the script with `--real-db`.
The app's own work is not meant: the nightly updates, the admin routes that the workflows call, a listener's favorite.

**The lock.** A script that writes calls `assertMayWrite()` (`scripts/real-db-lock.mjs`) after its dry run and before its first
write. An address that is not certainly this machine counts as the real database (`lib/database-target.js`), and then it wants
`--real-db`. `scripts/prisma-db.mjs` puts the same lock on `db:migrate` and `db:studio`, and never lets `db:push`, `db:reset` or
`db:migrate:dev` near it. `npx prisma …` and `psql` do not pass through the lock, and a port forward to the real database looks like this machine: the rule still holds. The 78 old one-time
scripts have no lock and are listed in `scripts/OLD_WRITE_SCRIPTS.md`: do not run them. No workflow runs a script (they call the
live site over HTTP), so the lock stops no job.

## The local copy

- **`npm run dev`, `dev:isolated`, `start:local` and the `db:*` commands use a copy on this machine**
  (`scripts/local-server.mjs`). They set `DATABASE_URL`, which wins over `.env.local`. `npm run dev -- --real-db` is the one
  switch to the real one (its admin routes get a random `ADMIN_SECRET`; put your own before the command to call one). A bare `npx next dev`, `next start` or a `server.js` with a `.env.local` beside it stops
  (`lib/database-guard.ts`). **Production is untouched by all of it:** the Dockerfile runs `next build` and `node server.js`, and
  its container has no `.env.local`, without which the guard does nothing (`lib/database-target.test.ts`).
- **`npm run db:copy`** makes or refreshes it in about 25 s. It reads over the Railway login (`railway ssh`, `pg_dump` inside the
  database service), so no address or password reaches this machine. The dump and the counts come from one read-only snapshot, and
  the copy is taken over only when every table is equal. `-- reset` undoes what tests changed, with no read of the real one.
- **The relays are not a copy.** With a real account signed in, an old copy publishes its old favorites over the real kind:10333
  list, and the live site then takes them over: a removed favorite comes back, and after a `reset` new ones go away. So `npm run dev`
  uses the local relay only, as `dev:isolated` does. `RelayManager.publish` (`lib/nostr/relay.ts`) holds back every event of such a
  build from any other relay, in the browser and on the server; with no `npm run relay` nothing is published. It still READS real
  relays, and a phone signer (NIP-46) is still asked over them. **A throwaway key is the safe way in all of them,** and the only
  way with `-- --real-relays`, the switch to the real ones. A build has its relays in it: for `start:local`, build with
  `NEXT_PUBLIC_NOSTR_RELAYS=ws://127.0.0.1:7777`, else it warns. A phone signer needs a real relay to pair (`--real-relays`).
- **It holds data of real people.** It stays in `~/.local/share/stablekraft-db` (mode 700, out of Time Machine). Never in git, a PR, a
  log, a chat or on another machine; Chad decided on 2026-12-27 that it lives on the Mac mini.
- **Postgres 17 runs only while a command uses it** (127.0.0.1:5447, a password of its own), also when that command was killed
  (`scripts/local-db/keeper.mjs`). Nothing starts at login. It does not run from Wednesday 16:00 to Thursday 01:00 New York time.
- Settings: `STABLEKRAFT_DB_HOME`, `STABLEKRAFT_DB_PORT`, `STABLEKRAFT_PG_BIN`.

## Backups and a restore

- **Two kinds.** Volume backups (daily for 6 days, weekly for 27 days) and point-in-time recovery (about 4 weeks, to the second).
- **A restore into a NEW service leaves the live one alone:** `railway postgres pitr restore --at <time> --new-service-name <name>`.
  The command `… pitr backup restore <id>` and the connector's `restore-service-backup` are **in place**: they swap the live volume.
- **A daily backup in a new service is a trap:** that copy gets the live service's variables, with the write key of the recovery
  archive, and would archive into it. Take the `WAL_ARCHIVE_*` variables out of the staged copy before it starts. The
  point-in-time restore gets read settings only (`WAL_RECOVER_FROM_*`).
- Each restore holds the whole server, so also the other app's database on it. Delete the test service AND its volume by id.
- **Tested once, 2026-12-27:** a point-in-time restore into a new service `restore-test` took 6 minutes. All 19 tables had the
  live row counts, and the checksums of `Feed`, `Track` and `SystemPlaylistTrack` were equal. The service and its volume were deleted
  after it. A daily volume backup was not test-restored.

## Deploy, cost and egress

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
