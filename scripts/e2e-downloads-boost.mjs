/**
 * npm run e2e:downloads-boost
 *
 * Browser test for the Boost sheet of a track played from the Downloads page (2026-12-11). A
 * listener's phone showed "Boosting O Come, O Come by Unknown Artist" and "No V4V payment info
 * available for this track" for a track whose feed, database row and API all carry the artist and a
 * 6-row value block. The Downloads page built the album for the player from the download records
 * alone: no track id, no value block, no feed identity, and an album artist of "Unknown Artist"
 * when the record had none (an album downloaded from its album page stores no artist, because that
 * page's tracks carry none). Now Playing then had nothing to pay and nothing to look up.
 *
 *   A. control: the album page → play song two → Now Playing → Boost: the artist and 3 recipients.
 *   B. the album downloaded from its album page, played from /downloads → the same sheet as A.
 *   C. a single track downloaded from its album page ("Individual tracks"), played from
 *      /downloads → its own artist and its own 2 recipients.
 *   D. Offline mode on: playing from /downloads sends no lookup and still starts the local copy.
 *
 * Nothing is paid: no case presses Send, no wallet is connected, and every request that leaves
 * loopback is aborted and counted (the test fails on any). Everything is on loopback: a throwaway
 * Postgres database, a local feed server (two albums with Lightning Address rows on made-up
 * domains), the songs over TLS, `next dev` on 3001 with DATABASE_URL pointed at that database, and
 * headless Chrome with a phone viewport.
 *
 * Needs: a local Postgres (Homebrew's is started and stopped if none answers; set E2E_PGDATA for
 * another data directory), Google Chrome (CHROME_PATH), openssl, and ports 3001, 8766 and 8767 free.
 * Stop any `npm run dev` first: it shares `.next`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { REST_MS, pageClock } from './page-clock.mjs';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-downloads-boost-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');

const DB = 'sk_downloads_boost_e2e';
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
// The player turns every http audio URL into https (contexts/AudioContext.tsx), so the songs are
// served over TLS on their own port, with a throwaway self-signed certificate.
const MEDIA = 'https://127.0.0.1:8767';
const ADMIN = crypto.randomBytes(24).toString('hex');
// The session id in the profile path lets the leftover checks know whose Chrome it is.
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-downloads-boost`);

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

// --- the albums the test controls -------------------------------------------------
// The shape of the reported feed: the artist only on the channel (<itunes:author>), no author on
// an item, and Lightning Address rows on the channel and on every item.
const ALBUM = {
  guid: '77777777-7777-4777-8777-777777777777',
  title: 'Probe Season EP',
  artist: 'Probe Season',
  rows: [
    { name: 'Probe Season', address: 'band@pay.example-band.com', split: 90 },
    { name: 'Probe Host', address: 'host@pay.example-host.com', split: 9 },
    { name: 'Probe Index', address: 'index@pay.example-index.com', split: 1 },
  ],
  songs: [
    { title: 'Probe Song One', file: 'song1.wav' },
    { title: 'Probe Song Two', file: 'song2.wav' },
  ],
};
const SINGLE = {
  guid: '88888888-8888-4888-8888-888888888888',
  title: 'Loose Probe Single',
  artist: 'Loose Prober',
  rows: [
    { name: 'Loose Prober', address: 'loose@pay.example-loose.com', split: 95 },
    { name: 'Loose Host', address: 'loosehost@pay.example-host.com', split: 5 },
  ],
  songs: [{ title: 'Loose Song', file: 'song3.wav' }],
};
const valueBlock = (rows, indent) =>
  `${indent}<podcast:value type="lightning" method="lnaddress">\n` +
  rows.map((r) => `${indent}  <podcast:valueRecipient type="lnaddress" name="${r.name}" address="${r.address}" split="${r.split}"/>`).join('\n') +
  `\n${indent}</podcast:value>`;
const feedXml = (a) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>${a.title}</title>
    <itunes:author>${a.artist}</itunes:author>
    <description>downloads boost e2e</description>
    <podcast:guid>${a.guid}</podcast:guid>
    <podcast:medium>music</podcast:medium>
    <podcast:person group="music" role="band">${a.artist}</podcast:person>
${valueBlock(a.rows, '    ')}
${a.songs.map((s, i) => `    <item>
      <title>${s.title}</title>
      <guid isPermaLink="false">${a.guid}-${i + 1}</guid>
      <enclosure url="${MEDIA}/${s.file}" length="48044" type="audio/wav"/>
      <itunes:duration>00:00:03</itunes:duration>
${valueBlock(a.rows, '      ')}
    </item>`).join('\n')}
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
// 30 s, so a song is still playing while the test opens Now Playing and the sheet.
const WAV = silentWav(30);

// Runs in the page before its own scripts: a stub WebLN wallet, so the Boost sheet opens (with no
// wallet it shows the wallet picker instead). It pays nothing: every payment call is counted and
// refused. No case presses Send, so the count must stay 0.
function seed() {
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__payCalls = 0;
  const refuse = async () => { window.__payCalls++; throw new Error('e2e stub wallet: no payment'); };
  window.webln = {
    enabled: true,
    enable: async () => {},
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: refuse,
    sendPayment: refuse,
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

  // --- feed and media servers --------------------------------------------------
  const server = http.createServer((req, res) => {
    const feed = { '/album.xml': ALBUM, '/single.xml': SINGLE }[req.url];
    if (!feed) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.end(feedXml(feed));
  });
  await new Promise((r) => server.listen(8766, '127.0.0.1', r));
  cleanups.push(['stop feed server', () => server.close()]);
  const keyPath = path.join(SCRATCH, 'key.pem');
  const certPath = path.join(SCRATCH, 'cert.pem');
  const cert = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', certPath, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!cert.ok) throw new Error(`openssl: ${cert.out}`);
  const media = https.createServer({ key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath) }, (req, res) => {
    if (!/^\/song\d\.wav$/.test(req.url || '')) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'audio/wav', 'Content-Length': WAV.length, 'Access-Control-Allow-Origin': '*' });
    res.end(req.method === 'HEAD' ? undefined : WAV);
  });
  await new Promise((r) => media.listen(8767, '127.0.0.1', r));
  cleanups.push(['stop media server', () => media.close()]);

  // --- app ----------------------------------------------------------------------
  // Another dev server on this port would get the test's writes, and it can use the production database.
  if (await fetch(APP).then(() => true, () => false)) throw new Error(`${APP} is in use: stop that server first`);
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
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
      // The feeds are served from 127.0.0.1, which the feed fetch guard refuses.
      // lib/feed-fetch.ts honours this for a loopback literal only, and never in production.
      FEED_FETCH_ALLOW_LOOPBACK: '1',
    },
  });
  cleanups.push(['stop next dev', () => { try { process.kill(-next.pid, 'SIGTERM'); } catch {} }]);
  for (let i = 0; i < 600; i++) {
    try { const r = await fetch(`${APP}/api/version`); if (r.ok) break; } catch {}
    await sleep(200);
  }
  if (!fs.readFileSync(path.join(SCRATCH, 'next.log'), 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');
  ok('the server runs with the network guard');

  console.log('\n1. Adding the two albums (POST /api/feeds)');
  const ids = {};
  for (const [key, file] of [['album', 'album.xml'], ['single', 'single.xml']]) {
    const added = await fetch(`${APP}/api/feeds`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ originalUrl: `${FEEDS}/${file}`, type: 'album' }),
    });
    check(added.status === 201, `${file} added (got ${added.status})`);
    ids[key] = psql(`select id from "Feed" where "originalUrl"='${FEEDS}/${file}'`);
    check(!!ids[key], `Feed row ${ids[key]}`);
  }
  // The reported row: the artist on the Feed only, none on the Track (production's row has none;
  // this import path copies the channel's author onto each track, so the test clears it).
  psql(`update "Track" set artist = null where "feedId" in ('${ids.album}', '${ids.single}')`);
  check(
    psql(`select count(*) from "Track" where "feedId"='${ids.album}' and artist is null`) === '2',
    'the album\'s Track rows carry no artist of their own (the reported shape)'
  );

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
  const clock = await pageClock(page);
  /** `ms` of the page's time, 10 times as fast, then a moment of real time (docs/testing.md, "Skip a wait"). */
  const pass = async (ms) => { await clock.skip(ms, { rate: 10 }); await sleep(REST_MS); };
  // A phone, as in the report (CDP device metrics with mobile: true).
  await page.emulate({
    viewport: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
    userAgent: await browser.userAgent(),
  });
  await page.evaluateOnNewDocument(seed);

  // Nothing leaves loopback: every other request is aborted and counted.
  const escaped = [];
  const lightningWrites = [];
  let lookups = [];
  await page.setRequestInterception(true);
  page.on('request', (req) => {
    const url = req.url();
    if (url.startsWith('data:') || url.startsWith('blob:')) return req.continue();
    let host = '';
    try { host = new URL(url).hostname; } catch {}
    if (host !== '127.0.0.1' && host !== 'localhost') {
      escaped.push(url.slice(0, 120));
      return req.abort();
    }
    if (url.includes('/api/lightning/') && req.method() !== 'GET') lightningWrites.push(url);
    if (url.includes('/api/music-tracks/')) lookups.push(url);
    return req.continue();
  });

  /** Clicks the leaf element whose text is exactly `text`, or a button labelled `label`. */
  const clickText = (text) => page.evaluate((t) => {
    const el = [...document.querySelectorAll('p,span,div,h2,h3,h4,button')]
      .find((e) => e.children.length === 0 && (e.textContent || '').trim() === t && e.offsetParent);
    if (!el) return false;
    el.click();
    return true;
  }, text);
  const clickLabel = (...labels) => page.evaluate((ls) => {
    const el = [...document.querySelectorAll('button,[role="button"]')]
      .find((e) => ls.includes(e.getAttribute('aria-label')) && e.offsetParent);
    if (!el) return false;
    el.click();
    return true;
  }, labels);

  /** Waits for the player's audio element to play; returns its source kind. */
  async function waitForPlayback() {
    let audio = null;
    for (let i = 0; i < 150; i++) {
      audio = await page.evaluate(() => {
        const a = [...document.querySelectorAll('audio')].find((e) => e.src && !e.paused);
        return a ? { blob: a.src.startsWith('blob:'), t: a.currentTime } : null;
      });
      if (audio && audio.t > 0) break;
      await sleep(200);
    }
    return audio;
  }

  /** Opens Now Playing from the player bar, then its Boost sheet; returns what the sheet says. */
  async function readBoostSheet(title) {
    const opened = await page.evaluate((t) => {
      const spans = [...document.querySelectorAll('span.font-bold')].filter((s) => (s.textContent || '').trim() === t);
      for (const s of spans) {
        const bar = s.closest('div.cursor-pointer');
        if (bar && bar.offsetParent) { bar.click(); return true; }
      }
      return false;
    }, title);
    check(opened, `opened Now Playing for "${title}"`);
    let boosted = false;
    for (let i = 0; i < 100 && !boosted; i++) {
      await sleep(100);
      // Now Playing's own Boost button: 56 px, "Send a boost".
      boosted = await page.evaluate(() => {
        const b = [...document.querySelectorAll('button[title="Send a boost"]')]
          .find((e) => e.offsetParent && e.getBoundingClientRect().width === 56);
        if (!b) return false;
        b.click();
        return true;
      });
    }
    check(boosted, 'pressed Now Playing\'s Boost button');
    if (process.env.E2E_SHOTS) await page.screenshot({ path: path.join(process.env.E2E_SHOTS, `sheet-${title.replace(/\W+/g, '-')}-${Date.now()}.png`) });
    let sheet = null;
    for (let i = 0; i < 100 && !sheet; i++) {
      await sleep(100);
      sheet = await page.evaluate(() => {
        const p = [...document.querySelectorAll('p')].find((e) => (e.textContent || '').trim() === 'Boosting' && e.offsetParent);
        return p ? true : null;
      });
    }
    check(!!sheet, 'the Boost sheet is open');
    // Expand the split list when there is one, then read the sheet's header box.
    await page.evaluate(() => {
      const b = [...document.querySelectorAll('button')].find((e) => /^(Value splits|Splitting \d+ sats) to \d+ recipients$/.test((e.textContent || '').trim()));
      b?.click();
    });
    await sleep(500);
    return page.evaluate(() => {
      const p = [...document.querySelectorAll('p')].find((e) => (e.textContent || '').trim() === 'Boosting' && e.offsetParent);
      const box = p?.parentElement;
      const text = box ? box.innerText : '';
      return {
        by: (text.match(/^by (.+)$/m) || [])[1] || null,
        noV4V: text.includes('No V4V payment info available for this track'),
        splits: (text.match(/(?:Value splits|Splitting \d+ sats) to (\d+) recipients/) || [])[1] || null,
        text,
      };
    });
  }

  const recipientsShown = (sheet, rows) => rows.every((r) => sheet.text.includes(r.name));

  // A. Control: the album page.
  console.log('\nA. The album page (control)');
  await page.goto(`${APP}/album/${ids.album}`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(2000);
  check(await clickText('Probe Song Two'), 'clicked "Probe Song Two"');
  const playA = await waitForPlayback();
  check(!!playA && playA.t > 0, 'song two plays from the network');
  const sheetA = await readBoostSheet('Probe Song Two');
  console.log(`    by: ${sheetA.by} | splits: ${sheetA.splits} | no V4V line: ${sheetA.noV4V}`);
  check(sheetA.by === ALBUM.artist, `the sheet names "${ALBUM.artist}"`);
  check(!sheetA.noV4V && sheetA.splits === '3', 'the sheet has the 3 recipients');
  check(recipientsShown(sheetA, ALBUM.rows), 'every recipient is listed by name');

  // B. The album downloaded from its album page, played from /downloads.
  console.log('\nB. The album downloaded from its album page, played from /downloads');
  await page.goto(`${APP}/album/${ids.album}`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(2000);
  // The first visible download control is the album's; the track rows' come after it.
  check(await clickLabel('Download for offline'), 'pressed the album\'s download button');
  let saved = 0;
  for (let i = 0; i < 200 && saved < 2; i++) {
    await sleep(200);
    saved = await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('StableKraftDownloadsDB');
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('downloads')) return resolve(0);
        const req = db.transaction('downloads', 'readonly').objectStore('downloads').getAll();
        req.onsuccess = () => resolve(req.result.length);
        req.onerror = () => resolve(0);
      };
      open.onerror = () => resolve(0);
    }));
  }
  check(saved === 2, `both songs downloaded (${saved})`);
  await page.goto(`${APP}/downloads`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(1500);
  check(await clickText(ALBUM.title), `expanded "${ALBUM.title}"`);
  await sleep(500);
  lookups = [];
  check(await clickLabel('Play Probe Song Two', 'Now playing Probe Song Two'), 'pressed Play on song two');
  const playB = await waitForPlayback();
  check(!!playB && playB.blob, 'song two plays from the downloaded copy');
  const sheetB = await readBoostSheet('Probe Song Two');
  console.log(`    by: ${sheetB.by} | splits: ${sheetB.splits} | no V4V line: ${sheetB.noV4V}`);
  check(sheetB.by === ALBUM.artist, `the sheet names "${ALBUM.artist}", not "Unknown Artist"`);
  check(!sheetB.noV4V && sheetB.splits === '3', 'the sheet has the 3 recipients, not "No V4V payment info"');
  check(recipientsShown(sheetB, ALBUM.rows), 'every recipient is listed by name');
  check(sheetB.text === sheetA.text, 'the sheet says exactly what it says on the album page');

  // C. One song downloaded on its own ("Individual tracks"), played from /downloads.
  console.log('\nC. A single track downloaded on its own, played from /downloads');
  await page.goto(`${APP}/album/${ids.single}`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(2000);
  // Open the track row's actions (a phone hides them behind "Show track actions"), then press the
  // row's download button: the last visible one, after the album's.
  check(await clickLabel('Show track actions'), 'opened the track row\'s actions');
  await sleep(1000);
  const rowDownload = await page.evaluate(() => {
    const all = [...document.querySelectorAll('button[aria-label="Download for offline"]')].filter((e) => e.offsetParent);
    const b = all[all.length - 1];
    if (!b || all.length < 2) return false;
    b.click();
    return true;
  });
  check(rowDownload, 'pressed the track row\'s download button');
  let loose = 0;
  for (let i = 0; i < 200 && loose < 1; i++) {
    await sleep(200);
    loose = await page.evaluate(() => new Promise((resolve) => {
      const open = indexedDB.open('StableKraftDownloadsDB');
      open.onsuccess = () => {
        const db = open.result;
        if (!db.objectStoreNames.contains('downloads')) return resolve(0);
        const req = db.transaction('downloads', 'readonly').objectStore('downloads').getAll();
        req.onsuccess = () => resolve(req.result.filter((r) => !r.albumId).length);
        req.onerror = () => resolve(0);
      };
      open.onerror = () => resolve(0);
    }));
  }
  check(loose === 1, `one individually saved track (${loose})`);
  await page.goto(`${APP}/downloads`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(1500);
  check(await clickText('Individual tracks'), 'expanded "Individual tracks"');
  await sleep(500);
  check(await clickLabel('Play Loose Song', 'Now playing Loose Song'), 'pressed Play on "Loose Song"');
  const playC = await waitForPlayback();
  check(!!playC && playC.blob, '"Loose Song" plays from the downloaded copy');
  const sheetC = await readBoostSheet('Loose Song');
  console.log(`    by: ${sheetC.by} | splits: ${sheetC.splits} | no V4V line: ${sheetC.noV4V}`);
  check(sheetC.by === SINGLE.artist, `the sheet names "${SINGLE.artist}"`);
  check(!sheetC.noV4V && sheetC.splits === '2', 'the sheet has its own 2 recipients');
  check(recipientsShown(sheetC, SINGLE.rows), 'every recipient is listed by name');

  // D. Offline mode: no lookup, and the local copy still plays.
  console.log('\nD. Offline mode on: play from /downloads');
  await page.evaluate(() => localStorage.setItem('sk_offline_mode', '1'));
  // Counted from before the page opens: the lookup runs when the page opens, not at the tap.
  lookups = [];
  await page.goto(`${APP}/downloads`, { waitUntil: 'networkidle2', timeout: 180000 });
  await pass(1500);
  check(await clickText(ALBUM.title), `expanded "${ALBUM.title}"`);
  await sleep(500);
  check(await clickLabel('Play Probe Song One', 'Now playing Probe Song One'), 'pressed Play on song one');
  const playD = await waitForPlayback();
  check(!!playD && playD.blob, 'song one plays from the downloaded copy in Offline mode');
  check(lookups.length === 0, `no track lookup in Offline mode (${lookups.length})`);
  await page.evaluate(() => localStorage.removeItem('sk_offline_mode'));

  console.log('\nNothing paid, nothing sent out');
  check(lightningWrites.length === 0, `no Lightning write request (${lightningWrites.length})`);
  const payCalls = await page.evaluate(() => window.__payCalls);
  check(payCalls === 0, `no payment call reached the wallet (${payCalls})`);
  check(escaped.length === 0, `no request left loopback (${escaped.length}${escaped.length ? `: ${escaped.slice(0, 3).join(', ')}` : ''})`);
}

try {
  await main();
} catch (err) {
  failures++;
  console.error('\n✖ aborted:', err?.stack || err);
} finally {
  for (const [name, fn] of cleanups.reverse()) {
    try { await fn(); } catch (e) { console.warn(`cleanup "${name}" failed:`, e?.message || e); }
  }
  // A failed run keeps the server log for a look; a passing run leaves nothing behind.
  if (failures) console.log(`\nserver log kept: ${path.join(SCRATCH, 'next.log')}`);
  else fs.rmSync(SCRATCH, { recursive: true, force: true });
  console.log(`\n${failures ? `${failures} check(s) FAILED` : 'ALL PASS'}`);
  process.exit(failures ? 1 : 0);
}
