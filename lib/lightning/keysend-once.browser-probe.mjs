/**
 * The boost modal in a real browser, with a fake wallet: each keysend row is sent at most once, an
 * unconfirmed keysend is reported as "may have been paid", and a row whose routing record the feed
 * gives as a reserved record is not sent at all. NO payment leaves the machine: `window.webln` is a
 * stub, and every LNURL, BoostBox, log-boost and client-log request is answered in the page. Only
 * the page and its read APIs reach the server.
 *
 *   PROBE_ORIGIN=http://127.0.0.1:5135 PROBE_PAGE=/album/<slug> \
 *   PROBE_NODE_UNKNOWN=<pubkey> PROBE_NODE_ROUTED=<pubkey> PROBE_NODE_RESERVED=<pubkey> \
 *   node lib/lightning/keysend-once.browser-probe.mjs
 *
 * PROBE_PAGE must show a Boost button whose split has three node rows: PROBE_NODE_UNKNOWN (no
 * routing record), PROBE_NODE_ROUTED (customKey 696969) and PROBE_NODE_RESERVED (customKey 7629169,
 * a record the app writes itself). Start the server with its own ADMIN_SECRET (CLAUDE.md,
 * *Boundaries*): .env.local points at the production database, which this probe only reads.
 *
 * Two passes on the same page:
 *   unknown: the wallet throws "timeout" for every keysend. Each row gets exactly one keysend call,
 *            and the dialog and the boost report say the payment may have been paid. (When some
 *            rows are paid, the boost shows as sent, as before; the report lists the other rows.)
 *   clean:   the wallet pays every keysend. PROBE_NODE_ROUTED gets one keysend that carries its
 *            routing record 696969; PROBE_NODE_RESERVED gets none, and the report names the refusal.
 * Optional: PROBE_SHOTS=<dir> saves the dialog after the unknown pass at desktop and phone width.
 */
import { createRequire } from 'module';
import { rmSync, writeFileSync } from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ORIGIN = process.env.PROBE_ORIGIN || 'http://127.0.0.1:5135';
const PAGE = process.env.PROBE_PAGE;
const AMOUNT = Number(process.env.PROBE_AMOUNT || 100);
const NODE_UNKNOWN = process.env.PROBE_NODE_UNKNOWN;
const NODE_ROUTED = process.env.PROBE_NODE_ROUTED;
const NODE_RESERVED = process.env.PROBE_NODE_RESERVED;
const SHOTS = process.env.PROBE_SHOTS;
const UNKNOWN_TEXT = 'may have been paid';
const REFUSED_TEXT = 'payment record that is not valid';

if (!PAGE || !NODE_UNKNOWN || !NODE_ROUTED || !NODE_RESERVED) {
  console.error('Set PROBE_PAGE, PROBE_NODE_UNKNOWN, PROBE_NODE_ROUTED and PROBE_NODE_RESERVED.');
  process.exit(2);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function seed(throwFor) {
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__pay = { keysend: [], sendPayment: [] };
  window.webln = {
    enabled: true,
    enable: async () => {},
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: async (args) => {
      window.__pay.keysend.push(JSON.parse(JSON.stringify(args)));
      if (throwFor) throw new Error('timeout');
      return { preimage: 'aa'.repeat(32) };
    },
    sendPayment: async (pr) => { window.__pay.sendPayment.push(pr); return { preimage: 'bb'.repeat(32) }; },
  };
}

const profile = `${process.env.TMPDIR || '/tmp'}/chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'probe'}-keysend-once`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: profile,
  args: ['--mute-audio', '--disable-features=MacAppCodeSignClone'],
});

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

async function boostOnce(mode) {
  const logBoost = [];
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 800 });
  await page.evaluateOnNewDocument(seed, mode === 'unknown');
  page.on('console', (m) => { const t = m.text(); if (/Keysend|keysend|Routing record|Boost|boost/.test(t)) console.log('  [page]', t.slice(0, 200)); });

  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    const json = (body) => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch {}
    if (url.includes('/api/lightning/boostbox')) return json({ desc: 'boostbox-desc', url: 'https://boostbox.invalid/1' });
    if (url.includes('/api/lightning/log-boost')) { logBoost.push(body); return json({ success: true }); }
    if (url.includes('/api/client-log')) return json({ ok: true });
    if (url.includes('/api/lightning/lnurl/') || url.includes('api.getalby.com') || url.includes('/.well-known/')) return req.respond({ status: 404, body: '' });
    return req.continue();
  });

  try {
    await page.goto(ORIGIN + PAGE, { waitUntil: 'networkidle2', timeout: 180000 });
    await wait(2000);
    await page.waitForSelector('[aria-label="Send a boost"], button[title="Send a boost"]', { timeout: 30000 });
    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('[aria-label="Send a boost"], button[title="Send a boost"]')]
        .find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (!button) return false;
      button.click();
      return true;
    });
    check(opened, `${mode}: opened the boost dialog`);
    const amountInput = 'input[placeholder="Enter amount in sats"]';
    await page.waitForSelector(amountInput, { timeout: 15000 });
    await page.click(amountInput, { clickCount: 3 });
    await page.type(amountInput, String(AMOUNT));
    await wait(500);
    const sent = await page.evaluate((amount) => {
      const button = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes(`Send ${amount} sats`));
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }, AMOUNT);
    check(sent, `${mode}: clicked "Send ${AMOUNT} sats"`);

    for (let i = 0; i < 60 && logBoost.length === 0; i++) await wait(1000);
    // Long enough for any retry of the old code (its delays were 2-8 s) to show.
    await wait(12000);

    const pay = await page.evaluate(() => window.__pay);
    const pageText = await page.evaluate(() => document.body.innerText);
    const reports = JSON.stringify(logBoost);
    const to = (node) => pay.keysend.filter((k) => k.destination === node);
    console.log(`  ${mode}: wallet saw ${pay.keysend.length} keysend(s): ${pay.keysend.map((k) => `${k.destination.slice(0, 6)} [${Object.keys(k.customRecords || {}).join(',')}]`).join(' | ')}; ${logBoost.length} report(s)`);

    check(logBoost.length > 0, `${mode}: the boost was reported`);
    check(to(NODE_RESERVED).length === 0, `${mode}: no keysend to the row with a reserved record (${to(NODE_RESERVED).length})`);
    check(pay.keysend.every((k) => !Object.keys(k.customRecords || {}).some((key) => key === '7629169') || k.customRecords['7629169'] !== '{"value_msat_total":1}'),
      `${mode}: no keysend carries the feed's value in record 7629169`);
    check(to(NODE_ROUTED).length === 1 && to(NODE_ROUTED)[0].customRecords?.['696969'] === 'probeAccount01',
      `${mode}: one keysend to the routed row, with its routing record (${to(NODE_ROUTED).length})`);
    check(reports.includes(REFUSED_TEXT), `${mode}: the report names the refused record`);
    if (mode === 'unknown') {
      check(to(NODE_UNKNOWN).length === 1, `unknown: exactly one keysend to the unconfirmed row (${to(NODE_UNKNOWN).length})`);
      check(reports.includes(UNKNOWN_TEXT), 'unknown: the report says the payment may have been paid');
      check(pageText.includes(UNKNOWN_TEXT), 'unknown: the dialog says the payment may have been paid');
      if (SHOTS) {
        await page.screenshot({ path: `${SHOTS}/boost-unconfirmed-desktop.png` });
        const cdp = await page.target().createCDPSession();
        await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
        await wait(800);
        // page.screenshot keeps puppeteer's own viewport; CDP captures the emulated phone screen.
        const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
        writeFileSync(`${SHOTS}/boost-unconfirmed-phone.png`, Buffer.from(shot.data, 'base64'));
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(overflow <= 0, `unknown: no horizontal overflow at 390 px (${overflow})`);
      }
    } else {
      check(to(NODE_UNKNOWN).length === 1, `clean: one keysend to the plain row (${to(NODE_UNKNOWN).length})`);
      check(!reports.includes(UNKNOWN_TEXT), 'clean: no unconfirmed payment in the report');
    }
  } finally {
    await page.close();
  }
}

try {
  await boostOnce('unknown');
  await boostOnce('clean');
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
