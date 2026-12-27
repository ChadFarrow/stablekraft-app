/**
 * The LUD-06 description-hash check in a real browser, with a fake wallet: a Boost button click
 * whose LNURL rows answer with invoices. NO payment leaves the machine: `window.webln` is a stub,
 * and every LNURL, BoostBox, log-boost and client-log request is answered in the page. Only the
 * page and its read APIs reach the server.
 *
 *   PROBE_ORIGIN=http://127.0.0.1:5141 PROBE_PAGE=/album/<slug> node lib/lightning/lnurl-description-hash.browser-probe.mjs
 *
 * PROBE_PAGE must show a Boost button whose split has at least one Lightning Address row. Start the
 * server with its own ADMIN_SECRET (CLAUDE.md, *Boundaries*): .env.local points at the production
 * database, which this probe only reads.
 *
 * A server with no database: set PROBE_API_RELAY=https://stablekraft.app. The page's own GETs to
 * /api are then answered from that site's public read APIs, and any other POST to /api is answered
 * with {} in the page, so nothing is written anywhere. The code under test (the boost button and
 * LNURLService) is still the one the local server built.
 *
 * Two passes on the same page, every invoice for exactly the amount asked for:
 *   match:    each invoice's `h` tag is SHA-256 of the payRequest metadata. Each is paid once, and
 *             no description-hash report goes to /api/client-log.
 *   mismatch: each invoice's `h` tag is SHA-256 of other text. REPORT ONLY: each is still paid
 *             once, and /api/client-log receives the report with the reason and the host.
 */
import { createRequire } from 'module';
import { REST_MS, pageClock } from '../../scripts/page-clock.mjs';
import { createHash } from 'crypto';
import { rmSync } from 'fs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { bech32 } = require('bech32');
const { USER_AGENT } = require('../user-agent.js');

const CHROME = process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const ORIGIN = process.env.PROBE_ORIGIN || 'http://127.0.0.1:5141';
const PAGE = process.env.PROBE_PAGE;
const AMOUNT = Number(process.env.PROBE_AMOUNT || 100);
const METADATA = '[["text/plain","probe"]]';
const REPORT = 'LNURL invoice description hash does not match the metadata';
const RELAY = process.env.PROBE_API_RELAY || '';

if (!PAGE) {
  console.error('Set PROBE_PAGE to an album page whose split has a Lightning Address row.');
  process.exit(2);
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
/** `ms` of the page's time, 10 times as fast, then a moment of real time (docs/testing.md, "Skip a wait"). */
const pass = async (clock, ms) => { await clock.skip(ms, { rate: 10 }); await wait(REST_MS); };
const sha256 = (s) => createHash('sha256').update(Buffer.from(s, 'utf8')).digest();

/** A mainnet invoice for `msat` whose `h` tag is `hash`. The signature is filler: the stub wallet never checks it. */
function invoiceFor(msat, hash, n) {
  const prefix = `lnbc${msat % 1000 === 0 ? `${(msat / 1000) * 10}n` : `${msat * 10}p`}`;
  const hashWords = bech32.toWords(hash);
  const words = [0, 0, 0, 0, 0, 0, n % 32, 23, Math.floor(hashWords.length / 32), hashWords.length % 32, ...hashWords];
  return bech32.encode(prefix, [...words, ...Array.from({ length: 104 }, (_, i) => (i * 7 + n) % 32)], 7089);
}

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

const profile = `${process.env.TMPDIR || '/tmp'}/chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'probe'}-description-hash`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: profile,
  args: ['--mute-audio', '--disable-features=MacAppCodeSignClone'],
});

let failures = 0;
const check = (ok, what, say = console.log) => { say(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

async function boostOnce(mode) {
  const stubbed = { invoice: [], logBoost: [], clientLog: [] };
  // A storage of its own and lines of its own: the two passes run side by side.
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  const clock = await pageClock(page);
  const lines = [];
  const say = (line) => lines.push(line);
  const checkIn = (ok, what) => check(ok, what, say);
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(seed);

  await page.setRequestInterception(true);
  let n = 0;
  page.on('request', (req) => {
    const url = req.url();
    const json = (body) => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch {}
    if (url.includes('/api/lightning/lnurl/resolve')) {
      return json({ tag: 'payRequest', callback: `https://lnurl.invalid/cb/${encodeURIComponent(body.address)}`, minSendable: 1000, maxSendable: 100000000000, commentAllowed: 500, metadata: METADATA });
    }
    if (url.includes('/api/lightning/lnurl/invoice')) {
      const asked = Number(body.amount);
      const pr = invoiceFor(asked, sha256(mode === 'match' ? METADATA : `${METADATA} other`), ++n);
      stubbed.invoice.push({ callback: body.callback, amount: asked, pr });
      return json({ pr });
    }
    if (url.includes('/api/lightning/lnurl/verify')) return json({ settled: false });
    if (url.includes('/api/lightning/boostbox')) return json({ desc: `boostbox-desc-${++n}`, url: `https://boostbox.invalid/${n}` });
    if (url.includes('/api/lightning/log-boost')) { stubbed.logBoost.push(body); return json({ success: true }); }
    if (url.includes('/api/client-log')) { stubbed.clientLog.push(req.postData() || ''); return json({ ok: true }); }
    // No keysend fallback for a Lightning Address: its row goes over LNURL.
    if (url.includes('api.getalby.com') || url.includes('/.well-known/')) return req.respond({ status: 404, body: '' });
    if (RELAY && url.startsWith(`${ORIGIN}/api/`)) {
      if (req.method() !== 'GET') return json({});
      return fetch(RELAY + url.slice(ORIGIN.length), { headers: { 'User-Agent': USER_AGENT } })
        .then(async (res) => req.respond({ status: res.status, contentType: res.headers.get('content-type') || 'application/json', body: Buffer.from(await res.arrayBuffer()) }))
        .catch(() => req.respond({ status: 502, body: '' }));
    }
    return req.continue();
  });

  try {
    await page.goto(ORIGIN + PAGE, { waitUntil: 'networkidle2', timeout: 180000 });
    await pass(clock, 2000);
    checkIn(await page.evaluate(() => isSecureContext && !!crypto.subtle), `${mode}: the page has crypto.subtle`);
    await page.waitForSelector('[aria-label="Send a boost"], button[title="Send a boost"]', { timeout: 30000 });
    const opened = await page.evaluate(() => {
      const button = [...document.querySelectorAll('[aria-label="Send a boost"], button[title="Send a boost"]')]
        .find((b) => { const r = b.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
      if (!button) return false;
      button.click();
      return true;
    });
    checkIn(opened, `${mode}: opened the boost dialog`);
    const amountInput = 'input[placeholder="Enter amount in sats"]';
    await page.waitForSelector(amountInput, { timeout: 15000 });
    await page.click(amountInput, { clickCount: 3 });
    await page.type(amountInput, String(AMOUNT));
    await page.waitForFunction((amount) => [...document.querySelectorAll('button')]
      .some((b) => (b.textContent || '').includes(`Send ${amount} sats`) && !b.disabled), { timeout: 5000, polling: 50 }, AMOUNT).catch(() => {});
    const sent = await page.evaluate((amount) => {
      const button = [...document.querySelectorAll('button')].find((b) => (b.textContent || '').includes(`Send ${amount} sats`));
      if (!button || button.disabled) return false;
      button.click();
      return true;
    }, AMOUNT);
    checkIn(sent, `${mode}: clicked "Send ${AMOUNT} sats"`);

    for (let i = 0; i < 600 && stubbed.logBoost.length === 0; i++) await wait(100);
    // monitoring.warn flushes to /api/client-log after 5 s.
    await pass(clock, 8000);

    const pay = await page.evaluate(() => window.__pay);
    const reports = stubbed.clientLog.filter((b) => b.includes(REPORT));
    say(`  ${mode}: ${stubbed.invoice.length} invoice(s); wallet saw ${pay.sendPayment.length} sendPayment(s), ${pay.keysend.length} keysend(s); ${reports.length} client-log batch(es) with the report`);

    checkIn(stubbed.invoice.length > 0, `${mode}: the boost asked for at least one LNURL invoice`);
    checkIn(stubbed.logBoost.length > 0, `${mode}: the boost was reported`);
    checkIn(pay.sendPayment.length === stubbed.invoice.length, `${mode}: one sendPayment per invoice (${pay.sendPayment.length}/${stubbed.invoice.length})`);
    checkIn(stubbed.invoice.every((i) => pay.sendPayment.filter((p) => p === i.pr).length === 1), `${mode}: each invoice paid exactly once`);
    if (mode === 'match') {
      checkIn(reports.length === 0, 'match: no description-hash report');
    } else {
      checkIn(reports.length > 0, 'mismatch: the description-hash report reached /api/client-log');
      const text = reports.join('\n');
      checkIn(text.includes('wrong-description-hash') && text.includes('lnurl.invalid'), 'mismatch: the report names the reason and the host');
      checkIn(stubbed.invoice.every((i) => !text.includes(i.pr)), 'mismatch: the report does not carry the invoice');
    }
  } finally {
    await context.close();
    console.log(lines.join('\n'));
  }
}

try {
  const runs = await Promise.allSettled(['match', 'mismatch'].map(boostOnce));
  for (const run of runs) if (run.status === 'rejected') throw run.reason;
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
