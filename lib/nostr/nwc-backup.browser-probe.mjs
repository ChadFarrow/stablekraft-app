/**
 * Browser probe for the wallet picker + NWC backup flows.
 *
 * The pure helpers are covered by `nwc-backup.test.ts` (node:test + tsx). Everything
 * that matters here, though, is browser behaviour: relay publishes, signer
 * capability detection, and which rows the UI decides to render. This drives the
 * real components so those can be asserted too.
 *
 * WHY THIS EXISTS AS A COMMITTED FILE: the worst bug in this feature — signing the
 * backup event and publishing it to *zero* relays while reporting success — passed
 * an earlier test that had stubbed WebSocket out entirely. The stub made the
 * assertion vacuous, and it read as a pass. The fake relay below therefore
 * ACCEPTS AND RECORDS events, so "did it publish?" is a real question with a real
 * answer. Do not replace it with a dead-socket stub.
 *
 * THE SIGNED-IN USER IS SEEDED, NOT LOGGED IN. The page-init script writes
 * `nostr_user` to localStorage, and there is no session cookie. Since the
 * session check (NostrContext, `/api/nostr/auth/session`), a server with
 * SESSION_SECRET set answers that probe `session_expired` and the app signs the
 * seeded user out on mount: the menu then has no "NWC Backup" row, nothing is
 * saved, and six checks fail with "0 relays". The init script therefore answers
 * the session check itself. It does not log in for real: a login writes a User
 * row (since 2026-12-27 in the local copy of the database, which `npm run dev`
 * uses). Each section also checks that the user is still signed in and that
 * each row it clicks exists, so a stale seed fails by name, never as "0 relays".
 *
 * Run:
 *   npm run build && npm run start:local     # in another shell. A normal build: more than one relay is
 *                                            # needed, and the page fakes them all. On a dev server its
 *                                            # last two parts failed (2026-12-27); on a build all pass.
 *   PROBE_ORIGIN=http://127.0.0.1:3009 node lib/nostr/nwc-backup.browser-probe.mjs
 *
 * Works with or without SESSION_SECRET on the server. PROBE_ORIGIN picks
 * another server, CHROME_PATH another Chrome.
 *
 * Requires puppeteer-core, which resolves transitively via lighthouse. If that
 * ever disappears: npm i -D puppeteer-core
 */

import { findChrome, sandboxArgs } from '../probe-chrome.mjs';
import { REST_MS, pageClock } from '../../scripts/page-clock.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { finalizeEvent, generateSecretKey, getPublicKey } = require('nostr-tools/pure');

const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const ORIGIN = process.env.PROBE_ORIGIN || 'http://localhost:3000';

const NWC =
  'nostr+walletconnect://' + 'b'.repeat(64) + '?relay=wss%3A%2F%2Fr.example&secret=' + 'c'.repeat(64);

// A genuinely signed event, so nostr-tools' verifyEvent accepts it when the fake
// relay serves it back.
const sk = generateSecretKey();
const PUBKEY = getPublicKey(sk);
// The stub "cipher" below is deliberately NOT identity. An identity stub makes
// "was the plaintext published?" unanswerable — the ciphertext would contain the
// URI legitimately — and that is exactly the class of vacuous assertion this file
// exists to avoid. enc:<base64> is reversible by the stub and distinguishable
// from the raw string.
const stubEncrypt = (t) => 'enc:' + Buffer.from(t, 'utf8').toString('base64');
const BACKUP_EVENT = finalizeEvent(
  {
    kind: 30078,
    created_at: Math.floor(Date.now() / 1000),
    tags: [['d', 'stablekraft:wallet:nwc']],
    content: stubEncrypt(JSON.stringify({ uri: NWC })),
  },
  sk
);

let failures = 0;
/** The parts run side by side: each keeps its lines and prints them at its end. */
const lines = new AsyncLocalStorage();
const say = (line) => lines.getStore().push(line);
const check = (label, ok, detail = '') => {
  say(`  ${ok ? '✅' : '❌'} ${label}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures++;
};

/**
 * @param {object} opts
 * @param {boolean} opts.hasWallet     seed a plain bc:config with an NWC connection (it migrates)
 * @param {boolean} opts.serveBackup   fake relay answers REQ with a backup event
 * @param {boolean} opts.acceptEvents  fake relay ACKs published events
 * @param {boolean} opts.nip44         expose window.nostr.nip44
 * @param {boolean} opts.pendingFlag   arm the post-login offer flag
 * @param {boolean} [opts.manuallyDisconnected] seed the manual-disconnect flag
 * @param {'extension'|'nip46'} opts.loginType
 * A decrypt waits for `window.__approval` when a part sets it: the signer that asks the person.
 */
function seedScript(opts) {
  const bcConfig = opts.hasWallet
    ? { connectorName: 'NWC', connectorType: 'nwc.generic', nwcUrl: NWC }
    : null;
  return `
    const PUBKEY = ${JSON.stringify(PUBKEY)};
    const BACKUP = ${JSON.stringify(BACKUP_EVENT)};
    localStorage.clear();
    // The saved wallet is encrypted in IndexedDB now (lib/lightning/wallet-store.ts), and
    // pages of one probe share a profile: start each page with no saved wallet there
    // either. A delete queued here runs before any open() of the page.
    indexedDB.deleteDatabase('stablekraft-secure');
    localStorage.setItem('nostr_user', JSON.stringify({
      id: 'probe-user', nostrPubkey: PUBKEY, nostrNpub: 'npub1probe',
      displayName: 'Probe', avatar: null, relays: [], loginType: ${JSON.stringify(opts.loginType)},
    }));
    localStorage.setItem('nostr_login_type', ${JSON.stringify(opts.loginType)});
    ${bcConfig ? `localStorage.setItem('bc:config', JSON.stringify(${JSON.stringify(bcConfig)}));` : ''}
    ${opts.pendingFlag ? `localStorage.setItem('nostr_pending_nwc_backup_offer', PUBKEY);` : ''}
    ${opts.manuallyDisconnected ? `localStorage.setItem('wallet_manually_disconnected', 'true');` : ''}

    window.__published = [];
    window.__relaysHit = new Set();

    // Answer the session check the way the server answers it for a valid
    // cookie, so the seeded user stays signed in (see the header). Every other
    // request goes to the server unchanged.
    const realFetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      if (new URL(url, location.href).pathname === '/api/nostr/auth/session') {
        window.__sessionChecks = (window.__sessionChecks || 0) + 1;
        return Promise.resolve(new Response(JSON.stringify({ success: true, userId: 'probe-user' }), {
          status: 200, headers: { 'Content-Type': 'application/json' },
        }));
      }
      return realFetch(input, init);
    };

    // Fake relay that speaks enough of the protocol to be meaningful: it answers
    // REQ (optionally with the backup) and ACKs EVENT so publishes are observable.
    class FakeWS {
      constructor(url) {
        this.url = url; this.readyState = 0;
        setTimeout(() => { this.readyState = 1; this.onopen && this.onopen({}); }, 5);
      }
      send(raw) {
        let msg; try { msg = JSON.parse(raw); } catch { return; }
        if (msg[0] === 'REQ') {
          const [, subId, filter = {}] = msg;
          if (${opts.serveBackup ? 'true' : 'false'} && (filter.kinds || []).includes(30078)) {
            this.onmessage && this.onmessage({ data: JSON.stringify(['EVENT', subId, BACKUP]) });
          }
          this.onmessage && this.onmessage({ data: JSON.stringify(['EOSE', subId]) });
        } else if (msg[0] === 'EVENT') {
          if (${opts.acceptEvents ? 'true' : 'false'}) {
            window.__published.push(msg[1]);
            window.__relaysHit.add(this.url);
            this.onmessage && this.onmessage({ data: JSON.stringify(['OK', msg[1].id, true, '']) });
          }
        }
      }
      close() { this.readyState = 3; this.onclose && this.onclose({}); }
      addEventListener() {} removeEventListener() {}
    }
    FakeWS.CONNECTING = 0; FakeWS.OPEN = 1; FakeWS.CLOSING = 2; FakeWS.CLOSED = 3;
    window.WebSocket = FakeWS;

    window.nostr = {
      getPublicKey: async () => PUBKEY,
      signEvent: async (e) => ({ ...e, id: 'd'.repeat(64), sig: 's'.repeat(128), pubkey: PUBKEY }),
      ${opts.nip44
        ? `nip44: {
             encrypt: async (_p, t) => 'enc:' + btoa(unescape(encodeURIComponent(t))),
             decrypt: async (_p, c) => (window.__asked = (window.__asked || 0) + 1, await window.__approval, decodeURIComponent(escape(atob(String(c).replace(/^enc:/, ''))))),
           },`
        : ''}
    };
    window.webln = {
      enable: async () => {}, getInfo: async () => ({ node: { alias: 'probe' }, methods: ['keysend'] }),
      getBalance: async () => ({ balance: 1 }), keysend: async () => ({ preimage: 'p' }),
    };
  `;
}

async function openPage(browser, opts) {
  const page = await (await browser.createBrowserContext()).newPage(); // a storage of its own
  await page.setViewport({ width: 1280, height: 900 });
  const clock = await pageClock(page);
  await page.evaluateOnNewDocument(new Function(seedScript(opts)));
  await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 60000 });
  await page.waitForSelector('button[title="User Menu"]', { timeout: 30000 });
  return { page, clock };
}

const clickByText = (page, text) =>
  page.evaluate((t) => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent?.includes(t));
    if (b) { b.click(); return true; }
    return false;
  }, text);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Wait until `test` is true in the page: `ms` on the page's clock, moved at 10 times the speed, then at most
 * `ms` in real time, for a machine that needs longer to load a chunk. The check after it still judges.
 */
async function until({ page, clock }, test, ms, ...args) {
  const holds = () => page.evaluate(test, ...args).catch(() => false);
  if ((await clock.skipUntil(holds, ms, { rate: 10 })) !== null) return;
  for (const end = Date.now() + ms; Date.now() < end && !(await holds()); ) await wait(100);
}

/** `ms` on the page's clock in which something must NOT happen, then a moment of real time. */
async function quiet({ clock }, ms) {
  await clock.skip(ms, { rate: 10 });
  await wait(REST_MS);
}

/**
 * The seeded user must still be signed in, or every check after this one tests
 * a signed-out page: nothing to click, nothing published, nothing restored.
 */
async function checkSignedIn(page) {
  const s = await page.evaluate(() => ({
    user: !!localStorage.getItem('nostr_user'),
    answered: window.__sessionChecks || 0,
  }));
  check(
    'the seeded user is still signed in',
    s.user,
    s.user ? '' : `the app cleared nostr_user (session checks answered by the probe: ${s.answered}) — see the header`
  );
}

/** Open the account menu and check that it is the signed-in one. */
async function openMenu({ page, clock }, wallet) {
  await page.click('button[title="User Menu"]');
  await until({ page, clock }, (want) => {
    const rows = [...document.querySelectorAll('button, a')].map((b) => b.textContent?.trim());
    return want.every((row) => rows.includes(row));
  }, 10000, ['Logout', ...(wallet ? ['Disconnect Wallet'] : [])]);
  const rows = await page.evaluate(() =>
    [...document.querySelectorAll('button, a')].map((b) => b.textContent?.trim() || '')
  );
  check(
    'the menu is the signed-in one (it has Logout)',
    rows.includes('Logout'),
    rows.some((t) => t.includes('Sign in with Nostr'))
      ? 'it offers "Sign in with Nostr": the app signed the seeded user out — see the header'
      : ''
  );
  return rows;
}

/** The row stands there from the start, but it cannot be pressed while it says "Checking…". */
const backupRowReady = () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('NWC Backup') && !b.disabled);

/** Click a button by its text, and fail by name when it is not there. */
async function clickRow(page, text) {
  const ok = await clickByText(page, text);
  check(`"${text}" is there to click`, ok);
  return ok;
}

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  // No 1.4 GB code-sign copy of Chrome on macOS: a killed probe leaves one (measured 2026-11-11).
  // puppeteer merges this into its own --disable-features list.
  args: ['--mute-audio', ...sandboxArgs(), '--disable-features=MacAppCodeSignClone'],
});

const parts = [
  // ── 1. The save actually reaches relays ────────────────────────────────
  async () => {
    say('\n=== save publishes to relays ===');
    const tab = await openPage(browser, {
      hasWallet: true, serveBackup: false, acceptEvents: true, nip44: true,
      pendingFlag: false, loginType: 'extension',
    });
    const { page } = tab;
    await openMenu(tab, true);
    await until(tab, backupRowReady, 10000);
    await clickRow(page, 'NWC Backup');
    await until(tab, () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Save to Nostr')), 5000);
    await clickRow(page, 'Save to Nostr');
    await until(tab, () => window.__published.some((e) => e.kind === 30078) && window.__relaysHit.size > 1, 8000);
    await quiet(tab, 8000); // nothing in plain text may follow
    const s = await page.evaluate(() => ({
      published: window.__published.map((e) => ({ kind: e.kind, content: e.content })),
      relays: window.__relaysHit.size,
    }));
    check('backup event reached at least one relay', s.published.some((e) => e.kind === 30078));
    check('reached more than one relay', s.relays > 1, `${s.relays} relays`);
    check(
      'no plaintext connection string was transmitted',
      !s.published.some((e) => String(e.content).includes('nostr+walletconnect://'))
    );
    check(
      'published content is the encrypt output',
      s.published.some((e) => String(e.content).startsWith('enc:'))
    );
    await page.close();
  },

  // ── 2. A save that reaches nothing must not claim success ──────────────
  async () => {
    say('\n=== save with every relay refusing ===');
    const tab = await openPage(browser, {
      hasWallet: true, serveBackup: false, acceptEvents: false, nip44: true,
      pendingFlag: false, loginType: 'extension',
    });
    const { page } = tab;
    await openMenu(tab, true);
    await until(tab, backupRowReady, 10000);
    await clickRow(page, 'NWC Backup');
    await until(tab, () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Save to Nostr')), 5000);
    await clickRow(page, 'Save to Nostr');
    await until(tab, () => /could not|couldn/i.test(document.querySelector('[role="dialog"]')?.innerText || ''), 10000);
    await quiet(tab, 10000); // and it stays so
    const s = await page.evaluate(() => ({
      published: window.__published.length,
      dialogOpen: !!document.querySelector('[role="dialog"][aria-label="Connect a Lightning wallet"]'),
      text: document.querySelector('[role="dialog"]')?.innerText || '',
    }));
    check('nothing was published', s.published === 0);
    check('modal stays open rather than reporting success', s.dialogOpen);
    check('an error is shown', /could not|couldn|relay/i.test(s.text));
    await page.close();
  },

  // ── 3. Auto-restore on sign-in when this device has no wallet ──────────
  async () => {
    say('\n=== auto-restore after sign-in ===');
    const tab = await openPage(browser, {
      hasWallet: false, serveBackup: true, acceptEvents: true, nip44: true,
      pendingFlag: true, loginType: 'extension',
    });
    const { page } = tab;
    await until(tab, () => (localStorage.getItem('sk_wallet_meta') || '').includes('nwc'), 16000);
    await quiet(tab, 2000);
    await checkSignedIn(page);
    const s = await page.evaluate(() => ({
      bc: localStorage.getItem('bc:config'),
      meta: localStorage.getItem('sk_wallet_meta'),
    }));
    // Saved encrypted (sk_wallet_meta marks it), never as plain bc:config.
    check('wallet restored from the backup', !!s.meta && s.meta.includes('nwc'), `meta=${s.meta}`);
    check('no plain copy of the connection string', !s.bc);
    await page.close();
  },

  // ── 4. A deliberate disconnect is not undone when no backup exists ─────
  //      (regression: the manual-disconnect flag used to be cleared before the
  //      existence check, silently reconnecting an extension wallet.)
  async () => {
    say('\n=== no backup: manual disconnect survives sign-in ===');
    // Seeded in the page-init script, not set afterwards: evaluateOnNewDocument
    // re-runs localStorage.clear() on every navigation, so a post-load write
    // followed by a reload silently vanished.
    const tab = await openPage(browser, {
      hasWallet: false, serveBackup: false, acceptEvents: true, nip44: true,
      pendingFlag: true, manuallyDisconnected: true, loginType: 'extension',
    });
    const { page } = tab;
    // The app takes the flag away when it starts to look for a backup.
    await until(tab, () => !localStorage.getItem('nostr_pending_nwc_backup_offer'), 16000);
    await quiet(tab, 16000);
    await checkSignedIn(page);
    const s = await page.evaluate(() => ({
      flag: localStorage.getItem('wallet_manually_disconnected'),
      bc: localStorage.getItem('bc:config'),
      meta: localStorage.getItem('sk_wallet_meta'),
    }));
    check('manual-disconnect flag untouched', s.flag === 'true', `flag=${s.flag}`);
    check('no wallet silently connected', !s.bc && !s.meta);
    await page.close();
  },

  // ── 5. A signer that cannot encrypt hides the feature ──────────────────
  async () => {
    say('\n=== signer without nip44 ===');
    const tab = await openPage(browser, {
      hasWallet: true, serveBackup: true, acceptEvents: true, nip44: false,
      pendingFlag: false, loginType: 'extension',
    });
    const { page } = tab;
    const rows = await openMenu(tab, true);
    // The row lives in the connected-wallet group. Without that group the
    // "hidden" check below would pass for the wrong reason.
    check('the connected-wallet rows render', rows.includes('Disconnect Wallet'));
    await quiet(tab, 6000);
    const s = await page.evaluate(() => ({ text: document.body.innerText }));
    check('NWC Backup row is hidden', !s.text.includes('NWC Backup'));
    await page.close();
  },

  // ── 6. A sign-out ends a restore that waits for the signer, and takes a pasted string ──
  ...[false, true].map((signsOut) => async () => {
    say(`\n=== a restore that waits for the signer${signsOut ? ', and a sign-out before the approval' : ''} ===`);
    const tab = await openPage(browser, {
      hasWallet: false, serveBackup: true, acceptEvents: true, nip44: true,
      pendingFlag: false, manuallyDisconnected: true, loginType: 'extension',
    });
    const { page } = tab;
    const dialog = '[role="dialog"][aria-label="Connect a Lightning wallet"]';
    const openPicker = async () => {
      await clickRow(page, 'Connect Lightning Wallet');
      await until(tab, (d) => !!document.querySelector(d), 10000, dialog);
    };
    const field = async () => {
      // The dialog opens on the view that it closed with, and goes to the rows right after.
      await until(tab, () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Nostr Wallet Connect')), 5000);
      await clickRow(page, 'Nostr Wallet Connect');
      await until(tab, () => !!document.querySelector('#nwc-uri'), 5000);
      return page.evaluate(() => document.querySelector('#nwc-uri')?.value);
    };
    const close = async () => {
      await page.keyboard.press('Escape');
      await until(tab, (d) => !document.querySelector(d), 5000, dialog);
    };
    await openMenu(tab);
    await openPicker();
    await field();
    await page.type('#nwc-uri', 'pasted text');
    await close();
    await openMenu(tab);
    await openPicker();
    check('the pasted text is still there for the same person', (await field()) === 'pasted text');
    await close();
    await openMenu(tab);
    await openPicker();
    await until(tab, () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Saved wallet')), 10000);
    await page.evaluate(() => { window.__approval = new Promise((go) => { window.__approve = go; }); });
    await clickRow(page, 'Saved wallet');
    await until(tab, () => window.__asked === 1, 10000);
    check('the signer was asked once', (await page.evaluate(() => window.__asked)) === 1);
    await close();
    if (signsOut) {
      await openMenu(tab);
      await clickRow(page, 'Logout');
      await until(tab, () => !localStorage.getItem('nostr_user'), 5000);
      await page.evaluate(() => { if (!document.querySelector('#sk-user-menu')) document.querySelector('button[title="User Menu"]').click(); });
      await until(tab, () => [...document.querySelectorAll('button')].some((b) => b.textContent?.includes('Connect Lightning Wallet')), 5000);
      await openPicker();
      const left = await field();
      check('the pasted text is gone', left === '', left);
      await close();
    }
    await page.evaluate(() => window.__approve());
    if (!signsOut) await until(tab, () => !!localStorage.getItem('sk_wallet_meta'), 16000);
    await quiet(tab, 4000);
    const meta = await page.evaluate(() => localStorage.getItem('sk_wallet_meta'));
    check(signsOut ? 'no wallet connects after the sign-out' : 'the wallet connects', !!meta === !signsOut, `meta=${meta}`);
    await page.close();
  }),
];
try {
  await Promise.all(parts.map((part) => lines.run([], async () => {
    try { await part(); } catch (err) { check(`aborted: ${err?.stack || err}`, false); }
    console.log(lines.getStore().join('\n'));
  })));
} finally {
  await browser.close();
}

console.log(failures === 0 ? '\n✅ ALL PROBES PASS' : `\n❌ ${failures} check(s) failed`);
process.exit(failures === 0 ? 0 : 1);
