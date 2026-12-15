# Content-Security-Policy

Read this before you edit `lib/csp-policy.js`, the CSP part of `middleware.ts`, the inline `<script>` in
`app/layout.tsx`, the `Content-Security-Policy` rules in `next.config.js`, `app/api/csp-report/route.ts`,
`lib/csp-report.ts`, or any code that adds a `<script>`, an `eval`, a worker or a new kind of connection.

## What is enforced, and where

Since 2026-12-15 the policy is **enforced**. It was `Content-Security-Policy-Report-Only` from the 2026-08-12
security audit until then. One file, `lib/csp-policy.js` (CommonJS, so `next.config.js` can `require` it),
holds all four policies:

| Response | Policy | Set by |
| --- | --- | --- |
| Every page | `documentCsp(nonce)`: `script-src 'self' 'nonce-…' 'strict-dynamic'`, no `'unsafe-inline'`, no `'unsafe-eval'` | `middleware.ts`, per request |
| `public/*.html` (`STATIC_HTML_PAGES`: clear-cache.html and the other hand-written tools) | `STATIC_HTML_CSP`: `script-src 'self' 'unsafe-inline'`, every other directive as on a page | `next.config.js` |
| The other top-level files of `public/`, and any top-level URL with one of their endings (`STATIC_FILE_EXTENSIONS`) | `STATIC_FILE_CSP`: `script-src 'none'`, no `report-uri` | `next.config.js` |
| `/api/*` | `API_CSP`: `default-src 'none'; frame-ancestors 'none'; sandbox` | `next.config.js` |

`public/sw.js` and `/_next/static` get no policy. Every path gets at most one: `lib/csp.test.ts` runs each
`public/` file and a list of page-like paths through the matcher and the three `next.config.js` sources, with
Next's own path-to-regexp.

## Rules

- **Every page renders per request.** The root layout reads the request headers (`x-nonce`), which makes
  every route dynamic. A page prerendered at build time would carry no nonce, and the policy would refuse all of
  its scripts: a blank page. After a build, the route table must show no `○`, `●` or `◐` page.
- **The middleware puts the policy on the request AND the response, in both exits** (`next()` and the radio
  `rewrite()`). Next finds the nonce in the REQUEST's `Content-Security-Policy` header and adds it to its own
  `<script>` tags; the layout reads `x-nonce` for its inline script. `lib/csp.test.ts` calls the real middleware
  for both exits.
- **A new `<script>` in `app/` or `components/` needs `nonce={nonce}`**, read with
  `(await headers()).get(CSP_NONCE_HEADER)` in a server component. `lib/csp.test.ts` fails on a `<script>` or
  `next/script` without one (JSON data blocks are exempt). Never add `'unsafe-inline'` or `'unsafe-eval'` to
  `script-src`: they turn the policy back into decoration. `next dev` alone gets `'unsafe-eval'`, because
  React's dev build needs it, so **a dev server cannot prove a script change**: run `lib/csp.browser-probe.mjs`
  against a production build.
- **No nonce in `style-src`.** A nonce there makes the browser ignore `'unsafe-inline'`, and every React
  `style={}` attribute and `next/font`'s inline `<style>` would break.
- **`connect-src` stays wide on purpose** (`https: ws: wss:`): NWC relays, LNURL servers, Podcast Index and feed
  hosts are not a list this app knows in advance. It is pinned verbatim in `lib/csp.test.ts`.
- **`worker-src 'self' blob:` stays.** A refused `Worker` constructor does not throw, so a missing directive
  fails silently. `contexts/AudioContext.tsx` asks hls.js for a worker; hls.js 1.6's ESM build (the one webpack
  takes) has no worker bundle and transmuxes on the main thread (measured 2026-12-15: no worker during HLS
  playback), but its UMD build runs in a `blob:` worker. The probe starts a `blob:` worker under the policy.
- **The middleware matcher skips the `public/` files at the TOP LEVEL only** (`[^/]+\\.(?:…)$` and the exact
  `.html` names). A page route can end in anything: before 2026-12-15 the matcher skipped `.*\\.css` and the
  other endings at any depth, so `/album/x.css` rendered the album page with no nonce and no policy. A top-level
  URL with such an ending that is not a file is Next's 404 page, which middleware never saw: `STATIC_FILE_CSP`
  lets no script run there. The matcher is a literal, so it repeats `STATIC_FILE_EXTENSIONS` and
  `STATIC_HTML_PAGES`; a test fails when they differ, or when `public/` gets an `.html` file the list lacks.
- **`public/sw.js` gets no policy on purpose.** A policy on the service worker script applies inside the
  worker (its `importScripts` and every `fetch` it makes). The imported `workbox-*.js` ignore theirs.
- **The `public/*.html` tools use inline `<script>` and `onclick`**, which no nonce can cover, so they get
  `STATIC_HTML_CSP`.
- **On the proxies, `next.config.js`'s `API_CSP` replaces the sandbox that `lib/proxy-safe-response.ts` sets**
  (one header goes out; measured on a production build). `API_CSP` must hold every directive of `SANDBOX_CSP`;
  `lib/csp.test.ts` pins that.

## The emergency exit: `CSP_MODE=report-only`

A plain Railway variable, read per request by the middleware and not baked in at build (measured on a
standalone build: the same build sends either header), so setting it needs no code change and no merge. It sends
the same page policy as `Content-Security-Policy-Report-Only`. Use it if a page white-screens in a browser the
tests did not reach; reports keep arriving at `/api/csp-report` either way. Unset it (or set anything else) to
enforce again. It does not touch the `/api` and `public/*.html` policies.

## What the live data could and could not show

Before enforcement, `/api/admin/diagnostics?days=30` (2026-11-15 to 2026-12-15) held 7 `csp` reports, all
`img-src blocked http://thebearsnare.com` on one album page: a bare-domain image URL that is dead anyway, so no
`http:` was added to `img-src`. That data **could not test `script-src`**: the Report-Only policy allowed
`'unsafe-inline'` and `'unsafe-eval'`, so it could never report them. The production-build probe is the evidence
for scripts. After the deploy, a `csp` report on the diagnostics panel is a refusal a user's browser made, not
one it would have made.

**`frame-src` is not set, so it falls back to `default-src 'self'`**: no third-party iframe loads. nostr-login can
open a hidden iframe for a signer that names an `iframeUrl` (the nsec.app flow), and that flow now fails closed.
The Report-Only data says nobody used it: an iframe refused under that policy would have sent a `frame-src`
report, and 30 days held none. If a signer needs it, add its exact origin to `frame-src`, never `https:`.

## Android (Capacitor): the APK gets no policy

The APK loads `https://stablekraft.app` through Capacitor's `WebViewLocalServer`. For a page navigation,
`handleProxyRequest` fetches the HTML itself, injects the bridge as an inline `<script>` (no nonce), and answers
with `handler.buildDefaultResponseHeaders()`, **not the server's headers** (read in
`node_modules/@capacitor/android/.../WebViewLocalServer.java`, 8.6.2). So the policy never reaches the APK's
pages: it cannot break the APK, and it does not protect it either. **Do not close the gap with a `<meta>` CSP**:
it would refuse the injected bridge script. The iOS Home Screen app is Safari and gets the header.

## Costs of the nonce

Measured on a production build on the Mac mini, 2026-12-15 (origin/main against this change, 40 requests each):

- Server time per page: about 1.5 to 2 ms more (`/`: median 1.4 ms → 3.3 ms). Album and track pages were
  dynamic already and did not change.
- The home page HTML: 5.7 KB → 11.2 KB gzip, `Cache-Control: s-maxage=31536000` with an ETag →
  `private, no-cache, no-store`.
- A client-side link to a page that was static now waits for one server round trip: Next can no longer
  prefetch the whole page. The pages are client shells that load their data from the API anyway.
- No database work moved to request time: none of the 43 pages that were static on origin/main had a
  revalidate time, and none of their `page.tsx` or `layout.tsx` files calls Prisma, `fetch` or
  `generateMetadata` (checked 2026-12-15).

## Tests

- `npx tsx --test lib/csp.test.ts`: every directive, the nonce, `CSP_MODE`, the real middleware (both exits,
  `/api`, a new nonce per request), the matcher and the `next.config.js` sources against every `public/` file
  and a list of page-like paths (one policy each, at most), every `<script>` in `app/` and `components/`,
  `API_CSP` against `SANDBOX_CSP`.
- `npm run e2e:signers` (both legs: nos2x and a `nak bunker`), `npm run e2e:autoboost` and
  `npm run e2e:downloads-boost` run under the policy too. They use `next dev`, so `'unsafe-eval'` is present
  there; the nos2x leg is the one that shows an extension's injected provider still works.
- `lib/csp.browser-probe.mjs` (its header has the setup): against a production standalone build on a LOCAL
  database, 15 pages (policy, every `<script>` carries the nonce, the app's scripts run, no violation), two
  controls (an injected inline script without the nonce is refused and reported; one with the nonce runs, its
  `eval` is refused and reported, and a `blob:` worker starts), the wallet picker with an NWC connect to a fake
  relay, nostr-login's lazy load, a WAV and an HLS stream playing, a reload under the service worker, the offline
  fallback with the service worker offline too, the radio subdomain, and clear-cache.html's buttons. It counts
  `securitypolicyviolation` events and POSTs to `/api/csp-report`, never console text.
- WebKit (Playwright webkit-2104) and Firefox 162 ran a shorter set on 2026-12-15: 8 pages, both controls and
  the wallet connect, all passed (service workers off, no media played).
- Not tested: Safari on a real iPhone (the Home Screen app), a real Android phone, the APK (see above), a real
  wallet.
