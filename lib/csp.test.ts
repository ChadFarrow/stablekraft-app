/**
 * The enforced Content-Security-Policy (lib/csp-policy.js, docs/content-security-policy.md).
 *
 * A wrong script-src white-screens the whole app and there is no preview environment,
 * so the policy is pinned directive by directive, and the three places that must agree
 * (middleware.ts, app/layout.tsx, next.config.js) are checked against it. The browser
 * side is lib/csp.browser-probe.mjs, against a production build.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { NextRequest } from 'next/server';
import { middleware } from '../middleware';
import { SANDBOX_CSP } from './proxy-safe-response';
import {
  API_CSP, CONNECT_SRC, CSP_NONCE_HEADER, STATIC_FILE_CSP, STATIC_FILE_EXTENSIONS, STATIC_HTML_CSP, STATIC_HTML_PAGES,
  documentCsp, makeNonce, pageCspHeaderName,
} from './csp-policy';

const ROOT = new URL('..', import.meta.url).pathname;
const require = createRequire(import.meta.url);

function directives(policy: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const part of policy.split(';')) {
    const [name, ...values] = part.trim().split(/\s+/);
    if (name) map.set(name, values.join(' '));
  }
  return map;
}

const NONCE = makeNonce();

test('script-src: the nonce and strict-dynamic, no unsafe-inline, no unsafe-eval', () => {
  const d = directives(documentCsp(NONCE));
  assert.equal(d.get('script-src'), `'self' 'nonce-${NONCE}' 'strict-dynamic'`);
  assert.doesNotMatch(documentCsp(NONCE), /unsafe-eval/);
});

test('next dev alone adds unsafe-eval, and only to script-src', () => {
  const d = directives(documentCsp(NONCE, { dev: true }));
  assert.equal(d.get('script-src'), `'self' 'nonce-${NONCE}' 'strict-dynamic' 'unsafe-eval'`);
  assert.equal(documentCsp(NONCE, { dev: true }).match(/unsafe-eval/g)?.length, 1);
});

test('style-src has no nonce: a nonce would switch off unsafe-inline and break style={} attributes', () => {
  const d = directives(documentCsp(NONCE));
  assert.equal(d.get('style-src'), "'self' 'unsafe-inline' https://fonts.googleapis.com");
});

test('the other directives are the ones the Report-Only policy shipped with', () => {
  const d = directives(documentCsp(NONCE));
  assert.deepEqual([...d.keys()], [
    'default-src', 'script-src', 'style-src', 'font-src', 'img-src', 'media-src', 'worker-src',
    'frame-ancestors', 'object-src', 'base-uri', 'form-action', 'connect-src', 'report-uri',
  ]);
  assert.equal(d.get('default-src'), "'self'");
  assert.equal(d.get('font-src'), "'self' https://fonts.gstatic.com data:");
  assert.equal(d.get('img-src'), "'self' data: blob: https:");
  assert.equal(d.get('media-src'), "'self' blob: https:");
  // hls.js runs in a blob: worker; without this, HLS stops with no error anywhere.
  assert.equal(d.get('worker-src'), "'self' blob:");
  assert.equal(d.get('frame-ancestors'), "'none'");
  assert.equal(d.get('object-src'), "'none'");
  assert.equal(d.get('base-uri'), "'self'");
  assert.equal(d.get('form-action'), "'self'");
  assert.equal(d.get('report-uri'), '/api/csp-report');
});

test('connect-src is unchanged: NWC relays, LNURL servers and feed hosts are not known in advance', () => {
  assert.equal(
    CONNECT_SRC,
    "connect-src 'self' https: ws: wss: wss://localrelay.link:28443 wss://relay.nsec.app wss://nos.lol wss://relay.snort.social wss://nostr.oxtr.dev wss://relay.primal.net wss://theforest.nostr1.com wss://relay.damus.io",
  );
  assert.equal(`connect-src ${directives(documentCsp(NONCE)).get('connect-src')}`, CONNECT_SRC);
});

test('a nonce is 128 random bits in base64, and documentCsp refuses anything else', () => {
  const seen = new Set<string>();
  for (let i = 0; i < 500; i++) {
    const n = makeNonce();
    assert.match(n, /^[A-Za-z0-9+/]{22}==$/);
    seen.add(n);
  }
  assert.equal(seen.size, 500);
  for (const bad of ['', "abc'; script-src *", 'short', 'a'.repeat(30) + ';']) {
    assert.throws(() => documentCsp(bad), /base64/);
  }
});

test('public/*.html: inline scripts allowed, eval refused, every other directive as on a page', () => {
  const html = directives(STATIC_HTML_CSP);
  const page = directives(documentCsp(NONCE));
  assert.equal(html.get('script-src'), "'self' 'unsafe-inline'");
  assert.doesNotMatch(STATIC_HTML_CSP, /unsafe-eval|nonce-/);
  for (const [name, value] of page) {
    if (name !== 'script-src') assert.equal(html.get(name), value, name);
  }
});

test('/api: nothing runs', () => {
  assert.equal(API_CSP, "default-src 'none'; frame-ancestors 'none'; sandbox");
});

test('/api: never weaker than the proxies\' own sandbox, which next.config.js replaces', () => {
  const api = directives(API_CSP);
  for (const [name, value] of directives(SANDBOX_CSP)) {
    assert.equal(api.get(name), value, `${name} of SANDBOX_CSP is missing from API_CSP`);
  }
});

// ── middleware.ts ──────────────────────────────────────────────────────────────

function cspOf(res: Response) {
  const header = res.headers.get('content-security-policy');
  const nonce = res.headers.get(`x-middleware-request-${CSP_NONCE_HEADER}`);
  const requestCsp = res.headers.get('x-middleware-request-content-security-policy');
  return { header, nonce, requestCsp };
}

test('middleware: a page gets the policy on the response AND on the request (Next reads the nonce there)', async () => {
  const res = await middleware(new NextRequest('http://localhost:3000/album/some-album'));
  const { header, nonce, requestCsp } = cspOf(res);
  assert.ok(nonce, 'x-nonce must reach the layout');
  assert.equal(header, documentCsp(nonce!));
  assert.equal(requestCsp, header);
});

test('middleware: the radio subdomain rewrite carries the policy too', async () => {
  const res = await middleware(new NextRequest('http://radio.localhost:3000/', { headers: { host: 'radio.localhost:3000' } }));
  assert.match(res.headers.get('x-middleware-rewrite') ?? '', /\/radio$/);
  const { header, nonce, requestCsp } = cspOf(res);
  assert.ok(nonce);
  assert.equal(header, documentCsp(nonce!));
  assert.equal(requestCsp, header);
});

test('CSP_MODE: enforced unless exactly report-only', () => {
  assert.equal(pageCspHeaderName({}), 'Content-Security-Policy');
  assert.equal(pageCspHeaderName({ CSP_MODE: 'enforce' }), 'Content-Security-Policy');
  assert.equal(pageCspHeaderName({ CSP_MODE: 'off' }), 'Content-Security-Policy');
  assert.equal(pageCspHeaderName({ CSP_MODE: 'report-only' }), 'Content-Security-Policy-Report-Only');
});

test('middleware: CSP_MODE=report-only sends the same policy as Report-Only, and still nonces the request', async () => {
  const before = process.env.CSP_MODE;
  process.env.CSP_MODE = 'report-only';
  try {
    const res = await middleware(new NextRequest('http://localhost:3000/'));
    const nonce = res.headers.get(`x-middleware-request-${CSP_NONCE_HEADER}`)!;
    assert.equal(res.headers.get('content-security-policy'), null);
    assert.equal(res.headers.get('content-security-policy-report-only'), documentCsp(nonce));
    assert.equal(res.headers.get('x-middleware-request-content-security-policy'), documentCsp(nonce));
  } finally {
    if (before === undefined) delete process.env.CSP_MODE;
    else process.env.CSP_MODE = before;
  }
});

test('middleware: a new nonce for every request', async () => {
  const a = cspOf(await middleware(new NextRequest('http://localhost:3000/'))).nonce;
  const b = cspOf(await middleware(new NextRequest('http://localhost:3000/'))).nonce;
  assert.ok(a && b && a !== b);
});

test('middleware: an /api request gets no page policy (next.config.js gives it API_CSP)', async () => {
  const res = await middleware(new NextRequest('http://localhost:3000/api/admin/verify', { method: 'POST' }));
  assert.equal(res.headers.get('content-security-policy'), null);
});

// The matcher and the next.config.js sources go through Next's own path-to-regexp, as Next
// compiles them, not a hand-made conversion.
const { pathToRegexp } = require('next/dist/compiled/path-to-regexp');

function pageMatcher(): RegExp {
  const source = readFileSync(join(ROOT, 'middleware.ts'), 'utf8');
  const first = source.match(/matcher:\s*\[\s*(?:\/\/[^\n]*\n\s*)*'([^']+)'/);
  assert.ok(first, 'could not read the page matcher');
  return pathToRegexp(first![1].replace(/\\\\/g, '\\'));
}

const PUBLIC_FILES = readdirSync(join(ROOT, 'public')).filter((f) => !f.startsWith('.'));
// Page routes, real or not, whose last segment ends like a file. Each must reach middleware.
const PAGE_LIKE = ['/', '/about', '/album/some-album', '/album/x.css', '/album/x.png', '/album/x.html',
  '/playlist/a.js', '/publisher/p.svg', '/x.html', '/search.html', '/radio', '/apixyz', '/api-docs'];

test('middleware matcher: every page path reaches middleware, also one that ends like a file', () => {
  const page = pageMatcher();
  for (const p of PAGE_LIKE) assert.match(p, page, `${p} would skip middleware: no nonce, no policy`);
});

test('middleware matcher: skips exactly the top-level public/ files, by the same list as lib/csp-policy.js', () => {
  const page = pageMatcher();
  for (const file of PUBLIC_FILES) assert.doesNotMatch(`/${file}`, page, `/${file} would run middleware`);
  const source = readFileSync(join(ROOT, 'middleware.ts'), 'utf8');
  assert.ok(source.includes(`\\\\.(?:${STATIC_FILE_EXTENSIONS})$`), 'the matcher\'s ending list differs from STATIC_FILE_EXTENSIONS');
  assert.ok(source.includes(`(?:${STATIC_HTML_PAGES.join('|')})\\\\.html$`), 'the matcher\'s .html names differ from STATIC_HTML_PAGES');
  assert.deepEqual(
    [...STATIC_HTML_PAGES].sort(),
    PUBLIC_FILES.filter((f) => f.endsWith('.html')).map((f) => f.replace(/\.html$/, '')).sort(),
    'STATIC_HTML_PAGES must list exactly public/*.html',
  );
});

test('static-file policy: no script runs, no report, every other directive as on a page', () => {
  const file = directives(STATIC_FILE_CSP);
  assert.equal(file.get('script-src'), "'none'");
  assert.equal(file.has('report-uri'), false);
  for (const [name, value] of directives(documentCsp(makeNonce()))) {
    if (name !== 'script-src' && name !== 'report-uri') assert.equal(file.get(name), value, name);
  }
});

// ── next.config.js ─────────────────────────────────────────────────────────────

test('next.config.js: no Report-Only header, no page policy; /api, the public/ files and public/*.html each get one', async () => {
  const config = require(join(ROOT, 'next.config.js'));
  const rules: Array<{ source: string; headers: Array<{ key: string; value: string }> }> = await config.headers();
  const csp = rules.flatMap((r) =>
    r.headers.filter((h) => /^content-security-policy/i.test(h.key)).map((h) => ({ source: r.source, ...h })),
  );
  assert.deepEqual(csp.map((r) => [r.key, r.value]), [
    ['Content-Security-Policy', API_CSP],
    ['Content-Security-Policy', STATIC_FILE_CSP],
    ['Content-Security-Policy', STATIC_HTML_CSP],
  ]);
  const page = pageMatcher();
  const [api, files, html] = csp.map((r) => pathToRegexp(r.source));
  const policiesOf = (p: string) => [
    page.test(p) && !p.startsWith('/api/') ? 'page' : null,
    api.test(p) ? 'api' : null,
    files.test(p) ? 'file' : null,
    html.test(p) ? 'html' : null,
  ].filter(Boolean);
  for (const file of PUBLIC_FILES) {
    const want = file === 'sw.js' ? [] : file.endsWith('.html') ? ['html'] : ['file'];
    assert.deepEqual(policiesOf(`/${file}`), want, `/${file}`);
  }
  for (const p of PAGE_LIKE) assert.deepEqual(policiesOf(p), ['page'], p);
  // A top-level URL that only looks like a file is Next's 404 page with no nonce: no script.
  for (const p of ['/x.css', '/x.js', '/apple-touch-icon.png', '/robots.txt']) assert.deepEqual(policiesOf(p), ['file'], p);
  for (const p of ['/api/version', '/api/proxy-image', '/api/x.png']) assert.deepEqual(policiesOf(p), ['api'], p);
});

// ── inline scripts ─────────────────────────────────────────────────────────────

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) continue;
    if (statSync(path).isDirectory()) sourceFiles(path, out);
    else if (/\.(tsx|jsx)$/.test(name)) out.push(path);
  }
  return out;
}

test('every <script> and next/script in app/ and components/ carries the nonce', () => {
  const offenders: string[] = [];
  for (const file of [...sourceFiles(join(ROOT, 'app')), ...sourceFiles(join(ROOT, 'components'))]) {
    const src = readFileSync(file, 'utf8');
    for (const m of src.matchAll(/<(script|Script)\b([^>]*?)(\/?>)/gs)) {
      if (!/\bnonce=\{/.test(m[2]) && !/type=["']application\/(ld\+)?json["']/.test(m[2])) {
        offenders.push(`${file.slice(ROOT.length)}: <${m[1]}${m[2].slice(0, 40)}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('the root layout reads the nonce from the request', () => {
  const src = readFileSync(join(ROOT, 'app/layout.tsx'), 'utf8');
  assert.match(src, /export default async function RootLayout/);
  assert.match(src, /\(await headers\(\)\)\.get\(CSP_NONCE_HEADER\)/);
});
