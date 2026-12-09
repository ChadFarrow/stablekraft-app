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

// Runs in the page before its own scripts: AutoBoost on at 100 sats, a stub WebLN wallet whose
// keysend fails for the nodes listed in localStorage `probe_fail`, and a record of every toast.
function seed() {
  localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: true, autoBoostAmount: 100 }));
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__keysend = [];
  window.__toasts = [];
  window.addEventListener('toast', (e) => window.__toasts.push({ type: e.detail?.type, message: e.detail?.message }));
  window.webln = {
    enabled: true,
    enable: async () => {},
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: async (args) => {
      const fail = (localStorage.getItem('probe_fail') || '').split(',').filter(Boolean);
      const failed = fail.includes(args.destination);
      window.__keysend.push({ destination: args.destination, amount: Number(args.amount), failed });
      // The wording a node gives when no route reaches it: the app retries it twice, then gives up.
      if (failed) throw new Error('FAILURE_REASON_NO_ROUTE');
      return { preimage: 'aa'.repeat(32) };
    },
    sendPayment: async () => { throw new Error('the probe pays no invoice'); },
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

  /** Plays the album's one song to its end, with `failing` nodes refusing keysend; returns that boost. */
  async function boostOnce(label, failing) {
    console.log(`\n${label}`);
    const before = reports.length;
    await page.goto(`${APP}/album/${albumId}`, { waitUntil: 'networkidle2', timeout: 180000 });
    await page.evaluate((list) => {
      localStorage.setItem('probe_fail', list.join(','));
      window.__keysend = [];
      window.__toasts = [];
    }, failing);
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
