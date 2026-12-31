# Server relay sockets: `ws`, Node 24 and a sweep that reached nobody

Read before you edit `lib/nostr/relay-address.ts` (which relay the server may open), `lib/nostr/server-client.ts` (`connectServerNostrClient()`), `lib/nostr/node-websocket.ts` (`installNodeWebSocket()`), `lib/nostr/community-favorites.ts` or `/api/nostr/global-favorites`, add a route under `app/api` that opens a relay, or change the `ws` dependency, `serverExternalPackages` in `next.config.js`, the Node version in the `Dockerfile` or `nostr-tools`.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

Note: "This file used to say" names `CLAUDE.md`. "The six routes above" are in the first bullet of this doc. "Same exit as an unreadable private half" names `docs/favorites-privacy.md`.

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
- **One rule says which relay the server may open: `lib/nostr/relay-address.ts`** (2026-12-31). The addresses come from
  a request, a profile, a NIP-05 file or a saved list, so they get the host check that an outbound fetch has: `wss:`
  only, a public host name (no IP address, no single label, no `.onion`), and no private address in the DNS answer.
  - **The socket itself asks the rule** (`SafeWebSocket` in `node-websocket.ts`), because every relay socket of the
    server goes through it: a new route or a new sweep has the rule without doing anything. Its `lookup` hands the
    checked addresses to the connection, so there is no second DNS question whose answer nobody checked. A relay that is
    not open after 10 s is closed (a timer: `handshakeTimeout` of `ws` counts silence only).
  - **A refused relay is left out, and the others still work.** The constructor throws, and nostr-tools counts that as a
    relay that did not connect. `usableRelays()` cleans a list before it is stored or opened: texts only, each once, 50
    at most. A NIP-05 file is free text from another host: before this, one entry that was not a text ended the sign-in
    with a 500, because Prisma refused the row. The rule refuses 8 of 160 saved entries (the copy of 2026-12-27), and no
    account loses its whole list.
  - **A route gives `publish()` no `relays` of its own**: `client.publish` connects to that list again, past the limit.
    The client keeps the usable list. `server-client.test.ts` fails on a route that does.
  - **A relay on this machine opens only when `NEXT_PUBLIC_NOSTR_RELAYS` names exactly that one** (scheme, host, port),
    with no public relay beside it. A test that starts its own relay sets the variable.
- **What a relay sends has a limit, in the socket too** (`node-websocket.ts`, 2026-12-31): 1 MiB for one message, and
  for one connection 256 KiB (`RELAY_BYTES`) or, for the favorites and profiles of all users, 3 MiB
  (`COMMUNITY_RELAY_BYTES`, set with `relayBytes.run()`). We send 256 KiB in one message at most. Over a limit that connection ends at once and the log says `[server-nostr] closed <host>: …`.
  - **Each connection has its own share, and there is no common one.** So a read takes in the share times its relays at
    most, and one relay cannot use up what the others need. The first form had one limit for all relays of a read:
    relays that send much would have closed the good ones too, and left the community page empty.
  - **It counts bytes on the socket, not messages**: pings, unfinished messages and what comes after our own close count
    too. The count starts on `open`: a `data` listener that is there before the one of `ws` takes the first bytes away.
  - **Every error ends the connection**, and a relay that does not answer our close is gone after 2 s. `ws` alone reads
    on for up to 30 s in both cases. When the relay ends its side, ours ends too: `ws` waits there with no timer.
  - A message in very many parts, or in very small pieces, ends the connection (`maxFragments`, `maxBufferedChunks`):
    each piece costs memory of its own.
  - **Measured, not guessed** (the copy of 2026-12-27 and the live sweep): the largest favorites list is 35 KB as a
    kind:10333 event (379 entries), the longest feed as one list 65 KB, the largest list that the app can write 120 KB
    (`PRIVATE_PLAINTEXT_MAX`). The sweep read up to 1,808 events of about 0.7 KB on 2026-12-31: 1.3 MB, if one relay has
    them all. When the community is twice as large, look at the log and measure again.
  - **No compression** (`perMessageDeflate: false`), so the size on the wire is the size of the message.
- **A route that opens relays does it inside `withRelayLimit()`** (`server-client.ts`, 2026-12-31): 60 requests a minute from
  one address and 6 open at the same time, all these routes together, then a 429 → `docs/backend-guards.md`.
  `server-client.test.ts` fails on a route without it. Each wait inside it needs an end of its own (a `setTimeout`, not only
  `AbortSignal.timeout`): work that never ends keeps the visitor's place until a restart.
- **It reads its body with `relayRequestBody()`**, never `request.json()`: a 413 past 256 KiB (`RELAY_BYTES`, what we send
  to a relay), before the parse. An event goes to each relay as a copy of its own, so the limit in the socket acts too late
  for a large one. The same test fails on a route that reads its body itself.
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
- **A boost or share note goes to `noteRelays()` (`lib/nostr/relay.ts`), not to `getDefaultRelays()`** (2026-12-19):
  the four default relays of all of Chad's apps, Chad's own relay, and then the signer's own relays (last, so the
  limit of 50 cuts only the end of a very long own list). Before that, a listener with a relay list sent the note only
  there, and no other app could find it. The two lists stay apart: the app keeps the favorites list and the wallet
  backup on `getDefaultRelays()` and reads them back. Fountain answers `CLOSED` for those kinds, which
  `readReplaceableEvent` counts as silent: 2 s more per read, and an empty list that is never trusted. And a relay
  that leaves that list keeps an old public favorites list that a later Private or Remove no longer reaches.
