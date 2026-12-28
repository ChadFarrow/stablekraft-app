# Route responses: gzip and the Next pin

Read before you return JSON from a route handler, edit `lib/compressed-json.ts`, `lib/forwarded-framing.ts` or `lib/proxy-safe-response.ts`, change `compress` in `next.config.js`, stream a fetched body from a route, return a body that this app did not write (a fetched feed, a proxied image or audio file, text from the query string), or move the `next` version in `package.json`.

Moved word for word from the *Cross-cutting invariants* of `CLAUDE.md` on 2026-12-05. An "above", "below" or "this file" here can name a paragraph that is now in `CLAUDE.md` or in another doc; the table in `CLAUDE.md` names every doc.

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
  production build caught it (2026-11-22). 15.5.31 still drops them (read in its `send-response.js`, 2026-12-28), so the
  `npm audit` advice "update next to 15.5.31" does not apply here. The last test in `lib/compressed-json.test.ts` drives Next's real
  `sendResponse` over a socket and fails on any Next that strips the header — do not "fix" that test by loosening it.
  It also drops `Content-Length` from `/api/proxy-audio`, so every 206 goes out chunked: test Safari audio before
  moving. Moving past 15.5.28 means replacing route-level gzip first (Next's own `compress` skips route handlers,
  above), and that is Chad's call because the alternative is raw JSON egress. The advisory 15.5.29 fixes is the
  proxies copying an upstream `Content-Length` beside a body `fetch()` decoded; `lib/forwarded-framing.ts` closes it
  in our two proxies, and its test fails if a route streams a fetched body without it → `auth-and-security`.
- **The page sits in a keyed Fragment.** `app/layout.tsx` renders `<Fragment key="page">{children}</Fragment>`,
  never `{children}` as a direct child of its `<main>`. Without it about one cold load in six of the live site gave
  React error #418 (`args[]=HTML`), on any route: React threw the server's HTML away and drew the page again
  (2026-12-26). The page's data names the script file of `app/error.tsx`, so React holds the page back until that file
  is there. When it lands in the few ms between two steps, React begins the page's PARENT again, and the React inside
  Next 15.5 does not move a host element's place in the HTML back, so `<main>` looked for itself among its own
  children. A Fragment has no place in the HTML and can start again. The key is needed: the same build with
  `<Fragment>` and no key still failed. A new `error.tsx` in a nested segment needs the same in the layout above it.
  A normal load shows the fault only now and then, and a fast local server never (0 of 72 loads), so
  `npm run e2e:hydration` holds that file back to each step of React. Found first in Boost Me Bitch (its PR #1079).
- **A body this app did not write never goes out under a type this app did not choose, and never without the
  sandbox.** `/api/fetch-rss`, `/api/podcastindex`, `/api/proxy-image`, `/api/proxy-audio` and
  `/api/placeholder-image` serve fetched or caller-supplied content from this origin, so each wraps its whole
  `GET` in `lib/proxy-safe-response.ts`: `Content-Security-Policy: sandbox; default-src 'none'` (on the wire,
  `next.config.js`'s stricter `/api` policy replaces it: `docs/content-security-policy.md`) and `nosniff` on
  every answer (errors and cache hits too), and `Content-Disposition: attachment` on the feed routes and the SVG.
  Feeds go out as `text/plain; charset=utf-8` (every caller reads `.text()` and parses the string). The proxies
  answer with a type from a fixed list (`safeImageContentType` sniffs the bytes first; `safeAudioContentType` gives
  one bare essence), never the upstream string: a check such as `startsWith('image/')` passes a header that names
  a second type after a comma, and a browser uses the last one. Query text that goes into markup is escaped.
  `/api/fetch-rss` also refuses a navigation (`Sec-Fetch-Mode: navigate`): only code reads it. Set `nosniff` in the
  route even though `next.config.js` sends it: a route test calls `GET()` and never sees config headers. Pins:
  `lib/proxy-safe-routes.test.ts` (each route end to end) and `lib/proxy-safe-response.test.ts` → `auth-and-security`.
