/**
 * npm run e2e:covers
 *
 * A cover that cannot be loaded is asked for once, and then the placeholder stands in its place. In a
 * real browser every cover answers 404, and this counts the requests to each address in 3 s, as a phone and as
 * a computer:
 *
 *   home (grid and list) · the hits of the search field · /search · /publisher (grid and list) ·
 *   /favorites (albums, songs, community) · the album page, its player bar, Now Playing · a playlist ·
 *   the list of playlists · the featured playlist · /library · /radio · /downloads
 *
 * On main before this test (2026-12-26) one dead cover of the live home page was asked for 115 times in
 * 15 s: the handler set only `src`, and the browser takes the `srcset` first (lib/image-fallback.ts).
 *
 * The browser answers for the covers, so nothing leaves this machine. Everything else is on loopback: a
 * throwaway database, one song over TLS, and the standalone server of a PRODUCTION build:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * E2E_LANES=home,player runs only those. E2E_SHOTS=<folder> keeps a picture of each place.
 *
 * Needs: a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none answers),
 * Chrome (CHROME_PATH), openssl, and the ports E2E_PORT (4060) and E2E_PORT + 1.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-covers-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');

const PORT = Number(process.env.E2E_PORT || 4060);
const DB = `sk_covers_e2e_${PORT}`;
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname)) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const CHROME = process.env.CHROME_PATH || findChrome();
const APP = `http://127.0.0.1:${PORT}`;
const songUrl = (name) => `https://127.0.0.1:${PORT + 1}/${name}.wav`;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-covers-${PORT}`);
const SHOTS = process.env.E2E_SHOTS;
const SESSION = 'e2e-covers-session';
const WATCH_MS = 3_000;
const SIZES = {
  phone: { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true },
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false },
};
/** The picture itself, and one more for code that reads its colors. */
const MAX = 2;

const cleanups = [];
let failures = 0;
const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, step = 100) => {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
};

// Silence, 8 kHz mono, 3 minutes.
const WAV = (() => {
  const bytes = 16_000 * 180;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + bytes, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(16_000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(bytes, 40);
  return Buffer.concat([h, Buffer.alloc(bytes)]);
})();
function serveSong(req, res) {
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const from = range ? Number(range[1]) : 0;
  const body = WAV.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined);
  res.writeHead(range ? 206 : 200, {
    'Access-Control-Allow-Origin': '*', 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': body.length,
    ...(range && { 'Content-Range': `bytes ${from}-${from + body.length - 1}/${WAV.length}` }),
  });
  res.end(body);
}

// A host that next/image may optimize, so the <img> gets a srcset, as most covers have.
const cover = (name, type = 'png') => `https://thebearsnare.com/dead-${name}.${type}`;
/** Song 2 of the album. In the lane `player` this one is there. */
const LIVE = 'https://thebearsnare.com/live.png';
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
/** Any picture of a feed, direct, through the optimizer or through the proxy. The app's own files are not covers. */
const isCover = (url) => /^https:\/\/(?!127\.)|\/_next\/image\?url=(https|%2Fapi%2Fproxy-image)|\/api\/proxy-image/.test(url);

// These two read a feed or relays on the internet, so their answers are made here.
const ANSWERS = {
  '/api/playlist/mmm': {
    success: true,
    albums: [{
      id: 'mmm', title: 'Dead list', artist: 'Various', coverArt: cover('list'),
      tracks: [1, 2, 3].map((n) => ({
        id: `list-${n}`, title: `List song ${n}`, artist: 'Probe Band', audioUrl: songUrl(`list-${n}`), url: songUrl(`list-${n}`), duration: 180,
        image: cover(`list-song-${n}`), publishedAt: '2026-01-01T00:00:00.000Z', feedTitle: 'Dead Album', guid: `list-${n}`,
      })),
    }],
  },
  '/api/playlists': { success: true, data: [{ id: 'dead', name: 'Dead playlist', description: '', trackCount: 3, image: cover('playlist') }] },
  '/api/nostr/global-favorites': {
    success: true,
    people: [{
      pubkey: 'ab'.repeat(32), npub: 'npub1probe', displayName: 'Probe Fan', avatar: cover('fan'), favoriteCount: 1, mostRecentAt: 1766700000,
      favorites: [{ type: 'album', item: { id: 'dead-album', title: 'Dead Album', artist: 'Probe Band', image: cover('fan-album'), trackCount: 2 }, favoritedAt: 1766700000, nostrEventId: 'e1', originalItemId: 'dead-album' }],
    }],
  },
};

const lanes = {
  async home(t) {
    await t.place('home, grid', () => t.open('/', 'Dead Album'));
    await t.place('home, list', () => t.press('List view'));
  },
  async search(t, size) {
    await t.place('the hits of the search field', async () => {
      await t.open('/', 'Dead Album');
      if (size === 'phone') await t.press('Open search');
      const field = await t.page.evaluateHandle(() => [...document.querySelectorAll('input[aria-label="Search"]')].find((e) => e.offsetParent));
      await field.type('Dead');
      return until(() => t.page.evaluate(() => /Dead Song/.test(document.body.innerText)), 15_000);
    });
    await t.place('/search', () => t.open('/search?q=Dead', 'Dead Song 1'));
  },
  async publisher(t) {
    await t.place('/publisher, grid', () => t.open('/publisher/probe-band', 'Dead Album'));
    await t.place('/publisher, list', () => t.press('List view'));
  },
  async favorites(t) {
    await t.place('/favorites, albums', () => t.open('/favorites', 'Dead Album'));
    await t.place('/favorites, songs', () => t.open('/favorites?tab=tracks', 'Dead Song 1'));
    await t.place('/favorites, community', () => t.open('/favorites?tab=community', 'Probe Fan'));
    t.check(await t.page.evaluate(() => !!document.querySelector('[data-avatar="none"] svg')?.getClientRects().length), 'a person with a dead picture gets the outline of a person');
  },
  /** The person's own picture. A NIP-05 sign-in needs no signer and no session. */
  async person(t) {
    await t.page.evaluateOnNewDocument((user) => {
      localStorage.setItem('nostr_user', JSON.stringify(user));
      localStorage.setItem('nostr_login_type', 'nip05');
    }, { id: 'probe', nostrPubkey: '0'.repeat(63) + '1', nostrNpub: 'npub1probe', displayName: 'Probe Person', avatar: cover('me') });
    const outlines = (inside) => t.page.evaluate((s) => [...document.querySelectorAll(`${s} [data-avatar="none"] svg`)].filter((e) => e.getClientRects().length).length, inside);
    await t.place('/settings', () => t.open('/settings', 'Probe Person'), 2 /* the menu's button has it too */);
    t.check((await outlines('main')) === 1, 'the profile in the settings gets the outline of a person', await outlines('main'));
    await t.press('User Menu');
    t.check(await until(async () => (await outlines('#sk-user-menu')) === 1, 5_000), 'so does the profile in the menu', await outlines('#sk-user-menu'));
  },
  async player(t) {
    await t.place('the album page', () => t.open('/album/dead-album', 'Dead Song 1'));
    await t.place('the player bar', async () => {
      await t.press('Play Dead Song 1');
      return until(() => t.page.$('[role="region"][aria-label="Player"] img'), 15_000);
    });
    await t.place('Now Playing', async () => {
      await t.press('Open the full player');
      return until(() => t.page.$('[role="dialog"][aria-label="Now playing"] img'), 5_000);
    });
    // The same <img>: the placeholder gives way to the next song's cover.
    await t.press('Next track');
    const shown = () => t.page.evaluate(() => { const i = document.querySelector('[role="dialog"][aria-label="Now playing"] img'); return i?.complete && i.naturalWidth > 0 && i.currentSrc; });
    t.check(await until(async () => /live\.png/.test(await shown()), 10_000), 'Now Playing, the next song: its cover shows', await shown());
  },
  async playlist(t) {
    await t.place('a playlist', () => t.open('/playlist/mmm', 'List song 1'));
    await t.place('the list of playlists', () => t.open('/playlist/index', 'Dead playlist'));
  },
  async featured(t) {
    await t.place('the featured playlist of /music-tracks', () => t.open('/music-tracks', 'Featured Playlist'), 2 /* many of its songs share the cover of the show: 1 to 3 requests, all in the first 0.1 s */);
  },
  async library(t) {
    await t.place('/library', () => t.open('/library', 'Dead Song 1'));
    await t.place('/library, a song plays', () => t.press('Play Dead Song 1'));
  },
  async radio(t) {
    await t.place('/radio', async () => {
      await t.page.goto(`${APP}/radio`, { waitUntil: 'load' });
      await until(() => t.page.$('main button'), 10_000);
      await sleep(2_000); // the albums load first
      await t.page.evaluate(() => [...document.querySelectorAll('button')].find((e) => e.offsetParent && /start|play/i.test(e.getAttribute('aria-label') || e.textContent))?.click());
      return until(() => t.page.evaluate(() => /StableKraft Radio/.test(document.body.innerText) && [...document.images].some((i) => i.className.includes('rounded-2xl'))), 15_000);
    });
  },
  async downloads(t) {
    await t.open('/album/dead-album', 'Dead Song 1');
    await t.press('Download for offline');
    await t.place('/downloads', async () => {
      await until(() => t.page.evaluate(() => new Promise((ok) => {
        const open = indexedDB.open('StableKraftDownloadsDB');
        open.onerror = () => ok(false);
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('downloads')) { db.close(); return ok(false); }
          const all = db.transaction('downloads', 'readonly').objectStore('downloads').getAll();
          all.onsuccess = () => { db.close(); ok(all.result.length === 2); };
          all.onerror = () => { db.close(); ok(false); };
        };
      })), 30_000, 500);
      return t.open('/downloads', 'Dead Album');
    });
  },
};

async function openLane(browser, name, size) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(SIZES[size]);
  await page.setBypassCSP(true); // the functions of this test run in the page
  await page.evaluateOnNewDocument((id) => localStorage.setItem('favorites-session-id', id), SESSION);
  const asked = new Map();
  const outside = [];
  await page.setRequestInterception(true);
  page.on('request', (r) => {
    const url = r.url();
    const { pathname, hostname } = new URL(url);
    if (isCover(url) && name === 'player' && url.includes('live.png')) return r.respond({ status: 200, contentType: 'image/png', headers: { 'Access-Control-Allow-Origin': '*' }, body: PIXEL });
    if (isCover(url)) {
      asked.set(url, (asked.get(url) ?? 0) + 1);
      return r.respond({ status: 404, contentType: 'text/plain', headers: { 'Access-Control-Allow-Origin': '*' }, body: 'no such cover' });
    }
    if (ANSWERS[pathname]) return r.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(ANSWERS[pathname]) });
    if (/^https?:/.test(url) && hostname !== '127.0.0.1') outside.push(url);
    return r.continue();
  });
  const out = [];
  const check = (cond, m, detail) => {
    if (!cond) failures++;
    out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 700)}`}`);
  };
  const t = {
    page, check,
    async open(at, text) {
      await page.goto(APP + at, { waitUntil: 'load', timeout: 60_000 });
      return until(() => page.evaluate((s) => document.body.innerText.includes(s), text), 30_000);
    },
    async press(label) {
      const find = () => page.evaluateHandle((s) => [...document.querySelectorAll('button')].find((e) => e.getClientRects().length && (e.getAttribute('aria-label') || e.title).includes(s)) ?? null, label);
      const button = await until(async () => (await find()).asElement(), 10_000);
      await button?.evaluate((e) => e.click());
      return !!button;
    },
    /** Go there, wait, and count. */
    async place(what, go, pictures = 1 /* of the one address, on this page */) {
      const max = MAX * pictures;
      asked.clear();
      if (!(await go())) check(false, `${what}: the page is there`);
      await sleep(WATCH_MS);
      const counts = [...asked].sort((a, b) => b[1] - a[1]);
      const most = counts[0]?.[1] ?? 0;
      if (!counts.length) check(false, `${what}: a dead cover was asked for`);
      check(most <= max, `${what}: ${counts.length} dead covers, each asked for ${max} times at most (${most})`, counts.slice(0, 3).map(([url, n]) => `${n} x ${url.replace(APP, '').slice(0, 130)}`));
      // What the person sees: no broken picture, and a placeholder (or no picture at all) in its place.
      const broken = await page.evaluate(() => [...document.images].filter((i) => i.checkVisibility({ checkOpacity: true }) && i.complete && !i.naturalWidth).map((i) => i.currentSrc || i.src));
      check(broken.length === 0, `${what}: no broken picture`, broken);
      const placeholders = await page.evaluate(() => [...document.images].filter((i) => i.getClientRects().length && /album-placeholder/.test(i.currentSrc)).length);
      out.push(`      placeholders in the page: ${placeholders}`);
      if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `${what.replace(/\W+/g, '-').replace(/^-|-$/g, '')}-${size}.png`) });
    },
  };
  try { await lanes[name](t, size); } catch (e) { check(false, `aborted: ${e?.stack || e}`); }
  check(outside.length === 0, `no request left this machine (${outside.length})`, outside.slice(0, 3));
  console.log(`\n${name} (${size})\n${out.join('\n')}`);
  await context.close();
}

async function main() {
  // --- database -----------------------------------------------------------------
  const pg = ['-h', ADMIN_DB.hostname, '-p', ADMIN_DB.port || '5432'];
  if (!run('pg_isready', pg).ok) {
    if (!PGDATA) throw new Error('no Postgres answers on loopback (set E2E_DATABASE_URL or E2E_PGDATA)');
    if (!run('pg_ctl', ['-D', PGDATA, '-l', path.join(SCRATCH, 'pg.log'), '-w', 'start']).ok) throw new Error('pg_ctl start failed');
    cleanups.push(['stop Postgres', () => run('pg_ctl', ['-D', PGDATA, '-m', 'fast', 'stop'])]);
  }
  const sql = (url, q) => { const r = run('psql', [url.toString(), '-v', 'ON_ERROR_STOP=1', '-c', q]); if (!r.ok) throw new Error(r.out); };
  sql(ADMIN_DB, `drop database if exists ${DB}`);
  sql(ADMIN_DB, `create database ${DB}`);
  cleanups.push(['drop database', () => sql(ADMIN_DB, `drop database if exists ${DB} with (force)`)]);
  const pushed = run(path.join(ROOT, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL });
  if (!pushed.ok) throw new Error(`db push: ${pushed.out}`);
  sql(DB_URL, 'create extension if not exists pg_trgm');
  const db = new PrismaClient({ datasourceUrl: DB_URL });
  for (const [id, title] of [['dead-album', 'Dead Album'], ['dead-second', 'Dead Second']]) {
    await db.feed.create({
      data: { id, title, artist: 'Probe Band', type: 'album', medium: 'music', guid: id, image: cover(id, id === 'dead-second' ? 'gif' : 'png') /* a GIF has a still picture first */, originalUrl: `https://feeds.example.com/${id}.xml`, status: 'active', lastFetched: new Date(), updatedAt: new Date() },
    });
    await db.track.createMany({
      data: [1, 2].map((n) => ({
        id: `${id}-${n}`, guid: `${id}-${n}`, title: id === 'dead-album' ? `Dead Song ${n}` : `Dead Other ${n}`, artist: 'Probe Band', album: title, feedId: id,
        image: `${id}-${n}` === 'dead-album-2' ? LIVE : cover(`${id}-${n}`), audioUrl: songUrl(`${id}-${n}`), duration: 180, trackOrder: n, updatedAt: new Date(),
      })),
    });
  }
  await db.favoriteAlbum.create({ data: { sessionId: SESSION, feedId: 'dead-album' } });
  await db.favoriteTrack.create({ data: { sessionId: SESSION, trackId: 'dead-album-1' } });
  await db.$disconnect();

  // --- song and app ----------------------------------------------------------------
  const [key, cert] = [path.join(SCRATCH, 'key.pem'), path.join(SCRATCH, 'cert.pem')];
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const media = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveSong);
  await new Promise((r) => media.listen(PORT + 1, '127.0.0.1', r));
  cleanups.push(['stop song server', () => { media.close(); media.closeAllConnections(); }]);

  if (await fetch(APP).then(() => true, () => false)) throw new Error(`port ${PORT} is in use`);
  if (!fs.existsSync(path.join(DIST, 'standalone/server.js'))) throw new Error('no production build: run `NEXT_DIST_DIR=.next-build npm run build` first');
  fs.cpSync(path.join(DIST, 'static'), path.join(DIST, 'standalone', path.basename(DIST), 'static'), { recursive: true });
  fs.cpSync(path.join(path.dirname(DIST), 'public'), path.join(DIST, 'standalone/public'), { recursive: true });
  const logFile = path.join(SCRATCH, 'next.log');
  const log = fs.openSync(logFile, 'w');
  const server = spawn(process.execPath, ['server.js'], {
    cwd: path.join(DIST, 'standalone'),
    stdio: ['ignore', log, log],
    env: {
      ...process.env, NODE_ENV: 'production', PORT: String(PORT), HOSTNAME: '127.0.0.1', DATABASE_URL: DB_URL,
      ADMIN_SECRET: crypto.randomBytes(24).toString('hex'), SESSION_SECRET: crypto.randomBytes(48).toString('base64'),
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => server.kill('SIGTERM')]);
  if (!(await until(() => fetch(`${APP}/api/version`).then((r) => r.ok, () => false), 60_000, 300))) throw new Error(`the server did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1000)}`);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  // --- browser ----------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
  if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [
      '--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // this machine and nothing else
      '--ignore-certificate-errors', // the song server's certificate is self-signed; this browser is the test's own
      `--user-data-dir=${PROFILE}`, '--no-first-run',
    ],
  });
  cleanups.push(['close Chrome', async () => { await browser.close(); await sleep(500); fs.rmSync(PROFILE, { recursive: true, force: true }); }]);
  const wanted = process.env.E2E_LANES?.split(',') ?? Object.keys(lanes);
  const todo = wanted.flatMap((name) => Object.keys(SIZES).map((size) => [name, size]));
  await Promise.all([0, 1, 2].map(async () => { for (let next; (next = todo.shift()); ) await openLane(browser, ...next); }));
}

try {
  await main();
} catch (err) {
  failures++;
  console.error('\n✖ aborted:', err?.stack || err);
} finally {
  for (const [what, fn] of cleanups.reverse()) {
    try { await fn(); } catch (e) { console.error(`cleanup "${what}" failed: ${e?.message || e}`); }
  }
  fs.rmSync(SCRATCH, { recursive: true, force: true });
}
console.log(failures ? `\n✖ ${failures} check(s) failed` : '\n✔ all checks passed');
process.exit(failures ? 1 : 0);
