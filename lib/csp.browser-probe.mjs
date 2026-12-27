/**
 * The enforced Content-Security-Policy in a real browser, against a PRODUCTION build.
 * `next dev` adds 'unsafe-eval' (lib/csp-policy.js), so a dev server cannot prove the eval
 * removal: run this against `next build` + the standalone server.
 *
 * Setup (docs/content-security-policy.md has it as a recipe):
 *   NEXT_DIST_DIR=.next-build npm run build
 *   copy public/ and .next-build/static into .next-build/standalone (as Railway's Dockerfile does);
 *   put a WAV at public/probe/song.wav and an HLS stream at public/probe/hls/index.m3u8 there;
 *   a LOCAL database with two albums: Feed `csp-probe-wav` (one track "Probe Wave Song", audioUrl
 *   /probe/song.wav — relative, because the player upgrades every http:// audio URL to https://)
 *   and Feed `csp-probe-hls` (one track "Probe Stream Song", audioUrl
 *   http://localhost:5102/probe/hls/index.m3u8);
 *   then in .next-build/standalone: DATABASE_URL=<local> SESSION_SECRET=… ADMIN_SECRET=… PORT=5102 node server.js
 *   PROBE_ORIGIN=http://localhost:5102 node lib/csp.browser-probe.mjs
 *
 * Violations are counted from `securitypolicyviolation` events and from the POSTs to
 * /api/csp-report, never from console text. Two controls prove the policy is really on: an
 * eval and an injected inline <script> must both be refused and reported. Without them a
 * missing header would pass every other check.
 */
import { findChrome, sandboxArgs } from './probe-chrome.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'module';
import { REST_MS, pageClock } from '../scripts/page-clock.mjs';
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { join } from 'node:path';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const ORIGIN = process.env.PROBE_ORIGIN || 'http://localhost:5102';
const RADIO_ORIGIN = ORIGIN.replace('//localhost', '//radio.localhost');
const PROFILE = join(process.env.TMPDIR || '/tmp', `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'csp-probe'}-csp-probe`);

let failures = 0;
/** The sections run side by side: each keeps its lines and prints them at its end. */
const lines = new AsyncLocalStorage();
const say = (line) => lines.getStore().push(line);
const check = (label, ok, detail = '') => {
  say(`  ${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** `ms` of the page's time, 10 times as fast, then a moment of real time (docs/testing.md, "Skip a wait"). */
const clocks = new WeakMap();
const pass = async (page, ms) => {
  await clocks.get(page).skip(ms, { rate: 10 });
  await wait(REST_MS);
};
const hex = (n) => randomBytes(n).toString('hex');

/** Runs before the page's own scripts (DevTools injects it; the page's CSP does not apply to it). */
const RECORDER = `
  window.__csp = [];
  document.addEventListener('securitypolicyviolation', (e) => {
    window.__csp.push({ directive: e.effectiveDirective, blocked: e.blockedURI, source: e.sourceFile, line: e.lineNumber, sample: e.sample, disposition: e.disposition });
  }, true);
`;

/** A relay socket that answers just enough for bitcoin-connect's NWC connector to come up. */
const FAKE_RELAY = `
  class FakeWS {
    constructor(url) { this.url = url; this.readyState = 0;
      setTimeout(() => { this.readyState = 1; this.onopen && this.onopen({}); }, 5); }
    send(raw) {
      let msg; try { msg = JSON.parse(raw); } catch { return; }
      if (msg[0] === 'REQ') this.onmessage && this.onmessage({ data: JSON.stringify(['EOSE', msg[1]]) });
      else if (msg[0] === 'EVENT') this.onmessage && this.onmessage({ data: JSON.stringify(['OK', msg[1].id, true, '']) });
    }
    close() { this.readyState = 3; this.onclose && this.onclose({}); }
    addEventListener() {} removeEventListener() {}
  }
  FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
  window.WebSocket = FakeWS;
`;

let reported = 0;

async function newPage(browser, extra = '') {
  const page = await (await browser.createBrowserContext()).newPage(); // a storage of its own
  page.reports = [];
  clocks.set(page, await pageClock(page));
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(new Function(RECORDER + extra));
  page.on('request', (req) => {
    if (req.method() === 'POST' && req.url().includes('/api/csp-report')) { page.reports.push(req.postData() || ''); reported++; }
  });
  return page;
}

const violations = (page) => page.evaluate(() => window.__csp || []);
const fmt = (v) => v.map((x) => `${x.directive} ${x.blocked} ${x.source || ''}:${x.line || ''} ${x.sample ? JSON.stringify(x.sample.slice(0, 40)) : ''}`).join(' | ');

/** The page loaded, its scripts ran (Next's client set window.next), and nothing was refused. */
async function checkPage(page, url, label = url) {
  const res = await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 });
  const header = res.headers()['content-security-policy'] || '';
  const nonce = (header.match(/'nonce-([^']+)'/) || [])[1];
  check(`${label}: enforced policy with a nonce (HTTP ${res.status()})`, !!nonce && /'strict-dynamic'/.test(header) && !/unsafe-eval|unsafe-inline'? 'strict/.test(header));
  const html = await res.text();
  const tags = [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
  const bare = tags.filter((t) => !t.includes(`nonce="${nonce}"`));
  check(`${label}: every <script> in the HTML carries that nonce (${tags.length} tags)`, tags.length > 0 && bare.length === 0, bare.slice(0, 2).join(' '));
  await pass(page, 2500);
  const ran = await page.evaluate(() => !!(window.next && window.next.version));
  check(`${label}: the app's scripts ran (window.next is set)`, ran);
  const v = await violations(page);
  check(`${label}: no CSP violation`, v.length === 0, fmt(v));
  return { nonce, header };
}

async function clickText(page, text, selector = 'button') {
  return page.evaluate((t, sel) => {
    const el = [...document.querySelectorAll(sel)].find((x) => (x.textContent || '').trim().includes(t));
    if (el) { el.click(); return true; }
    return false;
  }, text, selector);
}

async function playAndWait(page, title) {
  const clicked = await page.evaluate((t) => {
    const el = [...document.querySelectorAll('p,span,div,h3,h4,button')]
      .find((e) => e.children.length === 0 && (e.textContent || '').trim() === t);
    if (!el) return false;
    el.click();
    return true;
  }, title);
  check(`clicked "${title}"`, clicked);
  let media = null;
  for (let i = 0; i < 150; i++) {
    media = await page.evaluate(() => {
      const el = [...document.querySelectorAll('audio,video')].find((e) => e.src || e.currentSrc);
      return el ? { tag: el.tagName, src: (el.currentSrc || el.src).slice(0, 60), t: el.currentTime, error: el.error?.code ?? null } : null;
    });
    if (media && media.t > 0.5) break;
    await wait(200);
  }
  return media;
}

rmSync(PROFILE, { recursive: true, force: true });
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: PROFILE,
  args: ['--mute-audio', ...sandboxArgs(), '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required'],
});

const sections = [
  // ── 1. The main pages ──────────────────────────────────────────────────────
  ...[
    ['/', '/album/csp-probe-wav', '/music-tracks/csp-probe-wav-1', '/playlist/index', '/playlist/b4ts'],
    ['/search?q=probe', '/settings', '/favorites', '/downloads', '/library'],
    ['/music-tracks', '/about', '/radio', '/offline', '/no-such-page'],
  ].map((paths) => async () => {
    say('\n=== 1. main pages: policy, nonces, no violation ===');
    const page = await newPage(browser);
    for (const path of paths) {
      await checkPage(page, `${ORIGIN}${path}`, path);
    }
    await page.close();
  }),

  // ── 2. The controls: the policy is really on ───────────────────────────────
  async () => {
  say('\n=== 2. controls: eval and an injected inline script are refused and reported ===');
  // page.evaluate() runs through DevTools, which the page's CSP does not cover, so an eval
  // there proves nothing. Both controls are scripts injected into the served HTML, as an
  // XSS would be: one without the nonce, and one WITH it that calls eval().
  for (const withNonce of [false, true]) {
    const page = await newPage(browser);
    // The service worker answers navigations itself, and an interception never sees those.
    await page.setBypassServiceWorker(true);
    await page.setRequestInterception(true);
    page.on('request', async (req) => {
      if (!req.isNavigationRequest() || !req.url().endsWith('/about')) return req.continue();
      const res = await fetch(req.url().replace('//localhost', '//127.0.0.1'));
      const csp = res.headers.get('content-security-policy') || '';
      const nonce = (csp.match(/'nonce-([^']+)'/) || [])[1];
      const body = withNonce
        ? `<script nonce="${nonce}">window.__injected = 1; try { eval('1 + 1'); window.__eval = 'ran'; } catch (e) { window.__eval = e.name; }
           try { const w = new Worker(URL.createObjectURL(new Blob(['postMessage(1)']))); w.onmessage = () => { window.__blobWorker = 'ok'; }; } catch (e) { window.__blobWorker = e.name; }</script>`
        : '<script>window.__injected = 1</script>';
      const html = (await res.text()).replace('<head>', `<head>${body}`);
      // fetch() already decoded the body: drop the headers that describe the wire form.
      const headers = Object.fromEntries([...res.headers].filter(([k]) => !/^(content-encoding|content-length|transfer-encoding)$/i.test(k)));
      req.respond({ status: res.status, headers, body: html });
    });
    const before = page.reports.length;
    await page.goto(`${ORIGIN}/about`, { waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 1500);
    const state = await page.evaluate(() => ({ injected: window.__injected === 1, evalResult: window.__eval, blobWorker: window.__blobWorker, next: !!(window.next && window.next.version) }));
    const v = await violations(page);
    check(`${withNonce ? 'nonced' : 'bare'} injection: the page itself still runs`, state.next);
    if (withNonce) {
      check('a script WITH the nonce runs (the control of the control)', state.injected);
      check('…and its eval() is refused', state.evalResult === 'EvalError', `got ${state.evalResult}`);
      check('…which fires a violation (script-src, eval)', v.some((x) => x.directive === 'script-src' && x.blocked === 'eval'), fmt(v));
      check('…and a blob: worker starts and answers (worker-src)', state.blobWorker === 'ok', `got ${state.blobWorker}`);
    } else {
      check('an injected inline <script> without the nonce does not run', !state.injected);
      check('…and fires a violation (script-src-elem, inline)', v.some((x) => /script-src/.test(x.directive) && x.blocked === 'inline'), fmt(v));
    }
    for (let i = 0; i < 50 && page.reports.length === before; i++) await wait(100);
    check('…and the browser POSTs it to /api/csp-report', page.reports.length > before);
    await page.close();
  }
  },

  // ── 3. Lazy paths: chunks and libraries that load only on use ──────────────
  async () => {
    say('\n=== 3. lazy path: the wallet picker and an NWC connect (bitcoin-connect, a fake relay; nothing is paid) ===');
    const page = await newPage(browser, FAKE_RELAY);
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector('button[title="User Menu"]', { timeout: 30000 });
    await page.click('button[title="User Menu"]');
    await pass(page, 1500);
    check('"Connect Lightning Wallet" in the menu', await clickText(page, 'Connect Lightning Wallet', 'button, a'));
    await pass(page, 2500);
    check('the picker opened', await page.evaluate(() => !!document.querySelector('[role="dialog"][aria-label="Connect a Lightning wallet"]')));
    check('"Nostr Wallet Connect" row', await clickText(page, 'Nostr Wallet Connect'));
    await pass(page, 1000);
    const nwc = ['nostr+walletconnect://', hex(32), '?relay=wss%3A%2F%2Fr.example&secret=', hex(32)].join('');
    const field = await page.waitForSelector('#nwc-uri', { timeout: 10000 }).catch(() => null);
    check('the NWC field', !!field);
    if (field) {
      await page.type('#nwc-uri', nwc);
      const clicked = await page.evaluate(() => {
        const b = [...document.querySelectorAll('[role="dialog"] button')].find((x) => (x.textContent || '').trim() === 'Connect');
        if (b) { b.click(); return true; }
        return false;
      });
      check('the Connect button', clicked);
    }
    // A production build strips console.log, so the connect is read from what it saves: the
    // library's plain bc:config before #358, sk_wallet_meta (the encrypted store) after it.
    let connected = false;
    for (let i = 0; i < 200 && !connected; i++) {
      connected = await page.evaluate(() => (localStorage.getItem('bc:config') || '').includes('nwc') || (localStorage.getItem('sk_wallet_meta') || '').includes('nwc'));
      if (!connected) await wait(100);
    }
    check('the NWC connect completed (the connection was saved)', connected);
    const v = await violations(page);
    check('wallet picker + connect: no CSP violation', v.length === 0, fmt(v));
    await page.close();
  },
  async () => {
    say('\n=== 3. lazy path: nostr-login init for a signed-in remote-signer session (its lazy import) ===');
    const pubkey = hex(32);
    const page = await newPage(browser, `
      localStorage.setItem('nostr_user', JSON.stringify({ id: '${pubkey}', nostrPubkey: '${pubkey}', nostrNpub: 'npub1probe', displayName: 'Probe', loginType: 'nip46' }));
      localStorage.setItem('nostr_login_type', 'nip46');
    ` + FAKE_RELAY);
    const scripts = [];
    page.on('response', (r) => { if (r.request().resourceType() === 'script') scripts.push(r.url()); });
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 6000);
    const loaded = await page.evaluate(() => !!(customElements.get('nl-banner') || customElements.get('nl-auth') || document.querySelector('nl-banner, nl-auth')));
    check('nostr-login loaded (its custom elements are defined)', loaded, loaded ? '' : `scripts: ${scripts.filter((u) => !u.includes('/_next/static/chunks/')).slice(0, 3).join(' ')}`);
    const v = await violations(page);
    check('nostr-login init: no CSP violation', v.length === 0, fmt(v));
    await page.close();
  },
  async () => {
    say('\n=== 3. lazy path: playback: a WAV, then an HLS stream (hls.js chunk + its blob: worker) ===');
    const page = await newPage(browser);
    await page.goto(`${ORIGIN}/album/csp-probe-wav`, { waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 2000);
    const wav = await playAndWait(page, 'Probe Wave Song');
    check('the WAV plays', !!wav && wav.t > 0.5, JSON.stringify(wav));
    await page.goto(`${ORIGIN}/album/csp-probe-hls`, { waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 2000);
    const hls = await playAndWait(page, 'Probe Stream Song');
    check('the HLS stream plays (MediaSource: a blob: src)', !!hls && hls.t > 0.5 && hls.src.startsWith('blob:'), JSON.stringify(hls));
    // hls.js 1.6's ESM build (the one webpack takes) has no worker bundle, so it transmuxes on the
    // main thread; section 2 proves a blob: worker may start. Logged, not checked.
    say(`    workers during HLS playback: ${JSON.stringify(page.workers().map((w) => w.url().slice(0, 30)))}`);
    const v = await violations(page);
    check('playback: no CSP violation', v.length === 0, fmt(v));
    await page.close();
  },

  // ── 4. The service worker and the offline page ─────────────────────────────
  async () => {
    say('\n=== 4. service worker: a reload under it, and the offline fallback ===');
    const page = await newPage(browser);
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    const ready = await page.evaluate(() => Promise.race([
      navigator.serviceWorker.ready.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 30000)),
    ]));
    check('the service worker is active', ready);
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 2000);
    const controlled = await page.evaluate(() => !!navigator.serviceWorker.controller);
    check('the reload is under the service worker', controlled);
    const r1 = await checkPage(page, `${ORIGIN}/`, '/ (under the SW)');
    void r1;
    // Offline for the page AND the service worker: the worker makes its own requests.
    const offline = (on) => ({ offline: on, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
    const swTarget = await page.browserContext().waitForTarget((t) => t.type() === 'service_worker' && t.url().startsWith(ORIGIN), { timeout: 10000 });
    const swSession = await swTarget.createCDPSession();
    await swSession.send('Network.enable');
    await swSession.send('Network.emulateNetworkConditions', offline(true));
    const session = await page.target().createCDPSession();
    await session.send('Network.emulateNetworkConditions', offline(true));
    let offlineOk = false;
    try {
      await page.goto(`${ORIGIN}/album/never-visited-${hex(4)}`, { waitUntil: 'networkidle2', timeout: 30000 });
      await pass(page, 2000);
      const seen = await page.evaluate(() => ({ text: document.body.innerText.slice(0, 120), next: !!(window.next && window.next.version), title: document.title }));
      say('    offline page: ' + JSON.stringify(seen));
      offlineOk = /offline/i.test(seen.text) && seen.next;
    } catch (e) {
      say('    offline navigation: ' + e.message.split('\n')[0]);
    }
    check('offline: the fallback page renders and its scripts run', offlineOk);
    const v = await violations(page);
    check('offline fallback: no CSP violation', v.length === 0, fmt(v));
    await session.send('Network.emulateNetworkConditions', offline(false));
    await swSession.send('Network.emulateNetworkConditions', offline(false));
    await page.close();
  },

  // ── 5. The radio host and the static tools ─────────────────────────────────
  async () => {
    say('\n=== 5. radio subdomain and public/*.html ===');
    const page = await newPage(browser);
    await checkPage(page, `${RADIO_ORIGIN}/`, 'radio.localhost/');
    const res = await page.goto(`${ORIGIN}/clear-cache.html`, { waitUntil: 'load', timeout: 60000 });
    const header = res.headers()['content-security-policy'] || '';
    check('clear-cache.html: its own policy, inline allowed, no eval', /script-src 'self' 'unsafe-inline'/.test(header) && !/unsafe-eval|nonce-/.test(header));
    await page.click('button');
    // The button's work ends in a navigation, so the line is read when it is there, not after a wait.
    const status = await page.waitForFunction(() => document.getElementById('status')?.textContent?.trim(), { timeout: 5000, polling: 50 })
      .then((found) => found.jsonValue(), () => '');
    check('clear-cache.html: its onclick button runs', status.trim().length > 0, JSON.stringify(status.slice(0, 60)));
    const v = await violations(page);
    check('clear-cache.html: no CSP violation', v.length === 0, fmt(v));
    await page.close();
  },
];
try {
  await Promise.all(sections.map((section) => lines.run([], async () => {
    try { await section(); } catch (err) { check(`aborted: ${err?.stack || err}`, false); }
    console.log(lines.getStore().join('\n'));
  })));
} finally {
  const session = await browser.target().createCDPSession().catch(() => null);
  if (session) await session.send('Browser.close').catch(() => {});
  await browser.close().catch(() => {});
  rmSync(PROFILE, { recursive: true, force: true });
}

console.log(`\nreports POSTed to /api/csp-report: ${reported}`);
console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n✅ all checks passed');
process.exit(failures ? 1 : 0);
