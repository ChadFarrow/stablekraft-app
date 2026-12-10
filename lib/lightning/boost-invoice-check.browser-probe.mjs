/**
 * The boost modal in a real browser, with a fake wallet: a boost whose LNURL rows answer with an
 * invoice for another amount pays none of them, and the same boost with correct invoices pays each
 * one once. NO payment leaves the machine: `window.webln` is a stub, and every LNURL, BoostBox,
 * log-boost and client-log request is answered in the page. Only the page and its read APIs reach
 * the server.
 *
 *   PROBE_ORIGIN=http://127.0.0.1:5133 PROBE_PAGE=/album/<slug> node lib/lightning/boost-invoice-check.browser-probe.mjs
 *
 * PROBE_PAGE must show a Boost button whose split has at least one Lightning Address row. Start the
 * server with its own ADMIN_SECRET (CLAUDE.md, *Boundaries*): .env.local points at the production
 * database, which this probe only reads.
 *
 * Two passes on the same page:
 *   wrong: every invoice is for 1000 times the amount asked for. No sendPayment call at all; the
 *          refusal text reaches the boost report (error, failedRecipients or feeError).
 *   right: every invoice is for exactly the amount asked for. One sendPayment per invoice, each
 *          with the invoice handed out for that request.
 */
import { createRequire } from 'module';
import { rmSync } from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { bech32 } = require('bech32');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ORIGIN = process.env.PROBE_ORIGIN || 'http://127.0.0.1:5133';
const PAGE = process.env.PROBE_PAGE;
const AMOUNT = Number(process.env.PROBE_AMOUNT || 100);
const REFUSAL = 'does not match the requested amount';

if (!PAGE) {
  console.error('Set PROBE_PAGE to an album page whose split has a Lightning Address row.');
  process.exit(2);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

/** A real-format invoice for `msat`; its data part is filler, because the stub wallet never decodes it. */
const invoiceFor = (msat, n) =>
  bech32.encode(`lnbc${msat % 1000 === 0 ? `${(msat / 1000) * 10}n` : `${msat * 10}p`}`, Array.from({ length: 300 }, (_, i) => (i * 7 + n) % 32), 2000);

function seed() {
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__pay = { keysend: [], sendPayment: [] };
  window.webln = {
    enabled: true,
    enable: async () => {},
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: async (args) => { window.__pay.keysend.push(JSON.parse(JSON.stringify(args))); return { preimage: 'aa'.repeat(32) }; },
    sendPayment: async (pr) => { window.__pay.sendPayment.push(pr); return { preimage: 'bb'.repeat(32) }; },
  };
}

const profile = `${process.env.TMPDIR || '/tmp'}/chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'probe'}-boost-invoice`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: profile,
  args: ['--mute-audio', '--disable-features=MacAppCodeSignClone'],
});

let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

async function boostOnce(mode) {
  const stubbed = { resolve: [], invoice: [], logBoost: [], blocked: [] };
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(seed);
  page.on('console', (m) => { const t = m.text(); if (/invoice refused|LNURL|Boost|boost/.test(t)) console.log('  [page]', t.slice(0, 200)); });

  await page.setRequestInterception(true);
  let n = 0;
  page.on('request', (req) => {
    const url = req.url();
    const json = (body) => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch {}
    if (url.includes('/api/lightning/lnurl/resolve')) {
      stubbed.resolve.push(body.address);
      return json({ tag: 'payRequest', callback: `https://lnurl.invalid/cb/${encodeURIComponent(body.address)}`, minSendable: 1000, maxSendable: 100000000000, commentAllowed: 500, metadata: '[["text/plain","probe"]]' });
    }
    if (url.includes('/api/lightning/lnurl/invoice')) {
      const asked = Number(body.amount);
      const pr = invoiceFor(mode === 'wrong' ? asked * 1000 : asked, ++n);
      stubbed.invoice.push({ callback: body.callback, amount: asked, pr });
      return json({ pr });
    }
    if (url.includes('/api/lightning/lnurl/verify')) return json({ settled: false });
    if (url.includes('/api/lightning/boostbox')) return json({ desc: `boostbox-desc-${++n}`, url: `https://boostbox.invalid/${n}` });
    if (url.includes('/api/lightning/log-boost')) { stubbed.logBoost.push(body); return json({ success: true }); }
    if (url.includes('/api/client-log')) return json({ ok: true });
    // No keysend fallback for a Lightning Address: its row goes over LNURL.
    if (url.includes('api.getalby.com') || url.includes('/.well-known/')) { stubbed.blocked.push(url); return req.respond({ status: 404, body: '' }); }
    return req.continue();
  });

  try {
    await page.goto(ORIGIN + PAGE, { waitUntil: 'networkidle2', timeout: 180000 });
    await wait(2000);
    await page.waitForSelector('[aria-label="Send a boost"], button[title="Send a boost"]', { timeout: 30000 });
    // The album-level Boost button: the first one that is on screen (others are hidden variants).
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

    for (let i = 0; i < 60 && stubbed.logBoost.length === 0; i++) await wait(1000);
    await wait(3000);

    const pay = await page.evaluate(() => window.__pay);
    const modalText = await page.evaluate(() => document.body.innerText);
    const reports = JSON.stringify(stubbed.logBoost);
    console.log(`  ${mode}: ${stubbed.invoice.length} invoice(s) for ${stubbed.invoice.map((i) => `${decodeURIComponent(i.callback.split('/cb/')[1])} ${i.amount / 1000} sat`).join(' | ') || '-'}`);
    console.log(`  ${mode}: wallet saw ${pay.keysend.length} keysend(s), ${pay.sendPayment.length} sendPayment(s); ${stubbed.logBoost.length} report(s)`);

    check(stubbed.invoice.length > 0, `${mode}: the boost asked for at least one LNURL invoice`);
    check(stubbed.logBoost.length > 0, `${mode}: the boost was reported`);
    if (mode === 'wrong') {
      check(pay.sendPayment.length === 0, `wrong: no invoice reached the wallet (${pay.sendPayment.length} sendPayment call(s))`);
      check(reports.includes(REFUSAL), 'wrong: the boost report carries the refusal');
      check(modalText.includes(REFUSAL), 'wrong: the page shows the refusal');
    } else {
      check(pay.sendPayment.length === stubbed.invoice.length, `right: one sendPayment per invoice (${pay.sendPayment.length}/${stubbed.invoice.length})`);
      check(stubbed.invoice.every((i) => pay.sendPayment.filter((p) => p === i.pr).length === 1), 'right: each invoice paid exactly once');
      check(!reports.includes(REFUSAL), 'right: no refusal in the report');
    }
  } finally {
    await page.close();
  }
}

try {
  await boostOnce('wrong');
  await boostOnce('right');
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
