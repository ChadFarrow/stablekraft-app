'use strict';

/**
 * The Content-Security-Policy of this app, in one place. See docs/content-security-policy.md.
 *
 * CommonJS on purpose: next.config.js (plain Node, no TypeScript) sets the static policies,
 * and middleware.ts sets the per-request page policy. Both read this file, so the two can
 * never drift. lib/csp.test.ts pins every directive below.
 *
 * Four policies:
 *  - documentCsp(nonce): every page. Enforced. Scripts run only with the request's nonce
 *    ('strict-dynamic' lets a nonced script load the chunks it needs). No 'unsafe-inline'
 *    and no 'unsafe-eval' for scripts; `next dev` alone adds 'unsafe-eval' (React's dev
 *    build and webpack's eval source maps need it).
 *  - STATIC_HTML_CSP: the hand-written tools in public/*.html. Next never serves them
 *    through a page, so they cannot carry a nonce, and they use inline <script> and onclick.
 *  - STATIC_FILE_CSP: the other top-level files of public/ (images, scripts, data), and a
 *    URL that only looks like one: see STATIC_FILE_EXTENSIONS.
 *  - API_CSP: every /api response. No route there returns a page; if a browser ever
 *    renders one, it runs nothing.
 */

/** Middleware passes the nonce to the root layout in this request header. */
const CSP_NONCE_HEADER = 'x-nonce';

/**
 * Copied verbatim from the Report-Only policy that shipped before enforcement, which
 * copied it from the policy before that, so no relay, wallet or feed socket changes.
 * Bare `https:`, `ws:` and `wss:` are deliberate: NWC relays, LNURL servers, Podcast
 * Index and feed hosts are not a list this app knows in advance.
 */
const CONNECT_SRC =
  "connect-src 'self' https: ws: wss: wss://localrelay.link:28443 wss://relay.nsec.app wss://nos.lol wss://relay.snort.social wss://nostr.oxtr.dev wss://relay.primal.net wss://theforest.nostr1.com wss://relay.damus.io";

/** The directives every page policy shares, in order, except script-src. */
function commonDirectives() {
  return [
    "default-src 'self'",
    // No nonce here: a nonce in style-src makes the browser ignore 'unsafe-inline', and
    // React's style={} attributes and next/font's inline <style> would break.
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com data:",
    "img-src 'self' data: blob: https:",
    "media-src 'self' blob: https:",
    // NOT redundant with default-src, which would refuse a blob: worker, and a refused Worker
    // constructor does not throw. contexts/AudioContext.tsx asks hls.js for a worker
    // (enableWorker: true); hls.js 1.6's ESM build, the one webpack takes, has no worker
    // bundle and transmuxes on the main thread (measured 2026-12-15), but its UMD build runs
    // in a blob: worker, so a bundling change must not silently kill HLS.
    "worker-src 'self' blob:",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    CONNECT_SRC,
    'report-uri /api/csp-report',
  ];
}

/**
 * The page policy for one request.
 * @param {string} nonce from makeNonce(), base64
 * @param {{ dev?: boolean }} [options]
 * @returns {string}
 */
function documentCsp(nonce, options = {}) {
  if (!/^[A-Za-z0-9+/]{16,}={0,2}$/.test(nonce)) {
    throw new Error('documentCsp: the nonce must be base64');
  }
  const script = ["'self'", `'nonce-${nonce}'`, "'strict-dynamic'"];
  if (options.dev) script.push("'unsafe-eval'");
  const [defaultSrc, ...rest] = commonDirectives();
  return [defaultSrc, `script-src ${script.join(' ')}`, ...rest].join('; ');
}

/**
 * The hand-written pages in public/, without `.html`. middleware.ts skips exactly these (its
 * matcher is a literal, so it repeats the names) and next.config.js gives them STATIC_HTML_CSP.
 * Any other `.html` URL is not a file: middleware gives its 404 page the nonce policy.
 * lib/csp.test.ts fails when this list and public/*.html differ.
 */
const STATIC_HTML_PAGES = ['clear-cache', 'clear-all-caches', 'test-debug'];

/** public/*.html: inline scripts allowed (they cannot have a nonce), eval still refused. */
const STATIC_HTML_CSP = (() => {
  const [defaultSrc, ...rest] = commonDirectives();
  return [defaultSrc, "script-src 'self' 'unsafe-inline'", ...rest].join('; ');
})();

/**
 * A top-level URL with one of these endings skips middleware (its matcher repeats this list as
 * a literal), so the public/ files cost no middleware run. A URL with such an ending that is NOT
 * a file gets Next's 404 page with no nonce: next.config.js gives every such URL
 * STATIC_FILE_CSP, under which no script runs. On a real file the policy changes nothing (an
 * image, a stylesheet or a script ignores it; an SVG opened on its own runs no script).
 * public/sw.js is left out of that rule: a policy on the worker script applies inside the
 * service worker. A deeper path (/album/x.css) is never skipped: middleware gives it the nonce
 * policy, because a page route can end in anything.
 */
const STATIC_FILE_EXTENSIONS = 'png|jpe?g|gif|svg|webp|ico|js|css|json|xml|txt|mp3|map';

/** See STATIC_FILE_EXTENSIONS. No report-uri: a refusal on a URL that is not a page tells nothing. */
const STATIC_FILE_CSP = [
  "default-src 'self'",
  "script-src 'none'",
  ...commonDirectives().slice(1, -1),
].join('; ');

/**
 * Every /api response. next.config.js sets it, and on the proxies it REPLACES the sandbox that
 * lib/proxy-safe-response.ts sets (one header goes out, measured), so it must hold every
 * directive of that one; lib/csp.test.ts pins it.
 */
const API_CSP = "default-src 'none'; frame-ancestors 'none'; sandbox";

/**
 * The response header for the page policy. `CSP_MODE=report-only` (a plain server variable,
 * read per request, not baked in at build: setting it on Railway needs no code change) sends the same policy as
 * Report-Only: the emergency exit if a page white-screens in a browser the tests did not reach.
 * Reports keep arriving either way. Any other value, or none, enforces.
 * @param {Record<string, string | undefined>} [env]
 * @returns {'Content-Security-Policy' | 'Content-Security-Policy-Report-Only'}
 */
function pageCspHeaderName(env = process.env) {
  return env.CSP_MODE === 'report-only' ? 'Content-Security-Policy-Report-Only' : 'Content-Security-Policy';
}

/**
 * 128 random bits, base64. Web Crypto, so it runs in the Edge runtime of middleware and in Node.
 * @returns {string}
 */
function makeNonce() {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary);
}

module.exports = {
  CSP_NONCE_HEADER,
  CONNECT_SRC,
  documentCsp,
  STATIC_HTML_CSP,
  STATIC_HTML_PAGES,
  STATIC_FILE_CSP,
  STATIC_FILE_EXTENSIONS,
  API_CSP,
  makeNonce,
  pageCspHeaderName,
};
