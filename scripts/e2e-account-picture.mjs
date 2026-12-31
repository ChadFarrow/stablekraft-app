/**
 * npm run e2e:account-picture
 *
 * The account picture and the menu button stay while a signed-in person goes from page to page.
 *
 * Every page brings its own <AppLayout> with the menu in it. Until 2026-12-31 /favorites and the playlist pages
 * drew their loading page without it, so the picture and the button went away for as long as the API needed
 * (43 frames of 43 with an answer after 0.7 s) and then came back. This looks at the button in EVERY frame of two
 * rounds through the pages, with a picture that the browser may keep and with one it must ask for again (`no-cache`).
 * Then: a playlist that fails, a picture that is dead, a sign-out, and a sign-out while /favorites loads.
 *
 * The browser is Chrome, on a PRODUCTION build and with nothing beyond this machine:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * Needs a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none answers), Chrome
 * (CHROME_PATH), and the ports E2E_PORT (4060) to E2E_PORT + 2. E2E_HOLD=1 only keeps its servers up to look at.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-picture-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');
const sharp = require('sharp');

const PORT = Number(process.env.E2E_PORT || 4060);
const DB = `sk_picture_e2e_${PORT}`;
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname)) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const NEXT = `http://127.0.0.1:${PORT}`;
const APP = `http://127.0.0.1:${PORT + 1}`;
const HOST = `http://127.0.0.1:${PORT + 2}`;
/** What the live site needs for an answer: a loading page stands that long. */
const API_MS = 700;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');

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
const check = (cond, m, detail) => {
  if (!cond) failures++;
  console.log(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 700)}`}`);
};

// Large and noisy, as a photo is: a small flat one is decoded at once.
const PHOTO = await sharp({ create: { width: 1600, height: 1600, channels: 3, background: { r: 0, g: 230, b: 60 }, noise: { type: 'gaussian', mean: 128, sigma: 12 } } })
  .composite([{ input: { create: { width: 1600, height: 1600, channels: 4, background: { r: 0, g: 230, b: 60, alpha: 0.85 } } } }]).jpeg({ quality: 90 }).toBuffer();
const asked = [];
function servePicture(req, res) {
  asked.push(req.url);
  if (process.env.E2E_HOLD) console.log(`asked: ${req.url}`);
  setTimeout(() => {
    if (req.url.startsWith('/gone')) { res.writeHead(404); res.end(); return; }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': req.url.startsWith('/no-cache') ? 'no-cache' : 'public, max-age=86400', ETag: `"${req.url}"` });
    res.end(PHOTO);
  }, 300);
}
// These read a feed on the internet, so their answers are made here. The second one is an error.
const ANSWERS = {
  '/api/playlist/mmm': [200, { success: true, albums: [{ id: 'mmm', title: 'Probe list', artist: 'Various', tracks: [{ id: 'l1', title: 'List song', artist: 'Probe Band', audioUrl: `${HOST}/l1.mp3`, url: `${HOST}/l1.mp3`, duration: 180, publishedAt: '2026-01-01T00:00:00.000Z', feedTitle: 'One Album', guid: 'l1' }] }] }],
  '/api/playlist/tft-fast': [500, { error: 'no' }],
};
/** The favorites of this account take so long that the person signs out before they come. */
const LEAVER = 'leaver';
const LEAVER_MS = API_MS * 3;
/** In front of the app: the API answers as slowly as the live one, and a page may reach this machine only. */
function front(req, res) {
  const at = req.url.split('?')[0];
  const leaver = req.headers['x-nostr-user-id'] === LEAVER && /^\/api\/favorites\/(albums|tracks)$/.test(at);
  const slow = leaver ? LEAVER_MS : /^\/api\/(favorites|playlist|albums)/.test(req.url) ? API_MS : 0;
  setTimeout(() => {
    const [status, body] = leaver ? [200, { success: true, data: at.endsWith('albums') ? [{ id: 'old', title: 'Album of the old account', artist: 'Probe Band', type: 'album', medium: 'music' }] : [] }] : ANSWERS[at] ?? [];
    if (leaver) asked.push(`answered ${at}`);
    if (status) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return; }
    const up = http.request(NEXT + req.url, { method: req.method, headers: req.headers }, (r) => {
      const headers = { ...r.headers };
      if (headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replace(/img-src [^;]*/, `img-src 'self' data: blob: ${HOST}`).replace(/connect-src [^;]*/, "connect-src 'self'");
      res.writeHead(r.statusCode, headers);
      r.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  }, slow);
}

/** Runs in the page: what stands at the top right before each frame, and whether the page is a loading page. */
function watch() {
  window.__frames = [];
  const look = () => {
    const button = document.querySelector('button[title="User Menu"]');
    const img = button?.parentElement.querySelector('img');
    const r = button?.getBoundingClientRect();
    const text = document.querySelector('main')?.textContent ?? '';
    const what = !button ? 'no menu' : !img ? 'no picture' : img.complete && img.naturalWidth ? 'picture' : 'empty';
    window.__frames.push({ what: r ? `${what} ${Math.round(r.x)},${Math.round(r.y)}` : what, loading: /Loading (favorites|MMM|Mutton)/i.test(text), old: /old account/.test(text) });
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

const PAGES = ['/about', '/settings', '/favorites', '/album/one-album', '/playlist/mmm', '/admin', '/'];

/** A person who is signed in, with this picture. A NIP-05 sign-in needs no signer and no session. */
async function signedIn(browser, picture, id = 'probe') {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.evaluateOnNewDocument(watch);
  await page.goto(`${APP}/about`, { waitUntil: 'load' });
  await page.evaluate((user) => {
    localStorage.setItem('nostr_user', JSON.stringify(user));
    localStorage.setItem('nostr_login_type', 'nip05');
  }, { id, nostrPubkey: '0'.repeat(63) + '1', nostrNpub: 'npub1probe', displayName: 'Probe Person', avatar: HOST + picture });
  // As on every visit but the first: the service worker holds the page from its start. When it takes the page
  // over later, the browser asks for the picture once more, one time.
  await until(() => page.evaluate(() => !!navigator.serviceWorker?.controller), 20_000);
  await page.goto(APP, { waitUntil: 'load' });
  const now = () => page.evaluate(() => window.__frames.at(-1)?.what ?? '');
  /** To another page as a link does it. The frames of the way there, each kind with its number. */
  const go = async (to) => {
    await page.evaluate((u) => { window.__frames.length = 0; window.next.router.push(u); }, to);
    if (!(await until(() => page.evaluate((u) => location.pathname === u, to), 20_000, 50))) throw new Error(`${to} did not open`);
    await sleep(API_MS + 500); // longer than the API and the picture host need
    const frames = await page.evaluate(() => window.__frames);
    const seen = {};
    for (const f of frames) seen[f.what] = (seen[f.what] ?? 0) + 1;
    return { seen, loading: frames.filter((f) => f.loading).length, text: await page.evaluate(() => document.querySelector('main').textContent) };
  };
  const press = (sel, label) => page.evaluate((s, l) => { const b = [...document.querySelectorAll(s)].find((e) => e.title === l || e.textContent.trim() === l); b?.click(); return !!b; }, sel, label);
  const signOut = async () => (await press('button', 'User Menu')) && until(() => press('#sk-user-menu button', 'Logout'), 5_000, 20);
  return { page, now, go, signOut, close: () => context.close() };
}

async function main() {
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
  await db.feed.create({ data: { id: 'one-album', title: 'One Album', artist: 'Probe Band', type: 'album', medium: 'music', guid: 'one-album', originalUrl: 'https://feeds.example.com/one.xml', status: 'active', lastFetched: new Date(), updatedAt: new Date() } });
  await db.track.create({ data: { id: 'one-song', guid: 'one-song', title: 'One Song', artist: 'Probe Band', album: 'One Album', feedId: 'one-album', audioUrl: 'https://feeds.example.com/one.mp3', duration: 180, trackOrder: 1, updatedAt: new Date() } });
  await db.$disconnect();

  for (const [what, port, answer] of [['picture host', PORT + 2, servePicture], ['front', PORT + 1, front]]) {
    const srv = http.createServer(answer);
    await new Promise((r, no) => srv.once('error', no).listen(port, '127.0.0.1', r));
    cleanups.push([`stop the ${what}`, () => { srv.close(); srv.closeAllConnections(); }]);
  }

  if (await fetch(NEXT).then(() => true, () => false)) throw new Error(`port ${PORT} is in use`);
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
  if (!(await until(() => fetch(`${NEXT}/api/version`).then((r) => r.ok, () => false), 60_000, 300))) throw new Error(`the server did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1000)}`);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');
  if (process.env.E2E_HOLD) { console.log(`held: ${APP}, pictures ${HOST}`); await new Promise((r) => process.once('SIGTERM', r).once('SIGINT', r)); return; }

  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || findChrome(),
    headless: 'new',
    args: [
      '--mute-audio', '--disable-features=MacAppCodeSignClone',
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // this machine and nothing else
      `--user-data-dir=${path.join(SCRATCH, 'chrome')}`, '--no-first-run',
    ],
  });
  cleanups.push(['close Chrome', async () => { await browser.close(); await sleep(500); }]);

  const stays = async (kind) => {
    const picture = `/${kind}/me.jpg`;
    const t = await signedIn(browser, picture);
    check(await until(async () => (await t.now()).startsWith('picture'), 20_000), `${kind}: the home page shows the picture`, await t.now());
    await sleep(500);
    const at = await t.now();
    const first = asked.filter((u) => u === picture).length;
    for (const round of [1, 2]) {
      for (const to of PAGES) {
        const { seen, loading } = await t.go(to);
        check(seen[at] > 30 && Object.keys(seen).length === 1, `${kind}, round ${round}, ${to}: the picture and the button in every frame`, seen);
        // The playlist keeps its songs, so only its first visit has a loading page.
        if (to === '/favorites' || (round === 1 && to === '/playlist/mmm')) check(loading > 20, `${kind}, round ${round}, ${to}: and its loading page was there (${loading} frames)`);
      }
    }
    check(asked.filter((u) => u === picture).length === first, `${kind}: the host of the picture was asked no more`, asked);
    if (kind === 'normal') {
      const { seen, text } = await t.go('/playlist/tft');
      check(/Error Loading Playlist/.test(text) && Object.keys(seen).length === 1 && seen[at], 'a playlist that fails: the picture and the button in every frame', seen);
      check(await t.signOut(), 'the menu has the sign-out');
      check(await until(async () => (await t.now()).startsWith('no picture') && t.page.evaluate((h) => ![...document.images].some((i) => i.src.startsWith(h)), HOST), 5_000), 'after the sign-out no picture is left', await t.now());
      const after = await t.go('/favorites');
      check(Object.keys(after.seen).every((k) => k.startsWith('no picture')), '...also not on the next page', after.seen);
    }
    await t.close();
  };
  const dead = async () => {
    const t = await signedIn(browser, '/gone/me.jpg');
    const outline = () => t.page.evaluate(() => !!document.querySelector('button[title="User Menu"]')?.parentElement.querySelector('[title="Probe Person"] svg'));
    await until(async () => (await t.now()).startsWith('no picture'), 10_000);
    for (const to of ['/favorites', '/playlist/mmm']) {
      const { seen } = await t.go(to);
      check(await outline() && !seen['no menu'], `a dead picture, ${to}: the outline of a person`, seen);
    }
    // A new picture of the same account.
    await t.page.evaluate((avatar) => localStorage.setItem('nostr_user', JSON.stringify({ ...JSON.parse(localStorage.getItem('nostr_user')), avatar })), `${HOST}/normal/new.jpg`);
    await t.page.reload({ waitUntil: 'load' });
    check(await until(async () => (await t.now()).startsWith('picture') && t.page.evaluate(() => [...document.images].some((i) => i.src.endsWith('/normal/new.jpg'))), 10_000), 'a new picture of the account shows', await t.now());
    await t.close();
  };
  const leaves = async () => {
    const t = await signedIn(browser, '/normal/leaver.jpg', LEAVER);
    const text = () => t.page.evaluate(() => document.querySelector('main').textContent);
    await until(async () => (await t.now()).startsWith('picture'), 10_000);
    await t.page.evaluate(() => window.next.router.push('/favorites'));
    check(await until(async () => /Loading favorites/.test(await text()), 5_000, 20) && await t.signOut(), 'a sign-out while the favorites load');
    await t.page.evaluate(() => { window.__frames.length = 0; });
    // Chrome asks the same address again only after the first answer, so the page is empty for a moment longer.
    const ended = await until(async () => /No Favorite Albums/.test(await text()), LEAVER_MS + API_MS + 5_000);
    const answered = ['albums', 'tracks'].every((x) => asked.includes(`answered /api/favorites/${x}`));
    const old = await t.page.evaluate(() => window.__frames.filter((f) => f.old).length);
    check(ended && answered && old === 0, `...the answer for the old account never fills the page (${old} frames)`, (await text()).slice(0, 300));
    await t.close();
  };
  await Promise.all([stays('normal'), stays('no-cache'), dead(), leaves()]);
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
