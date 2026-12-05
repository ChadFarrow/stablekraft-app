# Deploy and the production database

Read before you push or merge to `main`, set a `NEXT_PUBLIC_*` value, read Railway usage, egress or a bill, or add a database reader that runs on every page load or on a timer (`lib/caches/fingerprinted-cache.ts`, `lib/caches/albums-fast-cache.ts`, `/api/albums`, `/api/albums/[slug]`, `AudioProvider` in `contexts/AudioContext.tsx`).

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "*Reading PRODUCTION* under Commands" is in `CLAUDE.md`.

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
