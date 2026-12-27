/**
 * npm run e2e:block
 *
 * Browser test for <podcast:block> (lib/feeds/podcast-block.ts). Everything is on
 * loopback: a throwaway Postgres database, a local feed server whose block tags the
 * test changes between steps, `next dev` on 3001 with DATABASE_URL pointed at that
 * database, and headless Chrome. Nothing touches production, no podping is sent,
 * and nothing goes to Podcast Index. The one outside read is HeyCitizen's public
 * test feed. Its owner flips its block for podping tests (a bare `no` until late
 * 2026, a bare `yes` on 2026-12-10), so the test reads the live tags first and
 * expects what they say; the step is skipped when that host is down. The bare `no`
 * case itself is a local feed (`/bareno.xml`), so it never depends on that host.
 *
 * Steps: refuse a new blocked feed (bare yes, our slug) and add an open one, a
 * bare-no one and a google-only one; a refresh that adds a bare yes hides the album everywhere; a
 * manual Hide Feed survives the feed lifting its block; Restore brings it back; the
 * admin reparse (Step 5c) path writes the field too.
 *
 * Needs: a local Postgres (Homebrew's is started and stopped if none answers; set
 * E2E_PGDATA for another data directory), `.env` with a LOOPBACK DATABASE_URL (its
 * user is reused, the database name is swapped), Google Chrome (CHROME_PATH), and
 * ports 3001 and 8765 free. Stop any `npm run dev` first: it shares `.next`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { REST_MS, pageClock } from './page-clock.mjs';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-block-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { USER_AGENT } = require('./lib/user-agent.js');

const DB = 'sk_block_e2e';
// The local user from .env (Prisma CLI's file), the database name swapped; never production.
const DB_URL = (() => {
  const base = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(/^DATABASE_URL="?([^"\n]+)"?/m)[1];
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
// CHROME_PATH, else the first Chrome found on macOS or Linux (lib/probe-chrome.mjs).
const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const APP = 'http://127.0.0.1:3001';
const FEEDS = 'http://127.0.0.1:8765';
const ADMIN = crypto.randomBytes(24).toString('hex');
// The session id in the profile path lets the leftover checks know whose Chrome it is.
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-block`);
const HEYCITIZEN = 'https://files.heycitizen.xyz/Songs/Albums/TestAlbum/test.xml';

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

// --- feeds the test controls --------------------------------------------------
let albumBlocks = ''; // the block tags of /album.xml, changed between steps
const feedXml = (title, blocks, guid) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>${title}</title>
    <itunes:author>Block Tester</itunes:author>
    <description>podcast:block e2e</description>
    <podcast:guid>${guid}</podcast:guid>
    <podcast:medium>music</podcast:medium>
    <item>
      <title>${title} Song One</title>
      <guid isPermaLink="false">${guid}-1</guid>
      <enclosure url="${FEEDS}/song.mp3" length="1000" type="audio/mpeg"/>
      <itunes:duration>00:03:00</itunes:duration>
    </item>
${blocks}
  </channel>
</rss>`;
const FEED_DEFS = {
  '/album.xml': () => feedXml('Blockflip Album', albumBlocks, '11111111-1111-4111-8111-111111111111'),
  '/blocked.xml': () => feedXml('Bareyes Album', '<podcast:block>yes</podcast:block>', '22222222-2222-4222-8222-222222222222'),
  '/named.xml': () => feedXml('Namedslug Album', '<podcast:block id="stablekraft">yes</podcast:block>', '33333333-3333-4333-8333-333333333333'),
  '/google.xml': () => feedXml('Googleonly Album', '<podcast:block id="google">yes</podcast:block>', '44444444-4444-4444-8444-444444444444'),
  '/bareno.xml': () => feedXml('Bareno Album', '<podcast:block>no</podcast:block>', '55555555-5555-4555-8555-555555555555'),
};

/**
 * The channel-level <podcast:block> tags of a feed body, read with a regex: an
 * oracle of its own, not the app's parser. Channel level is the body with every
 * <item>…</item> taken out (a channel tag may come after the items); values other
 * than yes/no are dropped, as the spec says. The item cut is one linear pass, and
 * no part of the tag pattern can run past a `<` (the attributes are `[^<>]*`), so
 * each try ends at the next tag: many unclosed `<podcast:block ` tags cost linear
 * time, not tags × length (`[^>]*` took 8 s on 300 k characters). The value is
 * trimmed in JS.
 */
function withoutItems(xml) {
  const open = /<item[\s>]/g;
  let out = '';
  let from = 0;
  let m;
  while ((m = open.exec(xml))) {
    out += xml.slice(from, m.index);
    const close = xml.indexOf('</item>', m.index);
    if (close === -1) { from = xml.length; break; } // an unclosed item: the rest is item text
    from = close + '</item>'.length;
    open.lastIndex = from;
  }
  return out + xml.slice(from);
}

function channelBlocks(xml) {
  const channel = withoutItems(xml);
  return [...channel.matchAll(/<podcast:block(\s[^<>]*)?>([^<]*)<\/podcast:block>/g)]
    .map((m) => ({
      id: /\bid\s*=\s*["']([^"']*)["']/.exec(m[1] || '')?.[1]?.trim().toLowerCase(),
      value: m[2].trim().toLowerCase(),
    }))
    .filter((b) => b.value === 'yes' || b.value === 'no');
}

/** A remote tag, safe to print: an `id` keeps only slug characters. */
const describeBlock = (b) =>
  `${b.id !== undefined ? `id="${b.id.replace(/[^a-z0-9._-]/g, '?').slice(0, 40)}" ` : 'bare '}${b.value}`;

/** The spec's order of discovery for our slug: our `no`, then our `yes`, then a bare `yes`. */
function blocksStablekraft(blocks) {
  if (blocks.some((b) => b.id === 'stablekraft' && b.value === 'no')) return false;
  if (blocks.some((b) => b.id === 'stablekraft' && b.value === 'yes')) return true;
  return blocks.some((b) => b.id === undefined && b.value === 'yes');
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
  // Search uses trigram similarity; `db push` does not create extensions.
  psql('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  check(psql(`select count(*) from pg_extension where extname='pg_trgm'`) === '1', 'pg_trgm present for search');
  check(psql(`select column_default from information_schema.columns where table_name='Feed' and column_name='blocked'`) === 'false', 'Feed.blocked exists, default false');

  // --- feed server ------------------------------------------------------------
  const server = http.createServer((req, res) => {
    const def = FEED_DEFS[req.url];
    if (!def) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.end(def());
  });
  await new Promise((r) => server.listen(8765, '127.0.0.1', r));
  cleanups.push(['stop feed server', () => server.close()]);

  // --- app ----------------------------------------------------------------------
  // Another dev server on this port would get the test's writes, and it can use the production database.
  if (await fetch(APP).then(() => true, () => false)) throw new Error(`${APP} is in use: stop that server first`);
  const log = fs.openSync(path.join(SCRATCH, 'next.log'), 'w');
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
      // The feeds below are served from 127.0.0.1, which the feed fetch guard refuses.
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

  const api = async (method, p, body, admin = false) => {
    const r = await fetch(`${APP}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: `Bearer ${ADMIN}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, json };
  };
  const row = (url) => psql(`select id||'|'||blocked||'|'||"markedDead" from "Feed" where "originalUrl"='${url}'`);

  console.log('\n1. Adding feeds (POST /api/feeds)');
  let r = await api('POST', '/api/feeds', { originalUrl: `${FEEDS}/blocked.xml`, type: 'album' });
  check(r.status === 403 && r.json?.blocked === true, `bare yes → 403 blocked (got ${r.status})`);
  check(row(`${FEEDS}/blocked.xml`) === '', 'bare yes → no Feed row minted');
  r = await api('POST', '/api/feeds', { originalUrl: `${FEEDS}/named.xml`, type: 'album' });
  check(r.status === 403, `id="stablekraft" yes → 403 (got ${r.status})`);
  r = await api('POST', '/api/feeds', { originalUrl: `${FEEDS}/google.xml`, type: 'album' });
  check(r.status === 201, `id="google" yes → added (got ${r.status})`);
  check(/\|false\|false$/.test(row(`${FEEDS}/google.xml`)), 'google-only block → blocked=false');
  r = await api('POST', '/api/feeds', { originalUrl: `${FEEDS}/album.xml`, type: 'album' });
  check(r.status === 201, `no block → added (got ${r.status})`);
  const albumId = row(`${FEEDS}/album.xml`).split('|')[0];
  r = await api('POST', '/api/feeds', { originalUrl: `${FEEDS}/bareno.xml`, type: 'album' });
  check(r.status === 201, `bare no → added (got ${r.status})`);
  check(/\|false\|false$/.test(row(`${FEEDS}/bareno.xml`)), 'bare no → blocked=false');

  // The real feed: read its tags now, then expect what they say (see the header).
  // One GET, with the app's User-Agent (workspace rule 17), a time limit and a size limit,
  // and no redirect: a redirect elsewhere (loopback too) skips the step instead.
  const heyCitizenXml = await fetch(HEYCITIZEN, { headers: { 'User-Agent': USER_AGENT }, redirect: 'error', signal: AbortSignal.timeout(10000) })
    .then((x) => (x.ok ? x.text() : null), () => null)
    .then((text) => (text !== null && text.length <= 5_000_000 ? text : null), () => null);
  let heyCitizenBlocked = null; // null: the host is down (or the body is too large) and the step is skipped
  if (heyCitizenXml !== null) {
    const blocks = channelBlocks(heyCitizenXml);
    heyCitizenBlocked = blocksStablekraft(blocks);
    const said = blocks.length ? blocks.map(describeBlock).join(', ') : 'no block tag';
    // The server reaches this machine only, so the local feed server serves the body that was read here.
    FEED_DEFS['/heycitizen.xml'] = () => heyCitizenXml;
    const url = `${FEEDS}/heycitizen.xml`;
    r = await api('POST', '/api/feeds', { originalUrl: url, type: 'album' });
    const got = `got ${r.status}${r.json?.error ? ': ' + r.json.error : ''}`;
    if (heyCitizenBlocked) {
      check(r.status === 403 && r.json?.blocked === true, `HeyCitizen real feed (${said}) → 403 blocked (${got})`);
      check(row(url) === '', 'HeyCitizen → no Feed row minted');
    } else {
      check(r.status === 201, `HeyCitizen real feed (${said}) → added (${got})`);
      check(/\|false\|false$/.test(row(url)), 'HeyCitizen → blocked=false');
    }
  } else {
    console.log('  - HeyCitizen feed unreachable: its step is skipped');
  }

  // --- browser --------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
  // On macOS a chrome_crashpad_handler outlives Browser.close, reparented to launchd
  // (seen 2026-11-21). Note the ones running before the launch, and after the close
  // stop only a NEW orphan — never one that belongs to a Chrome someone else runs.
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
    args: ['--mute-audio', '--disable-features=MacAppCodeSignClone', `--user-data-dir=${PROFILE}`, '--no-first-run'],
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
  await page.setViewport({ width: 1280, height: 900 });

  // A fresh visit each time: the home page keeps the catalog in client storage and
  // renders it before its own refetch lands, so clear ALL of it, then wait for the
  // catalog response itself before reading the grid.
  const cdp = await page.target().createCDPSession();
  let lastCatalogBody = '';
  const apiGridHas = async (title) => {
    const r = await fetch(`${APP}/api/albums-fast?limit=50&offset=0&tier=all&filter=all`);
    return (await r.text()).includes(title);
  };
  const homeText = async () => {
    await cdp.send('Storage.clearDataForOrigin', { origin: APP, storageTypes: 'all' });
    // The catalog response carries a max-age, so Chrome's HTTP cache would hand back
    // the previous step's body; that is the same for every hide, not this change.
    await cdp.send('Network.clearBrowserCache');
    const catalog = page.waitForResponse((res) => res.url().includes('/api/albums-fast') && res.status() === 200, { timeout: 120000 });
    await page.goto(`${APP}/`, { waitUntil: 'domcontentloaded', timeout: 120000 });
    const res = await catalog;
    lastCatalogBody = await res.text().catch(() => '');
    await page.waitForNetworkIdle({ idleTime: 1000, timeout: 60000 }).catch(() => {});
    await pass(1500);
    return page.evaluate(() => document.body.innerText);
  };
  /** `shows`: a text that must come. After a fixed pause it was not there yet in one run of the old test. */
  const albumPage = async (id, shows) => {
    const resp = await page.goto(`${APP}/album/${id}`, { waitUntil: 'networkidle2', timeout: 120000 });
    await page.waitForFunction((t) => document.body.innerText.includes(t), { timeout: 30000, polling: 100 }, shows).catch(() => {});
    return { status: resp?.status(), text: await page.evaluate(() => document.body.innerText) };
  };
  const searchHas = async (q, title) => {
    const s = await api('GET', `/api/search?q=${encodeURIComponent(q)}`);
    return JSON.stringify(s.json || {}).includes(title);
  };
  const trackSearchHas = async (q, title) => {
    const s = await api('GET', `/api/tracks/search?q=${encodeURIComponent(q)}`);
    return JSON.stringify(s.json || {}).includes(title);
  };
  const refresh = async () => api('POST', '/api/feeds/refresh-by-url', { originalUrl: `${FEEDS}/album.xml` }, true);

  console.log('\n2. Before any block: the album shows');
  let home = await homeText();
  check(home.includes('Blockflip Album'), 'home grid shows Blockflip Album');
  check(home.includes('Googleonly Album'), 'home grid shows Googleonly Album (blocks only google)');
  check(home.includes('Bareno Album'), 'home grid shows Bareno Album (bare no)');
  if (heyCitizenBlocked === true) check(!home.includes("HeyCitizen's Test Album"), "home grid does not show HeyCitizen's Test Album (it blocks us now)");
  if (heyCitizenBlocked === false) check(home.includes("HeyCitizen's Test Album"), "home grid shows HeyCitizen's Test Album");
  check(!home.includes('Bareyes Album') && !home.includes('Namedslug Album'), 'refused feeds are nowhere on the grid');
  let ap = await albumPage(albumId, 'Blockflip Album Song One');
  check(ap.text.includes('Blockflip Album Song One'), `album page /album/${albumId} lists its track`);
  check(await searchHas('Blockflip', 'Blockflip Album'), 'search finds Blockflip Album');

  console.log('\n3. The feed adds a bare yes; a podping refresh hides it');
  albumBlocks = '<podcast:block>yes</podcast:block>';
  r = await refresh();
  check(r.status === 200, `refresh-by-url → 200 (got ${r.status})`);
  check(row(`${FEEDS}/album.xml`) === `${albumId}|true|false`, 'Feed.blocked=true, markedDead untouched');
  check(!(await apiGridHas('Blockflip Album')), 'albums-fast API no longer lists Blockflip Album');
  home = await homeText();
  console.log(`    (browser got albums-fast with Blockflip: ${lastCatalogBody.includes('Blockflip Album')})`);
  check(!home.includes('Blockflip Album'), 'home grid no longer shows Blockflip Album');
  check(home.includes('Googleonly Album'), 'the other albums still show');
  ap = await albumPage(albumId, 'Error loading album data');
  check(ap.text.includes('Error loading album data') && !ap.text.includes('Blockflip Album Song One'), `album page no longer shows the album (status ${ap.status})`);
  check(!(await searchHas('Blockflip', 'Blockflip Album')), 'search no longer finds it');
  check(!(await trackSearchHas('Blockflip', 'Blockflip Album Song One')), 'track search no longer finds its track');

  console.log('\n4. Chad hides it by hand while blocked; the feed then lifts its block');
  r = await api('POST', '/api/admin/feeds/mark-dead', { id: albumId, dead: true }, true);
  check(r.status === 200, `mark-dead (Hide Feed) → 200 (got ${r.status})`);
  albumBlocks = '<podcast:block>yes</podcast:block>\n    <podcast:block id="stablekraft">no</podcast:block>';
  r = await refresh();
  check(r.status === 200, `refresh-by-url → 200 (got ${r.status})`);
  check(row(`${FEEDS}/album.xml`) === `${albumId}|false|true`, 'Feed.blocked=false and markedDead STILL true (the manual hide stays)');
  home = await homeText();
  check(!home.includes('Blockflip Album'), 'still hidden on the grid: the manual hide wins');

  console.log('\n5. Chad restores it: it comes back');
  r = await api('POST', '/api/admin/feeds/mark-dead', { id: albumId, dead: false }, true);
  check(r.status === 200, `restore → 200 (got ${r.status})`);
  check(await apiGridHas('Blockflip Album'), 'albums-fast API lists Blockflip Album again');
  home = await homeText();
  console.log(`    (browser got albums-fast with Blockflip: ${lastCatalogBody.includes('Blockflip Album')})`);
  check(home.includes('Blockflip Album'), 'home grid shows Blockflip Album again');
  ap = await albumPage(albumId, 'Blockflip Album Song One');
  check(ap.text.includes('Blockflip Album Song One'), 'album page shows it again');

  console.log('\n6. The block goes away entirely (no tag): it stays visible');
  albumBlocks = '';
  r = await refresh();
  check(row(`${FEEDS}/album.xml`) === `${albumId}|false|false`, 'no tag → blocked=false');

  // The nightly paths write the field too; a reparse of the blocked state through the admin route:
  console.log('\n7. Admin reparse route (the nightly Step 5c path) also hides it');
  albumBlocks = '<podcast:block id="stablekraft">yes</podcast:block>';
  r = await api('POST', `/api/admin/feeds/${encodeURIComponent(albumId)}/reparse`, {}, true);
  check(r.status === 200, `admin reparse → 200 (got ${r.status})`);
  check(row(`${FEEDS}/album.xml`) === `${albumId}|true|false`, 'admin reparse → blocked=true');

  const nextLog = fs.readFileSync(path.join(SCRATCH, 'next.log'), 'utf8');
  check(/podcast:block: .* now blocked \(hidden\)/.test(nextLog), 'server log names the flip');
  const crashes = nextLog.match(/uncaughtException|Unhandled Runtime Error|PrismaClientValidationError/g);
  check(!crashes, `no uncaught errors in the server log${crashes ? ': ' + crashes.join(', ') : ''}`);
}

try {
  await main();
} catch (e) {
  failures++;
  console.error('FATAL', e);
} finally {
  for (const [name, fn] of cleanups.reverse()) {
    try { await fn(); } catch (e) { console.error(`cleanup ${name} failed:`, e.message); }
  }
  if (failures) console.log(`\nLogs kept in ${SCRATCH}`);
  else fs.rmSync(SCRATCH, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
  process.exit(failures ? 1 : 0);
}
