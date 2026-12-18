/**
 * npm run e2e:autoboost
 *
 * Browser test for the track-end AutoBoost report (lib/lightning/autoboost-outcome.ts). A boost
 * counts as paid when ONE split row is paid, so before this a boost that paid 2 of 5 rows reported
 * `succeeded` with no unpaid rows and toasted the full amount. Three cases, one track end each:
 *
 *   A. 2 of 5 rows paid → report `succeeded` with 3 failedRecipients, a warning toast with the sats
 *      sent, one "recipient(s) unpaid" server log line and 3 BoostFailure rows (scope recipient).
 *   B. every row paid  → report `succeeded` with no failedRecipients key, the old success toast.
 *   C. no row paid     → report `failed`, the old error toast (unchanged by this fix).
 *   D. one row refused, one row unconfirmed (the wallet throws a generic error) → the toast says
 *      "confirmed" and "could not be confirmed. Check your wallet.", and both rows are reported.
 *
 * Then the row timer of a manual boost (the Boost dialog, value-splits.ts), on a second album with
 * one Lightning Address row whose details give a keysend fallback:
 *
 *   E. the keysend answers "no route" only after the 15 s row timer → the dialog says "may have
 *      been paid", and no LNURL request and no invoice payment follow for that row.
 *   F. the same "no route" at once (control) → the LNURL fallback runs and pays the row once.
 *
 * Then a wallet call that started before the row timer and still waits in the provider when it
 * fires (BitcoinConnectProvider, lib/lightning/wallet-call.ts): the stub wallet is locked, and its
 * `enable()` (the unlock) answers only at a set time.
 *
 *   G. the wallet unlocks after the row timer → "may have been paid", and no keysend reaches the
 *      wallet after the unlock: nothing is paid after the report.
 *   G2. the wallet unlocks before the row timer (control) → one keysend, the row is paid, and the
 *       sheet stays open on its result ("Boost sent.", Done, no Send: HIG audit S7).
 *   H. no keysend fallback (the row is paid over LNURL), the wallet unlocks after the row timer →
 *      the invoice does not reach the wallet.
 *   I. no keysend fallback, the wallet answers the invoice "no route" just before the row timer →
 *      the provider starts no retry of that invoice after the timer.
 *   I2. the same "no route" at once (control) → the provider retries once and the row is paid.
 *
 * Then a payee that takes no comment (LUD-12, lib/lightning/lnurl.ts):
 *
 *   J. no keysend fallback, BoostBox answers, and the payee sends no `commentAllowed` and refuses a
 *      request that carries a comment → the row is paid with no comment and no error, and the fee
 *      address, which takes 255 characters, still gets its BoostBox link.
 *
 * E to J intercept every Lightning request of the page in the browser (the Lightning Address
 * details, /api/lightning/lnurl/*, /api/lightning/boostbox): none reaches a server.
 *
 * Everything is on loopback: a throwaway Postgres database, a local feed server (one album, a
 * channel value block of 5 node rows, one 3 s WAV over TLS), `next dev` on 3001 with DATABASE_URL pointed
 * at that database, and headless Chrome with a stub WebLN wallet. No payment leaves the machine:
 * `window.webln.keysend` is a stub that fails for the nodes a case names. Nothing touches
 * production, and no relay, Podcast Index or Lightning service is called.
 *
 * Needs: a local Postgres (Homebrew's is started and stopped if none answers; set E2E_PGDATA for
 * another data directory), Google Chrome (CHROME_PATH), openssl, and ports 3001, 8766 and 8767 free. The database
 * user is E2E_DATABASE_URL's, else `.env`'s (loopback only), else the OS user. Stop any `npm run
 * dev` first: it shares `.next`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-autoboost-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');

const DB = 'sk_autoboost_e2e';
// Loopback only, the database name swapped: never production.
const DB_URL = (() => {
  const envFile = path.join(ROOT, '.env');
  const fromFile = fs.existsSync(envFile)
    ? fs.readFileSync(envFile, 'utf8').match(/^DATABASE_URL="?([^"\n]+)"?/m)?.[1]
    : undefined;
  const base = process.env.E2E_DATABASE_URL || fromFile || `postgresql://${os.userInfo().username}@localhost:5432/postgres`;
  const u = new URL(base);
  if (!['localhost', '127.0.0.1'].includes(u.hostname)) throw new Error(`refusing ${u.hostname}: loopback only`);
  u.pathname = `/${DB}`;
  return u.toString();
})();
const PGUSER = decodeURIComponent(new URL(DB_URL).username);
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const CHROME =
  process.env.CHROME_PATH ||
  (process.platform === 'darwin' ? '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome' : 'google-chrome');
const APP = 'http://127.0.0.1:3001';
const FEEDS = 'http://127.0.0.1:8766';
// The player turns every http audio URL into https (contexts/AudioContext.tsx), so the song is
// served over TLS on its own port, with a throwaway self-signed certificate.
const MEDIA = 'https://127.0.0.1:8767';
const ADMIN = crypto.randomBytes(24).toString('hex');
// The session id in the profile path lets the leftover checks know whose Chrome it is.
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-autoboost`);

const cleanups = [];
let failures = 0;
const ok = (m) => console.log(`  ✔ ${m}`);
const bad = (m) => { failures++; console.log(`  ✖ ${m}`); };
const check = (cond, m) => (cond ? ok(m) : bad(m));
const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const psql = (sql) => run('psql', ['-h', 'localhost', '-U', PGUSER, '-d', DB, '-At', '-c', sql]).out.trim();

// --- the album the test controls ------------------------------------------------
// Five node rows with made-up keys. Amounts for 100 sats: 84, 5, 5, 5, 1.
const ROWS = [
  { name: 'Probe Band Wallet', address: `03${'a1'.repeat(32)}`, split: 84 },
  { name: 'Probe Mirror Node', address: `02${'b2'.repeat(32)}`, split: 5 },
  { name: 'Probe Host Wallet', address: `03${'c3'.repeat(32)}`, split: 5 },
  { name: 'Probe Side Project', address: `03${'d4'.repeat(32)}`, split: 5 },
  { name: 'Probe Tip Bot', address: `02${'e5'.repeat(32)}`, split: 1 },
];
const FEED_GUID = '55555555-5555-4555-8555-555555555555';
const SONG = 'Unpaid Rows Song One';
const feedXml = () => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Unpaid Rows Album</title>
    <itunes:author>AutoBoost Tester</itunes:author>
    <description>track-end AutoBoost e2e</description>
    <podcast:guid>${FEED_GUID}</podcast:guid>
    <podcast:medium>music</podcast:medium>
    <podcast:value type="lightning" method="keysend">
${ROWS.map((r) => `      <podcast:valueRecipient type="node" name="${r.name}" address="${r.address}" split="${r.split}"/>`).join('\n')}
    </podcast:value>
    <item>
      <title>${SONG}</title>
      <guid isPermaLink="false">${FEED_GUID}-1</guid>
      <enclosure url="${MEDIA}/song.wav" length="48044" type="audio/wav"/>
      <itunes:duration>00:00:03</itunes:duration>
    </item>
  </channel>
</rss>`;

// The second album: one Lightning Address row. Its (intercepted) details give a keysend fallback.
const LABEL = 'label@pay.example-label.com';
const LABEL_NODE = `02${'f6'.repeat(32)}`;
const FEED2_GUID = '66666666-6666-4666-8666-666666666666';
const feed2Xml = () => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Late Answer Album</title>
    <itunes:author>Boost Tester</itunes:author>
    <description>manual boost row timer e2e</description>
    <podcast:guid>${FEED2_GUID}</podcast:guid>
    <podcast:medium>music</podcast:medium>
    <podcast:value type="lightning" method="lnaddress">
      <podcast:valueRecipient type="lnaddress" name="Probe Label" address="${LABEL}" split="100"/>
    </podcast:value>
    <item>
      <title>Late Answer Song One</title>
      <guid isPermaLink="false">${FEED2_GUID}-1</guid>
      <enclosure url="${MEDIA}/song.wav" length="48044" type="audio/wav"/>
      <itunes:duration>00:00:03</itunes:duration>
    </item>
  </channel>
</rss>`;

/** A real-format invoice for `msat` (the app checks its amount); its data part is filler. */
function invoiceFor(msat) {
  const { bech32 } = require('bech32');
  return bech32.encode(`lnbc${(msat / 1000) * 10}n`, Array.from({ length: 300 }, (_, i) => (i * 5) % 32), 2000);
}

/** A silent 8 kHz mono 16-bit WAV of `seconds`. */
function silentWav(seconds) {
  const rate = 8000;
  const data = Buffer.alloc(rate * 2 * seconds);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVE', 8);
  h.write('fmt ', 12); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}
const WAV = silentWav(3);

// Runs in the page before its own scripts: AutoBoost on at 100 sats (only `autoboost` pages), a stub
// WebLN wallet, and a record of every toast. The keysend refuses ("no route") the nodes listed in
// localStorage `probe_fail`, throws a generic error (result unknown) for those in `probe_unknown`,
// and for `probe_hold` ("<node>:<ms>") waits that long before it refuses. `sendPayment` pays
// nothing: it records the invoice and answers a fake preimage; with `probe_pay_fail_once` ("<ms>")
// its first call waits that long and answers "no route". `enable()`, the wallet unlock, answers only
// at `probe_unlock_at` (a time in ms) while that time is ahead: a locked wallet.
function seed() {
  const autoBoost = !location.search.includes('probe=manual');
  localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: autoBoost, autoBoostAmount: 100 }));
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__keysend = [];
  window.__invoices = [];
  window.__enables = [];
  window.__toasts = [];
  window.addEventListener('toast', (e) => window.__toasts.push({ type: e.detail?.type, message: e.detail?.message }));
  const list = (key) => (localStorage.getItem(key) || '').split(',').filter(Boolean);
  window.webln = {
    enabled: true,
    enable: async () => {
      const until = Number(localStorage.getItem('probe_unlock_at') || 0);
      const entry = { at: Date.now(), held: Date.now() < until };
      window.__enables.push(entry);
      if (entry.held) await new Promise((r) => setTimeout(r, until - Date.now()));
      entry.answeredAt = Date.now();
    },
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: async (args) => {
      const [holdNode, holdMs] = (localStorage.getItem('probe_hold') || ':').split(':');
      const held = holdNode === args.destination;
      const failed = held || list('probe_fail').includes(args.destination);
      const unknown = list('probe_unknown').includes(args.destination);
      const entry = { destination: args.destination, amount: Number(args.amount), failed: failed || unknown, at: Date.now() };
      window.__keysend.push(entry);
      if (held) await new Promise((r) => setTimeout(r, Number(holdMs) || 0));
      entry.answeredAt = Date.now();
      // The wording a node gives when no route reaches it: nothing was sent.
      if (failed) throw new Error('FAILURE_REASON_NO_ROUTE');
      // An error that does not prove nothing was sent: the result is unknown.
      if (unknown) throw new Error('Payment failed');
      return { preimage: 'aa'.repeat(32) };
    },
    sendPayment: async (invoice) => {
      const failMs = localStorage.getItem('probe_pay_fail_once');
      const failed = failMs !== null && !window.__invoices.length;
      const entry = { invoice, at: Date.now(), failed };
      window.__invoices.push(entry);
      if (failed) {
        await new Promise((r) => setTimeout(r, Number(failMs) || 0));
        entry.answeredAt = Date.now();
        throw new Error('FAILURE_REASON_NO_ROUTE');
      }
      entry.answeredAt = Date.now();
      return { preimage: 'bb'.repeat(32) };
    },
  };
}

async function main() {
  // --- database ---------------------------------------------------------------
  if (!run('pg_isready', ['-h', 'localhost', '-p', '5432']).ok) {
    if (!PGDATA) throw new Error('no Postgres answers on loopback, and no Homebrew data directory was found (set E2E_PGDATA)');
    const s = run('pg_ctl', ['-D', PGDATA, '-l', path.join(SCRATCH, 'pg.log'), '-w', 'start']);
    if (!s.ok) throw new Error(`pg_ctl start: ${s.out}`);
    cleanups.push(['stop Postgres', () => run('pg_ctl', ['-D', PGDATA, '-m', 'fast', 'stop'])]);
  }
  run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB]);
  const created = run('createdb', ['-h', 'localhost', '-U', PGUSER, DB]);
  if (!created.ok) throw new Error(`createdb failed: ${created.out}`);
  cleanups.push(['drop database', () => run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB])]);
  const pushed = run(path.join(ROOT, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL });
  if (!pushed.ok) throw new Error(`db push: ${pushed.out}`);
  psql('CREATE EXTENSION IF NOT EXISTS pg_trgm');

  // --- feed server ------------------------------------------------------------
  const server = http.createServer((req, res) => {
    if (req.url === '/album.xml') {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(feedXml());
    }
    if (req.url === '/album2.xml') {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(feed2Xml());
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(8766, '127.0.0.1', r));
  cleanups.push(['stop feed server', () => server.close()]);
  const keyPath = path.join(SCRATCH, 'key.pem');
  const certPath = path.join(SCRATCH, 'cert.pem');
  const cert = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!cert.ok) throw new Error(`openssl: ${cert.out}`);
  const media = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    if (req.url !== '/song.wav') { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV.length, 'Access-Control-Allow-Origin': '*' });
    res.end(req.method === 'HEAD' ? undefined : WAV);
  });
  await new Promise((r) => media.listen(8767, '127.0.0.1', r));
  cleanups.push(['stop media server', () => media.close()]);

  // --- app ----------------------------------------------------------------------
  const logPath = path.join(SCRATCH, 'next.log');
  const log = fs.openSync(logPath, 'w');
  const next = spawn(path.join(ROOT, 'node_modules/.bin/next'), ['dev', '-p', '3001', '-H', '127.0.0.1'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      ADMIN_SECRET: ADMIN,
      NEXT_PUBLIC_NOSTR_RELAYS: 'ws://127.0.0.1:7777',
      // The feed is served from 127.0.0.1, which the feed fetch guard refuses.
      // lib/feed-fetch.ts honours this for a loopback literal only, and never in production.
      FEED_FETCH_ALLOW_LOOPBACK: '1',
    },
  });
  cleanups.push(['stop next dev', () => { try { process.kill(-next.pid, 'SIGTERM'); } catch {} }]);
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${APP}/api/version`); if (r.ok) break; } catch {}
    await sleep(1000);
  }

  console.log('\n1. Adding the album (POST /api/feeds)');
  const added = await fetch(`${APP}/api/feeds`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalUrl: `${FEEDS}/album.xml`, type: 'album' }),
  });
  check(added.status === 201, `album added (got ${added.status})`);
  const albumId = psql(`select id from "Feed" where "originalUrl"='${FEEDS}/album.xml'`);
  check(!!albumId, `Feed row ${albumId}`);
  check(psql(`select count(*) from "Track" where "feedId"='${albumId}'`) === '1', 'one Track row');
  const added2 = await fetch(`${APP}/api/feeds`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ originalUrl: `${FEEDS}/album2.xml`, type: 'album' }),
  });
  check(added2.status === 201, `second album added (got ${added2.status})`);
  const album2Id = psql(`select id from "Feed" where "originalUrl"='${FEEDS}/album2.xml'`);
  check(!!album2Id, `second Feed row ${album2Id}`);

  // --- browser --------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
  // On macOS a chrome_crashpad_handler can outlive Browser.close, reparented to launchd: stop
  // only a NEW orphan after the close, never one that belongs to a Chrome someone else runs.
  const crashpads = () =>
    run('ps', ['-axo', 'pid=,ppid=,command=']).out.split('\n')
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter((m) => m && m[3].includes('chrome_crashpad_handler'))
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
  const crashpadsBefore = new Set(crashpads().map((c) => c.pid));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    // MacAppCodeSignClone: without it each start clones Chrome.app (1.4 GB) into the temp folder.
    // --mute-audio: every Chrome an agent starts (vibe-kit global rule, 2026-11-22).
    args: [
      '--mute-audio',
      '--disable-features=MacAppCodeSignClone',
      '--autoplay-policy=no-user-gesture-required',
      // The media server's certificate is self-signed (see MEDIA); this browser is the test's own.
      '--ignore-certificate-errors',
      `--user-data-dir=${PROFILE}`,
      '--no-first-run',
    ],
  });
  cleanups.push(['close Chrome', async () => {
    await browser.close();
    fs.rmSync(PROFILE, { recursive: true, force: true });
    await sleep(1000);
    for (const c of crashpads()) {
      if (c.ppid === 1 && !crashpadsBefore.has(c.pid)) { try { process.kill(c.pid); } catch {} }
    }
  }]);
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(seed);
  const reports = [];
  page.on('request', (req) => {
    if (req.url().includes('/api/lightning/log-boost') && req.method() === 'POST') {
      try { reports.push(JSON.parse(req.postData() || '{}')); } catch { reports.push({ unreadable: true }); }
    }
  });
  page.on('console', (m) => {
    const t = m.text();
    if (/auto-boost|URL Strategy\] Final|audio error|Failed to play|wallet/i.test(t)) console.log('    [page]', t.slice(0, 200));
  });

  /**
   * Plays the album's one song to its end, with `failing` nodes refusing keysend and `unknown` nodes
   * answering a generic error; returns that boost.
   */
  async function boostOnce(label, failing, unknown = []) {
    console.log(`\n${label}`);
    const before = reports.length;
    await page.goto(`${APP}/album/${albumId}`, { waitUntil: 'networkidle2', timeout: 180000 });
    await page.evaluate((list, unknownList) => {
      localStorage.setItem('probe_fail', list.join(','));
      localStorage.setItem('probe_unknown', unknownList.join(','));
      localStorage.removeItem('probe_hold');
      window.__keysend = [];
      window.__toasts = [];
    }, failing, unknown);
    await sleep(2000);
    const clicked = await page.evaluate((title) => {
      const el = [...document.querySelectorAll('p,span,div,h3,h4,button')]
        .find((e) => e.children.length === 0 && (e.textContent || '').trim() === title);
      if (!el) return false;
      el.click();
      return true;
    }, SONG);
    check(clicked, `clicked "${SONG}"`);
    // The song must play to its end: the track-end AutoBoost fires on `ended`.
    let audio = null;
    for (let i = 0; i < 30; i++) {
      audio = await page.evaluate(() => {
        const a = [...document.querySelectorAll('audio')].find((e) => e.src);
        return a ? { src: a.src.slice(0, 80), t: a.currentTime, ended: a.ended, paused: a.paused, error: a.error?.code ?? null } : null;
      });
      if (audio && (audio.t > 0 || audio.ended)) break;
      await sleep(1000);
    }
    check(!!audio && (audio.t > 0 || audio.ended), `the song plays (${JSON.stringify(audio)})`);
    for (let i = 0; i < 60 && reports.length === before; i++) await sleep(1000);
    check(reports.length === before + 1, `one boost report (${reports.length - before})`);
    await sleep(1500); // the toast follows the report
    const state = await page.evaluate(() => ({ keysend: window.__keysend, toasts: window.__toasts }));
    const autoToasts = state.toasts.filter((t) => /Auto-boost/.test(t.message || ''));
    console.log(`    keysends: ${state.keysend.map((k) => `${k.amount}${k.failed ? '✗' : '✓'}`).join(' ')}`);
    console.log(`    toast: ${autoToasts.map((t) => `${t.type} "${t.message}"`).join(' | ') || '-'}`);
    return { report: reports[before], keysend: state.keysend, toast: autoToasts[autoToasts.length - 1] };
  }

  const amountOf = Object.fromEntries(ROWS.map((r) => [r.address, Math.round(r.split)]));
  const unpaidLines = () => (fs.readFileSync(logPath, 'utf8').match(/recipient\(s\) unpaid on boost/g) || []).length;
  const failureRows = (scope) => Number(psql(`select count(*) from "BoostFailure" where scope='${scope}'`) || 0);

  // A. Band, Host and Side Project refuse: 84 + 5 + 5 unpaid, 5 + 1 paid.
  const failA = [ROWS[0].address, ROWS[2].address, ROWS[3].address];
  const a = await boostOnce('2. Case A: 2 of 5 rows paid', failA);
  check(a.report?.status === 'succeeded', `report status succeeded (got ${a.report?.status})`);
  const fr = a.report?.failedRecipients || [];
  check(fr.length === 3, `report names 3 unpaid rows (got ${fr.length})`);
  check(
    JSON.stringify(fr.map((r) => [r.name, r.amount])) ===
      JSON.stringify([[ROWS[0].name, 84], [ROWS[2].name, 5], [ROWS[3].name, 5]]),
    `unpaid rows and amounts: ${fr.map((r) => `${r.name} ${r.amount}`).join(', ')}`,
  );
  check(fr.length > 0 && fr.every((r) => /payment route/i.test(r.error || '')), 'each unpaid row carries its error');
  check(a.toast?.type === 'warning' && a.toast?.message === 'Auto-boost: 6 of 100 sats sent. 3 recipients could not be paid.',
    `warning toast with the sats sent (got ${a.toast?.type} "${a.toast?.message}")`);
  const paidA = a.keysend.filter((k) => !k.failed);
  check(paidA.length === 2 && paidA.every((k) => k.amount === amountOf[k.destination]), 'the two paid rows got their own amounts');
  await sleep(2000);
  check(unpaidLines() === 1, `server logged one "recipient(s) unpaid" line (got ${unpaidLines()})`);
  check(failureRows('recipient') === 3, `3 BoostFailure rows, scope recipient (got ${failureRows('recipient')})`);

  // B. Nobody refuses: the report and the toast are as before the fix.
  const b = await boostOnce('3. Case B: every row paid', []);
  check(b.report?.status === 'succeeded', `report status succeeded (got ${b.report?.status})`);
  check(!!b.report && !('failedRecipients' in b.report), 'report has no failedRecipients key');
  check(b.toast?.type === 'success' && b.toast?.message === 'Auto-boost: 100 sats ⚡', `old success toast (got ${b.toast?.type} "${b.toast?.message}")`);
  check(b.keysend.length === 5 && b.keysend.reduce((s, k) => s + k.amount, 0) === 100, '5 keysends, 100 sats');
  await sleep(1000);
  check(unpaidLines() === 1 && failureRows('recipient') === 3, 'no new unpaid line or BoostFailure row');

  // C. Everybody refuses: the failed branch, unchanged.
  const c = await boostOnce('4. Case C: no row paid', ROWS.map((r) => r.address));
  check(c.report?.status === 'failed', `report status failed (got ${c.report?.status})`);
  check(!!c.report && !('failedRecipients' in c.report), 'a failed report keeps its error, with no failedRecipients key');
  check(/payment route/i.test(c.report?.error || ''), 'the failed report carries the errors');
  check(c.toast?.type === 'error' && c.toast?.message === 'Auto-boost failed', `old error toast (got ${c.toast?.type} "${c.toast?.message}")`);
  await sleep(2000);
  check(failureRows('boost') === 1, `one BoostFailure row, scope boost (got ${failureRows('boost')})`);

  // D. Band refuses (84, no route); Host Wallet answers a generic error (5, result unknown). 5 + 5 + 1 paid.
  const d = await boostOnce('5. Case D: one row refused, one row unconfirmed', [ROWS[0].address], [ROWS[2].address]);
  check(d.report?.status === 'succeeded', `report status succeeded (got ${d.report?.status})`);
  const frD = d.report?.failedRecipients || [];
  check(
    JSON.stringify(frD.map((r) => [r.name, r.amount])) === JSON.stringify([[ROWS[0].name, 84], [ROWS[2].name, 5]]),
    `report names both rows: ${frD.map((r) => `${r.name} ${r.amount}`).join(', ')}`,
  );
  check(/payment route/i.test(frD[0]?.error || '') && /may have been paid/.test(frD[1]?.error || ''), 'each row keeps its own error');
  const toastD = 'Auto-boost: 11 of 100 sats confirmed. 1 recipient could not be paid. 1 payment could not be confirmed. Check your wallet.';
  check(d.toast?.type === 'warning' && d.toast?.message === toastD, `"could not be confirmed" toast (got ${d.toast?.type} "${d.toast?.message}")`);
  check(d.keysend.length === 5, `one keysend per row, none sent again (got ${d.keysend.length})`);
  await sleep(2000);
  check(unpaidLines() === 2 && failureRows('recipient') === 5, `2 more BoostFailure rows (got ${failureRows('recipient')}, lines ${unpaidLines()})`);

  // --- the row timer of a manual boost (the Boost dialog) ---------------------------
  const page2 = await browser.newPage();
  await page2.setViewport({ width: 1280, height: 900 });
  await page2.evaluateOnNewDocument(seed);
  await page2.setRequestInterception(true);
  // Every Lightning request of this page is answered here, in the browser: none reaches a server.
  // keysendFallback false: the details give no keysend, so the row is paid over LNURL only.
  // The label sends no commentAllowed and refuses a comment; every other address takes 255 characters.
  const NO_COMMENTS = 'LNURL-pay destination does not support comments';
  const BOOSTBOX_LINK = 'rss::payment::boost https://boostbox.invalid/boost/probe';
  const net = { details: [], resolve: [], invoice: [], boostbox: 0, keysendFallback: true, boostboxUp: false };
  const reports2 = [];
  page2.on('request', (req) => {
    const url = req.url();
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
    const json = (body) => req.respond({ status: 200, contentType: 'application/json', headers: cors, body: JSON.stringify(body) });
    if (url.startsWith('https://api.getalby.com/')) {
      if (req.method() === 'OPTIONS') return req.respond({ status: 204, headers: cors, body: '' });
      const ln = new URL(url).searchParams.get('ln');
      net.details.push(ln);
      return ln === LABEL && net.keysendFallback
        ? json({ keysend: { status: 'OK', tag: 'keysend', pubkey: LABEL_NODE, customData: [{ customKey: '696969', customValue: 'probeLabel' }] } })
        : json({});
    }
    if (url === `${APP}/api/lightning/lnurl/resolve`) {
      const address = JSON.parse(req.postData() || '{}').address;
      net.resolve.push({ address, at: Date.now() });
      return json({ tag: 'payRequest', callback: `https://pay.example-label.com/cb/${encodeURIComponent(address)}`, minSendable: 1000, maxSendable: 1e11, metadata: '[["text/plain","probe"]]', ...(address === LABEL ? {} : { commentAllowed: 255 }) });
    }
    if (url === `${APP}/api/lightning/lnurl/invoice`) {
      const body = JSON.parse(req.postData() || '{}');
      net.invoice.push({ callback: body.callback, amount: Number(body.amount), comment: body.comment, at: Date.now() });
      if (body.comment && body.callback.includes(encodeURIComponent(LABEL))) {
        return req.respond({ status: 400, contentType: 'application/json', headers: cors, body: JSON.stringify({ error: NO_COMMENTS }) });
      }
      return json({ pr: invoiceFor(Number(body.amount)) });
    }
    if (url === `${APP}/api/lightning/boostbox`) {
      net.boostbox++;
      if (net.boostboxUp) return json({ id: 'probe', url: BOOSTBOX_LINK.split(' ')[1], desc: `${BOOSTBOX_LINK} probe message` });
      return req.respond({ status: 503, headers: cors, body: '' });
    }
    if (url.includes('/api/lightning/log-boost') && req.method() === 'POST') {
      try { reports2.push(JSON.parse(req.postData() || '{}')); } catch { reports2.push({ unreadable: true }); }
    }
    return req.continue();
  });
  page2.on('console', (m) => {
    const t = m.text();
    if (/keysend|LNURL|fallback|timed out|Invoice not paid|wallet/i.test(t)) console.log('    [page]', t.slice(0, 200));
  });

  const forLabel = (list) => list.filter((e) => (e.address || e.callback || '').includes(LABEL) || (e.callback || '').includes(encodeURIComponent(LABEL)));

  /**
   * Sends a 50 sat boost from the dialog. `holdMs`: the keysend to the label's node refuses after
   * that long (none: it pays). `unlockAfterMs`: the wallet stays locked that long after the click.
   * `payFailOnceMs`: the first invoice answers "no route" after that long. `keysendFallback` false:
   * the Lightning Address details give no keysend.
   */
  async function manualBoost(label, { holdMs, unlockAfterMs, payFailOnceMs, keysendFallback = true } = {}) {
    console.log(`\n${label}`);
    net.keysendFallback = keysendFallback;
    const before = { reports: reports2.length, resolve: forLabel(net.resolve).length, invoice: forLabel(net.invoice).length, details: net.details.length, boostbox: net.boostbox };
    await page2.goto(`${APP}/album/${album2Id}?probe=manual`, { waitUntil: 'networkidle2', timeout: 180000 });
    await page2.evaluate((hold, payFailOnce) => {
      localStorage.removeItem('probe_fail');
      localStorage.removeItem('probe_unknown');
      localStorage.removeItem('probe_unlock_at');
      if (hold) localStorage.setItem('probe_hold', hold); else localStorage.removeItem('probe_hold');
      if (payFailOnce !== null) localStorage.setItem('probe_pay_fail_once', String(payFailOnce)); else localStorage.removeItem('probe_pay_fail_once');
      window.__keysend = [];
      window.__invoices = [];
      window.__enables = [];
      window.__toasts = [];
    }, holdMs === undefined ? '' : `${LABEL_NODE}:${holdMs}`, payFailOnceMs ?? null);
    await page2.waitForSelector('button[title="Send a boost"]', { timeout: 60000 });
    await sleep(1500); // the wallet provider connects to the stub
    // The album page has a boost button per layout; click the first one that is visible.
    const opened = await page2.evaluate(() => {
      const b = [...document.querySelectorAll('button[title="Send a boost"]')].find((e) => e.offsetParent !== null);
      if (!b) return false;
      b.click();
      return true;
    });
    check(opened, 'opened the Boost dialog');
    await page2.waitForSelector('input[placeholder="Enter amount in sats"]', { timeout: 15000 });
    await page2.evaluate(() => {
      const el = document.querySelector('input[placeholder="Enter amount in sats"]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '50');
      el.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await sleep(500);
    // The wallet locks right before the click: only the boost's own unlock waits.
    const clickedAt = await page2.evaluate((unlockAfter) => {
      const b = [...document.querySelectorAll('button')].find((e) => /^Send 50 sats$/.test((e.textContent || '').trim()));
      if (!b || b.disabled) return 0;
      const now = Date.now();
      if (unlockAfter) localStorage.setItem('probe_unlock_at', String(now + unlockAfter));
      b.click();
      return now;
    }, unlockAfterMs ?? 0);
    check(clickedAt > 0, 'clicked "Send 50 sats"');
    for (let i = 0; i < 60 && reports2.length === before.reports; i++) await sleep(1000);
    check(reports2.length === before.reports + 1, `one boost report (${reports2.length - before.reports})`);
    const reportedAt = Date.now();
    // Wait until every held wallet call has answered, then long enough for any late step to run.
    for (let i = 0; i < 40; i++) {
      const answered = await page2.evaluate(() =>
        [...(window.__keysend || []), ...(window.__invoices || []), ...(window.__enables || [])].every((k) => k.answeredAt));
      if (answered) break;
      await sleep(1000);
    }
    await sleep(6000);
    const state = await page2.evaluate(() => ({
      keysend: window.__keysend,
      invoices: window.__invoices,
      enables: window.__enables,
      text: document.body.innerText,
      // The Boost sheet after the payment (HIG S7: it no longer closes itself on a timer).
      sheet: (() => {
        const d = document.querySelector('[role="dialog"][aria-labelledby="sk-boost-title"]');
        const buttons = d ? [...d.querySelectorAll('button')].map((b) => (b.textContent || '').trim()) : [];
        return {
          open: !!d,
          sent: !!d && /Boost sent\./.test(d.textContent || ''),
          done: buttons.includes('Done'),
          send: buttons.some((t) => /^Send \d+ sats$/.test(t)),
        };
      })(),
    }));
    const k = state.keysend.find((e) => e.destination === LABEL_NODE);
    console.log(`    keysend to the label node answered after ${k ? k.answeredAt - k.at : '-'} ms`);
    console.log(`    LNURL for the label: ${forLabel(net.resolve).length - before.resolve} resolve, ${forLabel(net.invoice).length - before.invoice} invoice; invoices paid: ${state.invoices.length}`);
    const unlocks = state.enables.filter((x) => x.held);
    if (unlocks.length) console.log(`    wallet unlocked ${Math.max(...unlocks.map((x) => x.answeredAt)) - clickedAt} ms after the click; report ${reportedAt - clickedAt} ms after (polled each second)`);
    return {
      report: reports2[before.reports],
      keysend: state.keysend,
      invoices: state.invoices,
      enables: state.enables,
      clickedAt,
      text: state.text,
      sheet: state.sheet,
      details: net.details.length - before.details,
      resolve: forLabel(net.resolve).length - before.resolve,
      invoice: forLabel(net.invoice).slice(before.invoice),
      boostbox: net.boostbox - before.boostbox,
    };
  }

  // E. The keysend refuses only after the 15 s row timer: the row is reported, and nothing follows.
  const e = await manualBoost('6. Case E: manual boost, the keysend answers "no route" after the row timer', { holdMs: 16500 });
  check(e.details >= 1, 'the Lightning Address details gave the keysend fallback (intercepted)');
  check(e.keysend.filter((x) => x.destination === LABEL_NODE).length === 1, 'exactly one keysend to the label node');
  const heldFor = (() => { const x = e.keysend.find((y) => y.destination === LABEL_NODE); return x ? x.answeredAt - x.at : 0; })();
  check(heldFor >= 16000, `the keysend answered after the row timer (${heldFor} ms)`);
  check(e.report?.status === 'failed' && /may have been paid/.test(e.report?.error || ''), `report: failed, "may have been paid" (got ${e.report?.status} "${(e.report?.error || '').slice(0, 60)}")`);
  check(/may have been paid/.test(e.text), 'the dialog says "may have been paid"');
  check(e.resolve === 0, `no LNURL resolve for the row after its timer (got ${e.resolve})`);
  check(e.invoice.length === 0, `no invoice requested for the row (got ${e.invoice.length})`);
  check(e.boostbox === 0, `no BoostBox request (got ${e.boostbox})`);
  check(e.invoices.length === 0, `no invoice paid (got ${e.invoices.length})`);

  // F. Control: the same refusal at once → the LNURL fallback runs and pays the row once.
  const f = await manualBoost('7. Case F (control): manual boost, the keysend answers "no route" at once', { holdMs: 0 });
  check(f.keysend.filter((x) => x.destination === LABEL_NODE).length === 1, 'exactly one keysend to the label node');
  check(f.resolve === 1, `one LNURL resolve for the row (got ${f.resolve})`);
  check(f.invoice.length === 1 && f.invoice[0].amount === 50_000, `one invoice of 50 sats for the row (got ${JSON.stringify(f.invoice.map((i) => i.amount))})`);
  check(f.invoices.filter((x) => x.invoice === invoiceFor(50_000)).length === 1, 'the row was paid once over LNURL');
  check(f.report?.status === 'succeeded', `report status succeeded (got ${f.report?.status})`);

  // A wallet that unlocks only at a set time: `enable()` waits. The row timer is 15 s from the row's
  // start, which comes a little after the click (the Lightning Address details), so 19 s after the
  // click is after the timer and 4 s is before it.
  const unlockedAt = (r) => Math.max(0, ...r.enables.filter((x) => x.held).map((x) => x.answeredAt));
  const afterUnlock = (list, r) => list.filter((x) => x.at >= unlockedAt(r));
  // A paid boost is followed by the 2 sat platform fee, another invoice to the stub wallet.
  const boostInvoices = (r) => r.invoices.filter((x) => x.invoice === invoiceFor(50_000));

  // G. Keysend: the wallet unlocks after the row timer. The keysend must not reach the wallet.
  const g = await manualBoost('8. Case G: manual boost, the wallet unlocks after the row timer (keysend)', { unlockAfterMs: 19000 });
  check(g.enables.some((x) => x.held), 'the boost waited for the wallet unlock (enable held)');
  check(unlockedAt(g) - g.clickedAt >= 18500, `the wallet unlocked after the row timer (${unlockedAt(g) - g.clickedAt} ms after the click)`);
  check(g.report?.status === 'failed' && /may have been paid/.test(g.report?.error || ''), `report: failed, "may have been paid" (got ${g.report?.status} "${(g.report?.error || '').slice(0, 60)}")`);
  check(/may have been paid/.test(g.text), 'the dialog says "may have been paid"');
  check(g.keysend.length === 0, `no keysend reached the wallet after the unlock (got ${g.keysend.length}${g.keysend.length ? `, ${afterUnlock(g.keysend, g).length} after the unlock` : ''})`);
  check(g.invoices.length === 0, `no invoice reached the wallet (got ${g.invoices.length})`);
  check(g.resolve === 0 && g.invoice.length === 0, `no LNURL fallback (got ${g.resolve} resolve, ${g.invoice.length} invoice)`);

  // G2. Control: the wallet unlocks before the row timer → one keysend, paid.
  const g2 = await manualBoost('9. Case G2 (control): manual boost, the wallet unlocks before the row timer (keysend)', { unlockAfterMs: 4000 });
  check(g2.enables.some((x) => x.held), 'the boost waited for the wallet unlock (enable held)');
  check(g2.keysend.filter((x) => x.destination === LABEL_NODE).length === 1, `one keysend to the label node (got ${g2.keysend.length})`);
  check(g2.keysend.every((x) => x.at >= unlockedAt(g2)), 'the keysend went after the unlock');
  check(g2.report?.status === 'succeeded', `report status succeeded (got ${g2.report?.status})`);
  check(boostInvoices(g2).length === 0 && g2.resolve === 0, 'no LNURL payment for the row');
  // S7 of the HIG audit: a paid boost leaves the sheet open on its result (the old 2 s timer
  // closed it before the read above, at least 6 s later), with Done as the only way forward.
  check(g2.sheet?.open, 'the Boost sheet stays open on the result');
  check(g2.sheet?.sent && g2.sheet?.done, 'it says "Boost sent." and offers Done');
  check(g2.sheet && !g2.sheet.send, 'no Send button after the payment, so the boost cannot go twice');
  // E2E_SHOT_DIR=<folder>: save the result state for a reviewer (desktop, then a phone width).
  if (process.env.E2E_SHOT_DIR) {
    await page2.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, 'boost-result-desktop.png') });
    // No isMobile or hasTouch: puppeteer reloads the page when either changes, and the sheet would go.
    await page2.setViewport({ width: 390, height: 844, deviceScaleFactor: 3 });
    await sleep(800);
    await page2.screenshot({ path: path.join(process.env.E2E_SHOT_DIR, 'boost-result-phone.png') });
    await page2.setViewport({ width: 1280, height: 900 });
    await sleep(800);
  }

  // H. LNURL only: the invoice is fetched before the timer and waits in the provider for the unlock.
  const h = await manualBoost('10. Case H: manual boost, no keysend fallback, the wallet unlocks after the row timer (invoice)', { unlockAfterMs: 19000, keysendFallback: false });
  check(h.resolve === 1 && h.invoice.length === 1, `the invoice was fetched (got ${h.resolve} resolve, ${h.invoice.length} invoice)`);
  check(h.invoice.length === 1 && h.invoice[0].at - h.clickedAt < 15000, 'the invoice reached the provider before the row timer');
  check(h.enables.some((x) => x.held), 'the payment waited for the wallet unlock (enable held)');
  check(unlockedAt(h) - h.clickedAt >= 18500, `the wallet unlocked after the row timer (${unlockedAt(h) - h.clickedAt} ms after the click)`);
  check(h.report?.status === 'failed' && /may have been paid/.test(h.report?.error || ''), `report: failed, "may have been paid" (got ${h.report?.status} "${(h.report?.error || '').slice(0, 60)}")`);
  check(h.invoices.length === 0, `the invoice did not reach the wallet after the unlock (got ${h.invoices.length})`);
  check(h.keysend.length === 0, 'no keysend');

  // I. LNURL only: the wallet answers the invoice "no route" 14.6 s after it got it. The provider's
  // retry would start 1 s later, after the row timer: it must not.
  const i1 = await manualBoost('11. Case I: manual boost, no keysend fallback, the invoice answers "no route" just before the row timer', { payFailOnceMs: 14600, keysendFallback: false });
  check(i1.invoices.length >= 1 && i1.invoices[0].failed, 'the wallet got the invoice once and answered "no route"');
  check(i1.report?.status === 'failed' && /may have been paid/.test(i1.report?.error || ''), `report: failed, "may have been paid" (got ${i1.report?.status} "${(i1.report?.error || '').slice(0, 60)}")`);
  check(i1.invoices.length === 1, `no retry of the invoice after the row timer (got ${i1.invoices.length} wallet calls${i1.invoices[1] ? `, the second ${i1.invoices[1].at - i1.clickedAt} ms after the click` : ''})`);

  // I2. Control: the same "no route" at once → the provider retries after 1 s and the row is paid.
  const i2 = await manualBoost('12. Case I2 (control): manual boost, no keysend fallback, the invoice answers "no route" at once', { payFailOnceMs: 0, keysendFallback: false });
  const i2Calls = boostInvoices(i2);
  check(i2Calls.length === 2 && i2Calls[0].failed && !i2Calls[1].failed, `one retry of the same invoice (got ${i2Calls.length} wallet calls for it)`);
  check(i2.report?.status === 'succeeded', `report status succeeded (got ${i2.report?.status})`);

  // J. The payee takes no comment: none is sent, and the row is paid.
  net.boostboxUp = true;
  const invoicesBefore = net.invoice.length;
  const j = await manualBoost('13. Case J: manual boost, the payee sends no commentAllowed and refuses a comment', { keysendFallback: false });
  check(j.boostbox >= 1, `the BoostBox record was stored (got ${j.boostbox})`);
  check(j.invoice.length === 1 && j.invoice[0].comment === undefined, `one invoice request for the row, with no comment (got ${JSON.stringify(j.invoice.map((i) => i.comment ?? null))})`);
  check(j.invoice.length === 1 && j.invoice[0].amount === 50_000, 'the invoice is for the full 50 sats');
  check(boostInvoices(j).length === 1, `the row was paid once (got ${boostInvoices(j).length})`);
  check(j.report?.status === 'succeeded' && !j.report?.failedRecipients, `report: succeeded, no unpaid row (got ${j.report?.status} "${(j.report?.error || '').slice(0, 60)}")`);
  check(j.sheet?.sent && !j.text.includes(NO_COMMENTS), 'the sheet says "Boost sent." and shows no comment error');
  const fee = net.invoice.slice(invoicesBefore).filter((i) => !i.callback.includes(encodeURIComponent(LABEL)));
  check(fee.length === 1 && fee[0].comment?.startsWith(BOOSTBOX_LINK), `the fee address keeps its comment (got ${JSON.stringify(fee.map((i) => i.comment ?? null))})`);
  await page2.close();
}

try {
  await main();
} catch (error) {
  failures++;
  console.error('\n✖ aborted:', error?.message || error);
} finally {
  for (const [name, fn] of cleanups.reverse()) {
    try { await fn(); } catch (e) { console.error(`cleanup "${name}" failed:`, e?.message || e); }
  }
  // A failed run keeps the server log for a look; a passing run leaves nothing behind.
  if (failures) console.log(`\nserver log kept: ${path.join(SCRATCH, 'next.log')}`);
  else fs.rmSync(SCRATCH, { recursive: true, force: true });
  console.log(`\n${failures ? `${failures} check(s) FAILED` : 'ALL PASS'}`);
  process.exit(failures ? 1 : 0);
}
