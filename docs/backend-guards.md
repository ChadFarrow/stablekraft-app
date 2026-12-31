# Who may use this backend: the four guards and the shell gate

Read before you edit `lib/proxy-host-allowlist.ts` (`checkProxyTarget`), `lib/cors.ts`, `lib/rate-limit.ts`, `lib/rate-limit-guard.ts` (`enforceRateLimit`), `lib/native-app-identity.ts`, `components/ForeignShellGate.tsx`, `capacitor.config.ts`, `lib/admin-route-policy.ts` (`isForceRefresh()`) or `middleware.ts`, add a route or a query-param gate, or flip `NEXT_PUBLIC_FOREIGN_SHELL_GATE`, `PROXY_HOST_MODE`, `CORS_MODE` or `RATE_LIMIT_MODE`.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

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
- **A gate and the handler it guards must read the same input through the SAME function.** The admin gate asked
  `get('refresh') === 'true'` while the playlist handler asked `has('refresh')`, so `?refresh=1` skipped the gate
  and still rebuilt the playlist from an anonymous GET (#268). Both now call `isForceRefresh()`, and a test fails
  if a refresh-gated route reads `refresh` any other way. Adding a query-param gate means one shared predicate,
  never a second expression of it → `auth-and-security`.
- **An open GET only reads.** The admin gate covers the write methods of a path and lets GET through, so a
  write in a GET runs for every caller, unless the gate covers that GET too (`isForceRefresh()` above, the
  `refresh=true` GETs). `GET /api/music-tracks/database` created rows from a caller's feed URL
  until #344, and `GET /api/music-tracks` saved a Feed row and one Track row per extracted segment until
  2026-12-10 (131 such rows sit under the ITDV feed, all from 2026-09-14). The write lived in a helper that the
  GET called, so a check of the GET body alone misses it: `music-tracks-route-get.test.ts` checks the whole route
  file, `database-route-get.test.ts` the GET handler → `auth-and-security`.
- **`/api/lightning/lnurl/invoice` has a per-IP ceiling of 60 a minute** (2026-12-09), through `enforceRateLimit`
  like the other costly routes, so it follows `RATE_LIMIT_MODE` (log until Chad flips it). The size comes from the
  fan-out: one boost asks for one invoice per recipient paid over LNURL, and AutoBoost sends one burst per track.
  Production peaked at 5 a minute from one address (Railway HTTP logs, 2026-11-13 to 2026-12-09). Pinned by
  `lib/lnurl-invoice-rate-limit.test.ts` → `auth-and-security`.
- **The routes that open relays share two limits per IP, and they REFUSE also in log mode** (2026-12-31;
  `withRelayLimit` in `lib/nostr/server-client.ts`, for `auth/me`, `auth/nip05-login`, `profile/update`, `follow`,
  `share`, `boost` and a `global-favorites` that has to ask the relays): 60 requests a minute, and 6 open at the same
  time. One request is a connection to each relay of a list, for some seconds, so this is not left to the switch, as
  `/api/fetch-rss` is not. Counted in a browser with 200 saved albums and 1,200 saved songs: a page load sends one such
  request at most (`auth/me`, only for an account with no name), the Community tab one, and only when nothing is cached; a
  boost, a follow and a sign-in are one each. The size of the library changes nothing. On its first day it refused by edge
  node and not by visitor (next bullet), and was log only until that was right. Pinned by
  `lib/nostr/relay-limits.test.ts`.
- **A limit per caller counts on `clientIp()`: `x-real-ip`, which Railway's edge writes** (2026-12-31). Until then it was
  the last entry of `x-forwarded-for`, "correct for one trusted hop". On the live site that chain is `<caller>, <edge
  node>`, so the last entry is the node: callers on one node shared a count, and one caller had a count on each node. Unit
  tests and localhost were green, because there the test writes the chain. **After a change of `clientIp`, or of what
  stands in front of the app, measure on the live site:** more than one count's worth of quick GETs from one address give one
  count over all nodes (the answer's `x-hikari-trace` names the node), and an own `X-Real-IP` or `X-Forwarded-For` in the
  request gives no new one. The `[rate-limit]` log line shows the address and the chain. Measured so on 2026-12-31 with
  three nodes: 180 requests, one count.
