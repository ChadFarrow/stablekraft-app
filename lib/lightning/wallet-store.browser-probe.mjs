/**
 * Browser probe for secrets at rest: the NWC connection (lib/lightning/wallet-store.ts)
 * and the NIP-46 app keys (lib/nostr/nip46-app-keys.ts), both encrypted with
 * lib/secure-store.ts since the 2026-12-15 security review.
 *
 * The logic is unit-tested (wallet-store.test.ts, nip46-app-keys.test.ts,
 * secure-store.test.ts). This drives the real app, because what matters is the order of
 * things at page load — the migration must run before bitcoin-connect is imported, which
 * reconnects from plain `bc:config` at module load — and the real IndexedDB:
 *
 *   1. migration: a plain `bc:config` and plain NIP-46 keys (with ten old ones) move into
 *      the encrypted store; no secret is left in localStorage or sessionStorage; the
 *      wallet reconnects; the NIP-46 key is the SAME key (no re-pair); a reload
 *      reconnects again from the encrypted copy;
 *   2. a fresh connect through the picker (with the budget/revoke line) is stored
 *      encrypted and survives a reload;
 *   3. Disconnect deletes every local copy, says how to revoke, and a reload does not
 *      reconnect;
 *   4. Data Saver: a saved wallet still reconnects; with none, the library loads only when
 *      the picker opens, and that connect is stored encrypted too;
 *   5. a link with an NWC string in the hash (#/?nwc=…) connects nothing: the saved record
 *      stays the user's own.
 *
 * Every connection string and key is made up at run time; the wallet relay is a fake
 * socket in the page. No payment, no real relay.
 *
 * Run:
 *   npm run dev -- -p 5101          # in another shell (a LOCAL database: see CLAUDE.md)
 *   PROBE_ORIGIN=http://localhost:5101 node lib/lightning/wallet-store.browser-probe.mjs
 *
 * The origin must be a secure context (localhost is): `crypto.subtle` does not exist on
 * `http://<lan-ip>`, and there the store is off by design.
 */

import { findChrome, sandboxArgs } from '../probe-chrome.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createRequire } from 'module';
import { REST_MS, pageClock } from '../../scripts/page-clock.mjs';
import { randomBytes } from 'node:crypto';
const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const ORIGIN = process.env.PROBE_ORIGIN || 'http://localhost:3000';

const hex = (n) => randomBytes(n).toString('hex');
const NWC_SECRET = hex(32);
const NWC = ['nostr+walletconnect://', hex(32), '?relay=wss%3A%2F%2Fr.example&secret=', NWC_SECRET].join('');
const APP_KEYS = Array.from({ length: 10 }, (_, i) => ({ privateKey: hex(32), publicKey: hex(32), createdAt: 1000 - i }));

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

/** Seeds only on the first load of a context, so a reload sees what the app left behind. */
function seedScript({ legacyWallet, legacyKeys, dataSaver = false }) {
  return `
    if (!localStorage.getItem('__probe_seeded')) {
      localStorage.setItem('__probe_seeded', '1');
      ${dataSaver ? `localStorage.setItem('sk_data_saver', '1');` : ''}
      ${legacyWallet ? `localStorage.setItem('bc:config', ${JSON.stringify(JSON.stringify({ connectorName: 'NWC', connectorType: 'nwc.generic', nwcUrl: NWC }))});` : ''}
      ${legacyKeys ? `
        localStorage.setItem('nostr_nip46_app_keypair', ${JSON.stringify(JSON.stringify(APP_KEYS[0]))});
        localStorage.setItem('nostr_nip46_app_keypair_history', ${JSON.stringify(JSON.stringify(APP_KEYS))});` : ''}
    }
    // A relay that answers enough of the protocol for the NWC connector to come up.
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
}

/** Everything the page holds outside IndexedDB, and what IndexedDB holds. */
async function inspect(page) {
  return page.evaluate(async () => {
    const dump = (s) => Object.fromEntries(Object.keys(s).map((k) => [k, s.getItem(k)]));
    const local = dump(localStorage);
    const session = dump(sessionStorage);
    const idb = await new Promise((resolve) => {
      const req = indexedDB.open('stablekraft-secure');
      req.onerror = () => resolve({ error: String(req.error) });
      req.onsuccess = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('kv')) { db.close(); resolve({ keys: [] }); return; }
        const tx = db.transaction('kv', 'readonly');
        const store = tx.objectStore('kv');
        const keysReq = store.getAllKeys();
        const wrapReq = store.get('wrap-key');
        const nip46Req = store.get('secret:nip46-app-keys');
        tx.oncomplete = async () => {
          const wrap = wrapReq.result;
          let exportable = null;
          let nip46 = null;
          if (wrap) {
            try { await crypto.subtle.exportKey('raw', wrap); exportable = true; } catch { exportable = false; }
            const rec = nip46Req.result;
            if (rec) {
              const plain = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, wrap, rec.ct);
              nip46 = JSON.parse(new TextDecoder().decode(plain));
            }
          }
          db.close();
          resolve({ keys: keysReq.result, extractable: wrap ? wrap.extractable : null, exportable, nip46 });
        };
      };
    });
    return { local, session, idb };
  });
}

function noSecretsOutsideIdb(state, secrets, label) {
  const text = JSON.stringify([state.local, state.session]);
  const found = secrets.filter((s) => text.includes(s));
  check(`${label}: no secret in localStorage or sessionStorage`, found.length === 0, found.length ? `${found.length} found` : '');
}

async function openContext(browser, seed) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  clocks.set(page, await pageClock(page));
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(new Function(seedScript(seed)));
  return { context, page, logs };
}

async function waitForLog(logs, needle, ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (logs.some((l) => l.includes(needle))) return true;
    await wait(100);
  }
  return false;
}

const clickByText = (page, text, selector = 'button') =>
  page.evaluate(
    (t, sel) => {
      const b = [...document.querySelectorAll(sel)].find((x) => x.textContent?.includes(t));
      if (b) { b.click(); return true; }
      return false;
    },
    text,
    selector
  );

const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  args: ['--mute-audio', ...sandboxArgs(), '--disable-features=MacAppCodeSignClone'],
});

const sections = [
  // ── 1. Migration of plain copies ───────────────────────────────────────
  async () => {
    say('\n=== 1. plain bc:config and plain NIP-46 keys migrate on load ===');
    const { context, page, logs } = await openContext(browser, { legacyWallet: true, legacyKeys: true });
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    check('the wallet reconnects after the migration', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    await pass(page, 3000);
    const s = await inspect(page);
    check('bc:config is gone', s.local['bc:config'] === undefined);
    check('sk_wallet_meta marks the saved wallet', (s.local.sk_wallet_meta || '').includes('nwc'), s.local.sk_wallet_meta);
    check('plain NIP-46 keys are gone', s.local.nostr_nip46_app_keypair === undefined && s.local.nostr_nip46_app_keypair_history === undefined);
    check('the NIP-46 marker is set', s.local.sk_nip46_keys_encrypted === '1');
    check(
      'IndexedDB holds the wrap key and both records',
      ['wrap-key', 'secret:wallet-config', 'secret:nip46-app-keys'].every((k) => (s.idb.keys || []).includes(k)),
      JSON.stringify(s.idb.keys)
    );
    check('the wrap key is non-extractable', s.idb.extractable === false && s.idb.exportable === false);
    check('the NIP-46 key is the SAME key (no re-pair)', s.idb.nip46?.current?.privateKey === APP_KEYS[0].privateKey);
    check('NIP-46 history keeps the current key + 1 older', s.idb.nip46?.history?.length === 2, `${s.idb.nip46?.history?.length}`);
    noSecretsOutsideIdb(s, [NWC_SECRET, ...APP_KEYS.map((k) => k.privateKey)], 'after migration');

    logs.length = 0;
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    check('after a reload the wallet reconnects from the encrypted copy', await waitForLog(logs, 'Reconnecting the saved wallet', 30000));
    check('…and the connection comes up', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    const r = await inspect(page);
    check('still no plain bc:config after the reload', r.local['bc:config'] === undefined);
    noSecretsOutsideIdb(r, [NWC_SECRET, ...APP_KEYS.map((k) => k.privateKey)], 'after reload');
    await context.close();
  },

  // ── 2 + 3. Fresh connect through the picker, reload, Disconnect ────────
  async () => {
    say('\n=== 2. a fresh NWC connect is stored encrypted and survives a reload ===');
    const { context, page, logs } = await openContext(browser, { legacyWallet: false, legacyKeys: false });
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.waitForSelector('button[title="User Menu"]', { timeout: 30000 });
    await page.click('button[title="User Menu"]');
    await pass(page, 1500);
    check('"Connect Lightning Wallet" is in the menu', await clickByText(page, 'Connect Lightning Wallet'));
    await pass(page, 1500);
    check('"Nostr Wallet Connect" row is in the picker', await clickByText(page, 'Nostr Wallet Connect'));
    await page.waitForSelector('#nwc-uri', { timeout: 10000 });
    const advice = await page.$eval('#nwc-uri-advice', (el) => el.textContent || '').catch(() => '');
    check('the budget + revoke line is shown', /budget/i.test(advice) && /revoke/i.test(advice), advice.trim());
    await page.type('#nwc-uri', NWC);
    check('Connect is clickable', await clickByText(page, 'Connect'));
    check('the wallet connects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    await pass(page, 2000);
    const s = await inspect(page);
    check('no plain bc:config was written', s.local['bc:config'] === undefined);
    check('sk_wallet_meta marks the saved wallet', (s.local.sk_wallet_meta || '').includes('nwc'));
    check('IndexedDB holds the wallet record', (s.idb.keys || []).includes('secret:wallet-config'));
    noSecretsOutsideIdb(s, [NWC_SECRET], 'after connect');

    logs.length = 0;
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    check('after a reload the wallet reconnects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));

    say('\n=== 3. Disconnect deletes every local copy ===');
    await page.waitForSelector('button[title="User Menu"]', { timeout: 30000 });
    await page.click('button[title="User Menu"]');
    await pass(page, 1500);
    check('"Disconnect Wallet" is in the menu', await clickByText(page, 'Disconnect Wallet'));
    await pass(page, 2500);
    const toast = await page.evaluate(() => document.body.innerText);
    check('the revoke hint is shown', /delete the StableKraft connection in your wallet/i.test(toast));
    const d = await inspect(page);
    check('sk_wallet_meta is gone', d.local.sk_wallet_meta === undefined);
    check('the wallet record is gone from IndexedDB', !(d.idb.keys || []).includes('secret:wallet-config'), JSON.stringify(d.idb.keys));
    check('no plain bc:config', d.local['bc:config'] === undefined);

    logs.length = 0;
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    await pass(page, 6000);
    const reconnected = logs.filter((l) => l.includes('Bitcoin Connect: onConnected event') || l.includes('Reconnecting the saved wallet'));
    check('after a reload nothing reconnects', reconnected.length === 0, reconnected.join(' | ').slice(0, 300));
    if (reconnected.length && process.env.PROBE_DEBUG) console.log(logs.filter((l) => /wallet|Wallet|Bitcoin|NWC|bc:/.test(l)).join('\n'));
    await context.close();
  },

  // ── 4. Data Saver: a saved wallet still reconnects; with none the library waits ──
  async () => {
    say('\n=== 4. Data Saver on ===');
    const { context, page, logs } = await openContext(browser, { legacyWallet: true, legacyKeys: false, dataSaver: true });
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    check('a plain bc:config still migrates and reconnects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    logs.length = 0;
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    check('after a reload the encrypted wallet reconnects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    const s = await inspect(page);
    check('no plain bc:config', s.local['bc:config'] === undefined);
    noSecretsOutsideIdb(s, [NWC_SECRET], 'Data Saver');
    await context.close();

    const fresh = await openContext(browser, { legacyWallet: false, legacyKeys: false, dataSaver: true });
    await fresh.page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    await pass(fresh.page, 3000);
    check('no wallet: the library is deferred', fresh.logs.some((l) => l.includes('Data Saver: deferring Bitcoin Connect')));
    const db = await fresh.page.evaluate(() => indexedDB.databases().then((d) => d.map((x) => x.name)));
    check('no wallet: the migration made no database', !db.includes('stablekraft-secure'), JSON.stringify(db));
    await fresh.page.waitForSelector('button[title="User Menu"]', { timeout: 30000 });
    await fresh.page.click('button[title="User Menu"]');
    await pass(fresh.page, 1500);
    await clickByText(fresh.page, 'Connect Lightning Wallet');
    await pass(fresh.page, 1500);
    await clickByText(fresh.page, 'Nostr Wallet Connect');
    await fresh.page.waitForSelector('#nwc-uri', { timeout: 15000 });
    await fresh.page.type('#nwc-uri', NWC);
    await clickByText(fresh.page, 'Connect');
    check('the picker connects after the deferred load', await waitForLog(fresh.logs, 'Bitcoin Connect: onConnected event', 30000));
    await pass(fresh.page, 2000);
    const f = await inspect(fresh.page);
    check('the new connection is stored encrypted', (f.idb.keys || []).includes('secret:wallet-config') && f.local['bc:config'] === undefined);
    noSecretsOutsideIdb(f, [NWC_SECRET], 'Data Saver connect');
    await fresh.context.close();
  },

  // ── 5. A link with an NWC string in the hash connects nothing ─────────────
  //      bitcoin-connect's autoConnect (on by default) connects to #/?nwc=… in init(). With a
  //      saved wallet that raced the reconnect, and the first connect to finish was saved.
  async () => {
    say('\n=== 5. #/?nwc= in the URL is ignored ===');
    const OTHER_SECRET = hex(32);
    const OTHER = ['nostr+walletconnect://', hex(32), '?relay=wss%3A%2F%2Fr.example&secret=', OTHER_SECRET].join('');
    const { context, page, logs } = await openContext(browser, { legacyWallet: true, legacyKeys: false });
    await page.goto(ORIGIN, { waitUntil: 'networkidle2', timeout: 90000 });
    check('the saved wallet connects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    logs.length = 0;
    await page.goto(`${ORIGIN}/#/?nwc=${encodeURIComponent(OTHER)}`, { waitUntil: 'networkidle2', timeout: 90000 });
    await page.reload({ waitUntil: 'networkidle2', timeout: 90000 });
    check('after a load with the hash link, the saved wallet reconnects', await waitForLog(logs, 'Bitcoin Connect: onConnected event', 30000));
    await pass(page, 3000);
    const saved = await page.evaluate(async () => {
      const db = await new Promise((ok, no) => { const r = indexedDB.open('stablekraft-secure'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      const get = (id) => new Promise((ok, no) => { const r = db.transaction('kv').objectStore('kv').get(id); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
      const wrap = await get('wrap-key');
      const rec = await get('secret:wallet-config');
      db.close();
      if (!wrap || !rec) return null;
      return new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, wrap, rec.ct));
    });
    check('the saved record is still the user\'s wallet', !!saved && saved.includes(NWC_SECRET) && !saved.includes(OTHER_SECRET));
    const st = await inspect(page);
    noSecretsOutsideIdb(st, [NWC_SECRET, OTHER_SECRET], 'hash link');
    await context.close();
  },
];
try {
  await Promise.all(sections.map((section) => lines.run([], async () => {
    try { await section(); } catch (err) { check(`aborted: ${err?.stack || err}`, false); }
    console.log(lines.getStore().join('\n'));
  })));
} finally {
  await browser.close();
}

console.log(failures ? `\n❌ ${failures} check(s) failed` : '\n✅ all checks passed');
process.exit(failures ? 1 : 0);
