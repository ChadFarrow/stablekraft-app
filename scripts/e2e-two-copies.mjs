/**
 * npm run e2e:two-copies
 *
 * Browser test for lib/catalog/self-hosted-first.ts (2026-12-21): an album on Wavlake and on another
 * host is shown once, as the copy on the other host, in every list, and the hidden copy still opens
 * and plays with its own splits. Also nightly Step 5, which hands Longy's publisher row over to the
 * feed that is not on Wavlake (lib/feeds/publisher-handover.ts).
 *
 * The catalog is Longy's real one of that day (scripts/fixtures/longy-catalog.json: public titles,
 * ids and feed URLs) plus made-up albums: an artist with one copy of each album, a new copy that is
 * not ready, one that pays only a closed node, one like that whose Wavlake feed nobody named, two on
 * Fountain (one with a time split, and the other gets one in a refresh), a pair that nobody confirmed
 * (lib/catalog/self-hosted-artists.ts), three titles that stand twice on one side
 * (lib/catalog/one-tile-per-feed.ts), and one Henrik Flyman mirror. Songs and Lightning addresses are
 * made up; two Wavlake album ids are real ones from that list.
 *
 * It runs the standalone server of a PRODUCTION build. Build first, and again after a code change:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * Everything is on loopback: a throwaway Postgres database, and the server has no socket and no DNS beyond this
 * machine. The two real publisher feed URLs and one Fountain feed are answered here: a preload sends a
 * `fetch` for headstarts.uk, wavlake.com or feeds.fountain.fm to the local feed server. The browser reaches the app only; its song
 * requests are answered in the test, and any other request is aborted and fails the test.
 *
 * E2E_SHOTS=<folder> saves screenshots of the artist page and the search.
 *
 * Needs: a local Postgres (Homebrew's is started and stopped if none answers; set E2E_PGDATA for
 * another data directory), Google Chrome (CHROME_PATH), and ports 3001 and 8768 free (E2E_PORT=n: n and n + 1;
 * E2E_DIST: a build in another folder).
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
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-two-copies-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');

const DB = 'sk_two_copies_e2e';
// Loopback only: never production.
const DB_URL = (() => {
  const u = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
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
const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const PORT = Number(process.env.E2E_PORT || 3001);
const APP = `http://127.0.0.1:${PORT}`;
const FEED_PORT = process.env.E2E_PORT ? PORT + 1 : 8768;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const ADMIN = crypto.randomBytes(24).toString('hex');
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-two-copies`);
const SHOTS = process.env.E2E_SHOTS;

const cleanups = [];
let failures = 0;
const check = (cond, m, detail) => {
  if (!cond) failures++;
  console.log(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 600)}`}`);
};
const run = (cmd, args, env = {}, stdio) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8', stdio });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- the catalog ---------------------------------------------------------------
const GUID = '4d25f0dd-9270-4fb7-8aeb-ddd4a5213585';
const WAVLAKE_LIST = `https://wavlake.com/feed/artist/${GUID}`;
const NEW_LIST = 'https://headstarts.uk/msp/publisher-feeds/longy-everything-publisher-feed.xml';
const onWavlake = (url) => /^https:\/\/(www\.)?wavlake\.com\//.test(url);
const longy = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/longy-catalog.json'), 'utf8'));
const byArtist = (artist, publisher, albums) =>
  albums.map(([id, title, url, songs]) => ({ id, title, artist, type: 'album', guid: id, publisher, url, songs }));
const others = [
  // Did not move: three albums, one copy of each.
  ...byArtist('Stay Putters', 'stay-putters', [
    ['stay-1', 'First Light', 'https://wavlake.com/feed/music/stay-1', ['Dawn', 'Noon']],
    ['stay-2', 'Second Light', 'https://wavlake.com/feed/music/stay-2', ['Dusk']],
    ['stay-3', 'Potential', 'https://wavlake.com/feed/music/stay-3', ['Potential']],
  ]),
  // The new copy has one song of two: the Wavlake copy stays the shown one.
  ...byArtist('Angels Junk', null, [
    ['half-old', 'Shadow Test', 'https://wavlake.com/feed/music/c68f29a4-778b-46ba-92bb-279cd444b46b', ['One', 'Two']],
    ['half-new', 'Shadow Test', 'https://angelsjunkmusic.com/music/media/shadow-test/feed.xml', ['One']],
  ]),
  // The new copy pays only the closed getalby.com node: the Wavlake copy stays the shown one. Its row is
  // the later of the two (the order of this list), and that does not matter.
  ...byArtist('Anxious Observers', null, [
    ['closed-new', 'No Route Home', 'https://hoverstone.com/PC2/closed-test.xml', ['One']],
    ['closed-old', 'No Route Home', 'https://www.wavlake.com/feed/e3ad930a-b482-41f3-aa78-8f04e60398c9', ['One']],
    // The same, but the list does not name this Wavlake feed: both copies stay.
    ['unnamed-wavlake', 'Early Bird Test', 'https://wavlake.com/feed/music/00000000-0000-4000-8000-000000000000', ['One', 'Two']],
    ['unnamed-own', 'Early Bird Test', 'https://hoverstone.com/PC2/early-bird-test.xml', ['One']],
  ]),
  // Twice on one side: two feeds, one feed at two addresses, and a copy without songs.
  ...byArtist('Same Side', null, [
    ['side-single', 'Willow Grove', 'https://wavlake.com/feed/music/00000000-0000-4000-8000-000000000001', ['Willow']],
    ['side-ep', 'Willow Grove', 'https://wavlake.com/feed/music/00000000-0000-4000-8000-000000000002', ['Sun', 'Husk', 'Love']],
    ['side-slash', 'Homeward', 'https://www.same-side.example.com/feed/home/', ['Silk']],
    ['side-no-slash', 'Homeward', 'https://same-side.example.com/feed/home', ['Silk', 'Lake']],
    ['side-empty', 'Midnight Curb', 'https://same-side.example.com/midnight.xml', []],
    ['side-full', 'Midnight Curb', 'https://same-side.example.com/midnight test.xml', ['Curb']],
  ]),
  // Fountain is a shared host: the copy pays the confirmed addresses only, and has no time split.
  ...byArtist('Haleen', null, [
    ['fountain-old', 'Waterfall', 'https://wavlake.com/feed/music/fountain-old', ['One']],
    ['fountain-new', 'Waterfall', 'https://feeds.fountain.fm/fountain-new', ['One']],
    // Nobody confirmed this one, and it has more songs: the grid still shows the confirmed copy.
    ['fountain-other', 'Waterfall', 'https://two-places.example.com/waterfall.xml', ['One', 'Two']],
    ['split-old', 'Quarter Past', 'https://wavlake.com/feed/music/split-old', ['One']],
    ['split-new', 'Quarter Past', 'https://feeds.fountain.fm/split-new', ['One']],
  ]),
  // Nobody confirmed this artist's other host: both copies stay in every list.
  ...byArtist('Two Places', null, [
    ['places-wavlake', 'Unlisted Test', 'https://wavlake.com/feed/music/places-wavlake', ['Up', 'Down']],
    ['places-other', 'Unlisted Test', 'https://two-places.example.com/unlisted.xml', ['Up', 'Down', 'Left']],
  ]),
  ...byArtist('Henrik Flyman', null, [
    ['henrik-own', 'Unbreakable Test', 'https://henrikflyman.com/unbreakable-test.xml', ['Alpha']],
    ['henrik-mirror', 'Unbreakable Test', 'https://wavlake.com/feed/music/henrik-mirror', ['Alpha', 'Beta']],
  ]),
];
const catalog = [...longy, ...others];
/**
 * Feeds that no list of albums shows, whatever the reason: Chad hid it by hand, its <podcast:block>, a refresh that
 * failed for good, the blacklist. Not in `catalog`: only part 5 looks for their songs. One song has no audio, one is
 * switched off, and they stand in a feed that every list shows.
 */
const OFF_THE_LISTS = [
  { id: 'off-hidden', markedDead: true },
  { id: 'off-blocked', blocked: true },
  { id: 'off-error', status: 'error' },
  { id: 'lnurl-test-feed' },
].map((f) => ({ ...f, title: `Kept Out ${f.id}`, artist: `Kept Out ${f.id}` }));
const OFF_SONGS = [
  ...OFF_THE_LISTS.map((f) => ({ id: `${f.id}-song`, feedId: f.id, title: `Kept Out ${f.id}`, artist: f.artist })),
  { id: 'off-no-audio', feedId: 'stay-1', title: 'Kept Out no audio', artist: 'Kept Out no audio', audioUrl: '' },
  { id: 'off-inactive', feedId: 'stay-1', title: 'Kept Out inactive', artist: 'Kept Out inactive', status: 'inactive' },
];
/** Hidden copy -> shown copy, written out by hand: the answer the rule must give. */
const HIDDEN = {
  '93e3c7fe-a851-5c4c-8955-6a04f0f44edc': 'longy-bringing-it-all-back-home-to-you-now',
  '6b111f5d-3cc8-5af7-8640-152ca2f5c031': 'longy-katherines-wheel',
  'bdb18396-bb6d-50a8-8250-4d0814153eac': 'longy-live-at-the-606-club',
  '6420990': 'longy-love-schizophrenia',
  '53bf88e3-486c-537f-b531-c03e28e8bd71': 'longy-tape-up',
  'b8619983-c00a-5161-9fe6-6028530e1bda': 'longy-the-underclass',
  'trust-in-life-single-1768077942419': 'longy-trust-in-life',
  'f43057de-21aa-5e9e-a40f-555bbd1a29f6': 'longy-whos-your-boss',
  '6518226': '6a84b997-271a-520f-a782-1ce68d312c4f',
  'half-new': 'half-old',
  'closed-new': 'closed-old',
  'fountain-old': 'fountain-new',
};
const BOTH_STAY = ['places-other', 'places-wavlake', 'split-new', 'split-old', 'unnamed-own', 'unnamed-wavlake', 'side-single', 'side-ep'];
const isHidden = (id) => id in HIDDEN || id === 'henrik-mirror';
const longyShown = longy.filter((a) => !isHidden(a.id)).map((a) => a.id).sort();
const wavlakeOnly = longy.filter((a) => !isHidden(a.id) && onWavlake(a.url));

const payTo = (id) => ({ type: 'lightning', method: 'keysend', recipients: [{ name: id, type: 'lnaddress', address: `${id}@pay.example.com`, split: 100 }] });
const haleen = {
  type: 'lightning', method: 'lnaddress',
  recipients: [['haleen@fountain.fm', 90], ['boostbot@fountain.fm', 10]].map(([address, split]) => ({ name: address, type: 'lnaddress', address, split })),
};
const closedNode = {
  type: 'lightning', method: 'keysend',
  recipients: [{ name: 'closed', type: 'node', address: '030a58b8653d32b99200a2334cfe913e51dc7d155aa0116c176657a4f1722677a3', split: 100 }],
};
const PAYS = { 'fountain-new': haleen, 'split-new': haleen, 'closed-new': closedNode, 'unnamed-own': closedNode };
const TIME_SPLITS = { 'split-new': [{ startTime: 0, duration: 60, remotePercentage: 100, remoteItem: { feedGuid: 'elsewhere', itemGuid: 'song' } }] };

async function seed() {
  const db = new PrismaClient({ datasourceUrl: DB_URL });
  const at = (i) => new Date(Date.UTC(2026, 5, 1, 0, i));
  await db.feed.createMany({
    data: [
      { id: 'longy', title: 'Longy', artist: null, guid: GUID, originalUrl: WAVLAKE_LIST, cdnUrl: WAVLAKE_LIST, status: 'active' },
      {
        id: 'longy-longy-everything', title: 'Longy - Everything', artist: 'Longy', originalUrl: NEW_LIST, cdnUrl: NEW_LIST,
        guid: '9483051f-7532-493f-b582-950b412f596d', status: 'error',
        lastError: 'Unique constraint failed on the fields: (`guid`)',
      },
      { id: 'stay-putters', title: 'Stay Putters', artist: null, guid: 'stay-putters', originalUrl: 'https://wavlake.com/feed/artist/stay-putters', status: 'active' },
      // A second feed with that artist's name, on a host that no handover names.
      { id: 'stay-other', title: 'Stay Putters', artist: 'Stay Putters', guid: 'stay-other', originalUrl: 'https://stay-other.example.com/publisher.xml', status: 'active' },
    ].map((f, i) => ({ ...f, type: 'publisher', medium: 'publisher', createdAt: at(i), updatedAt: at(i), lastFetched: at(i) })),
  });
  await db.feed.createMany({
    data: catalog.map((a, i) => ({
      id: a.id, title: a.title, artist: a.artist, type: a.type, guid: a.guid, publisherId: a.publisher, originalUrl: a.url,
      cdnUrl: a.url, status: 'active', medium: 'music', v4vValue: PAYS[a.id] ?? payTo(a.id), createdAt: at(100 + i), updatedAt: at(100 + i),
      oldestItemPubdate: at(i), lastFetched: at(100 + i),
    })),
  });
  await db.track.createMany({
    data: catalog.flatMap((a) =>
      a.songs.map((title, n) => ({
        id: `${a.id}-song-${n}`, guid: `${a.id}-song-${n}`, title, artist: a.artist, album: a.title, feedId: a.id, duration: 200 + n,
        audioUrl: `https://songs.example.com/${a.id}/${n}.wav`, trackOrder: n + 1, publishedAt: at(n), createdAt: at(n), updatedAt: at(n),
        valueTimeSplits: TIME_SPLITS[a.id],
      }))
    ),
  });
  await db.feed.createMany({
    data: OFF_THE_LISTS.map((f, i) => ({
      status: 'active', type: 'album', medium: 'music', guid: f.id, originalUrl: `https://kept-out.example.com/${f.id}.xml`,
      v4vValue: payTo(f.id), createdAt: at(i), updatedAt: at(i), oldestItemPubdate: at(i), lastFetched: at(i), ...f,
    })),
  });
  await db.track.createMany({
    data: OFF_SONGS.map((t, i) => ({
      guid: t.id, album: t.title, duration: 200, audioUrl: `https://songs.example.com/${t.feedId}/0.wav`, trackOrder: 50 + i,
      // The newest songs of the catalog: page 1 of /library would show them first.
      publishedAt: at(90 + i), createdAt: at(i), updatedAt: at(i), v4vValue: payTo(t.id), ...t,
    })),
  });
  return db;
}

// --- the two publisher feeds, at their real URLs ---------------------------------
const listXml = (title, items) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>${title}</title>
    <itunes:author>Longy</itunes:author>
    <podcast:guid>${GUID}</podcast:guid>
    <podcast:medium>publisher</podcast:medium>
${items.map((a) => `    <podcast:remoteItem medium="music" feedGuid="${a.guid}" feedUrl="${a.url.replace(/&/g, '&amp;')}"/>`).join('\n')}
  </channel>
</rss>`;
const newItems = longy.filter((a) => !onWavlake(a.url));
// As on 2026-12-21: another album carries the GUID of "Substitute" in the new list.
const substitute = newItems.find((a) => a.id === 'longy-substitute');
// What a refresh of the confirmed Fountain copy reads: the same song and the same recipients, and now a time split.
const FOUNTAIN_FEED = 'https://feeds.fountain.fm/fountain-new';
const fountainXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
  <channel>
    <title>Waterfall</title>
    <itunes:author>Haleen</itunes:author>
    <podcast:guid>fountain-new</podcast:guid>
    <podcast:medium>music</podcast:medium>
    <item>
      <title>One</title>
      <guid>fountain-new-song-0</guid>
      <enclosure url="https://songs.example.com/fountain-new/0.wav" type="audio/wav" length="1"/>
      <podcast:value type="lightning" method="lnaddress">
        ${haleen.recipients.map((r) => `<podcast:valueRecipient name="${r.name}" type="lnaddress" address="${r.address}" split="${r.split}"/>`).join('\n        ')}
        <podcast:valueTimeSplit startTime="0" duration="60" remotePercentage="100">
          <podcast:remoteItem feedGuid="elsewhere" itemGuid="song" medium="music"/>
        </podcast:valueTimeSplit>
      </podcast:value>
    </item>
  </channel>
</rss>`;
const FEEDS = {
  [FOUNTAIN_FEED]: fountainXml,
  [WAVLAKE_LIST]: listXml('Longy', longy.filter((a) => onWavlake(a.url))),
  [NEW_LIST]: listXml('Longy - Everything', [...newItems, { ...substitute, url: 'https://headstarts.uk/msp/longy/if-your-love/if-your-love.xml' }]),
};
const FEED_HOSTS_ON_LOOPBACK = `
const hosts = new Set(['headstarts.uk', 'wavlake.com', 'www.wavlake.com', 'feeds.fountain.fm']);
const dns = require('node:dns');
const lookup = dns.promises.lookup;
dns.promises.lookup = (host, options) => (hosts.has(host) ? Promise.resolve([{ address: '93.184.216.34', family: 4 }]) : lookup.call(dns.promises, host, options));
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!hosts.has(URL.canParse(url) ? new URL(url).hostname : '')) return realFetch(input, init);
  return realFetch('http://127.0.0.1:${FEED_PORT}/?u=' + encodeURIComponent(url), { headers: init && init.headers, signal: init && init.signal });
};
console.warn('feed hosts on loopback: on');
`;

const WAV = (() => {
  const data = Buffer.alloc(8000 * 2 * 20); // 20 s of silence, 8 kHz mono
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(16000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
})();

/** The standalone server does not carry the static files; the Dockerfile copies them in the same way. */
function prepareServer() {
  if (!fs.existsSync(path.join(DIST, 'standalone/server.js'))) {
    throw new Error('no production build: run `NEXT_DIST_DIR=.next-build npm run build` first');
  }
  fs.cpSync(path.join(DIST, 'static'), path.join(DIST, 'standalone/.next-build/static'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'public'), path.join(DIST, 'standalone/public'), { recursive: true });
}

async function main() {
  // --- database -------------------------------------------------------------------
  if (!run('pg_isready', ['-h', 'localhost', '-p', '5432']).ok) {
    if (!PGDATA) throw new Error('no Postgres answers on loopback, and no Homebrew data directory was found (set E2E_PGDATA)');
    const s = run('pg_ctl', ['-D', PGDATA, '-l', path.join(SCRATCH, 'pg.log'), '-w', 'start'], {}, 'ignore');
    if (!s.ok) throw new Error(`pg_ctl start failed, see ${SCRATCH}/pg.log`);
    cleanups.push(['stop Postgres', () => run('pg_ctl', ['-D', PGDATA, '-m', 'fast', 'stop'])]);
  }
  run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB]);
  const created = run('createdb', ['-h', 'localhost', '-U', PGUSER, DB]);
  if (!created.ok) throw new Error(`createdb failed: ${created.out}`);
  cleanups.push(['drop database', () => run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB])]);
  const pushed = run(path.join(ROOT, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL });
  if (!pushed.ok) throw new Error(`db push: ${pushed.out}`);
  run('psql', ['-h', 'localhost', '-U', PGUSER, '-d', DB, '-c', 'CREATE EXTENSION IF NOT EXISTS pg_trgm']);
  const db = await seed();
  cleanups.push(['disconnect', () => db.$disconnect()]);

  // --- feed server and app ----------------------------------------------------------
  const feedReads = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, APP).searchParams.get('u');
    feedReads.push(url);
    if (!FEEDS[url]) { res.writeHead(404); return res.end(); }
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.end(FEEDS[url]);
  });
  await new Promise((r) => server.listen(FEED_PORT, '127.0.0.1', r));
  cleanups.push(['stop feed server', () => server.close()]);

  if (await fetch(APP).then(() => true, () => false)) throw new Error(`${APP} is in use: stop that server first`);
  prepareServer();
  const preload = path.join(SCRATCH, 'feed-hosts.cjs');
  fs.writeFileSync(preload, FEED_HOSTS_ON_LOOPBACK);
  const logFile = path.join(SCRATCH, 'next.log');
  const log = fs.openSync(logFile, 'w');
  const app = spawn(process.execPath, ['--require', preload, 'server.js'], {
    cwd: path.join(DIST, 'standalone'),
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(PORT),
      HOSTNAME: '127.0.0.1',
      DATABASE_URL: DB_URL,
      ADMIN_SECRET: ADMIN,
      SESSION_SECRET: crypto.randomBytes(48).toString('base64'),
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => app.kill('SIGTERM')]);
  for (let i = 0; i < 60; i++) {
    if (await fetch(`${APP}/api/version`).then((r) => r.ok, () => false)) break;
    await sleep(500);
  }
  const serverLog = () => fs.readFileSync(logFile, 'utf8');
  if (!serverLog().includes('loopback-only: on') || !serverLog().includes('feed hosts on loopback: on')) {
    throw new Error(`the server runs without the network guard: ${serverLog().slice(0, 800)}`);
  }
  const get = async (p) => (await fetch(`${APP}${p}`)).json();
  const post = async (p, body = {}) => {
    const r = await fetch(`${APP}${p}`, { method: 'POST', headers: { Authorization: `Bearer ${ADMIN}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, json: await r.json().catch(() => null) };
  };

  // --- browser ----------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const crashpads = () =>
    run('ps', ['-axo', 'pid=,ppid=,command=']).out.split('\n')
      .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(.*)$/))
      .filter((m) => m && m[3].includes('chrome_crashpad_handler'))
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]) }));
  const crashpadsBefore = new Set(crashpads().map((c) => c.pid));
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: ['--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required', `--user-data-dir=${PROFILE}`, '--no-first-run'],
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
  await page.setBypassServiceWorker(true);
  await page.setRequestInterception(true);
  const songsAsked = [];
  const refused = [];
  page.on('request', (req) => {
    const url = new URL(req.url());
    if (url.hostname === 'songs.example.com') {
      songsAsked.push(url.pathname);
      return req.respond({ status: 200, contentType: 'audio/wav', headers: { 'Access-Control-Allow-Origin': '*' }, body: WAV });
    }
    if (['127.0.0.1', 'localhost'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol)) return req.continue();
    refused.push(url.origin);
    return req.abort();
  });
  const phone = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
  const desktop = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
  const open = async (p, viewport = desktop) => {
    await page.setViewport(viewport);
    await page.goto(`${APP}${p}`, { waitUntil: 'networkidle2', timeout: 60000 });
    await sleep(1000);
  };
  /** The album ids that the page links to, once each, sorted. */
  const albumLinks = () =>
    page.evaluate(() => [...new Set([...document.querySelectorAll('main a[href^="/album/"], a[href^="/album/"]')].map((a) => decodeURIComponent(a.getAttribute('href').split('/album/')[1].split(/[?#]/)[0])))].sort());
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  const shot = async (name) => {
    if (!SHOTS) return;
    fs.mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: path.join(SHOTS, `${name}.png`) });
  };
  const twice = (ids) => ids.map((id) => catalog.find((a) => a.id === id)?.title.toLowerCase().trim()).filter((t, i, all) => all.indexOf(t) !== i);

  const artistPage = async (label) => {
    console.log(`\n${label}`);
    for (const [size, viewport] of [['phone', phone], ['desktop', desktop]]) {
      await open('/publisher/longy', viewport);
      const ids = await albumLinks();
      check(same(ids, longyShown), `${size}: the ${longyShown.length} releases, each once`, {
        missing: longyShown.filter((id) => !ids.includes(id)), extra: ids.filter((id) => !longyShown.includes(id)),
      });
      const sizes = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      check(sizes[0] <= sizes[1], `${size}: no sideways scroll (${sizes.join(' / ')})`);
      await shot(`artist-${size}`);
      const heading = await page.evaluate(() => document.querySelector('h1')?.textContent.trim());
      check(heading === 'Longy', `${size}: the heading is the artist`, heading);
    }
    const ids = await albumLinks();
    check(twice(ids).length === 0, 'no title twice', twice(ids));
    check(wavlakeOnly.length === 9 && wavlakeOnly.every((a) => ids.includes(a.id)), `the ${wavlakeOnly.length} albums that only Wavlake has are there`);
  };
  await artistPage('1. The artist page of Longy');

  console.log('\n2. An artist who did not move');
  await open('/publisher/stay-putters');
  check(same(await albumLinks(), ['stay-1', 'stay-2', 'stay-3']), 'all three albums stay', await albumLinks());

  console.log('\n3. Search');
  await open('/search?q=longy');
  let ids = await albumLinks();
  check(ids.length > 0 && !ids.some(isHidden) && twice(ids).length === 0, `the page shows ${ids.length} albums, no title twice`, ids.filter(isHidden));
  await shot('search-desktop');
  await open('/search?q=longy', phone);
  await shot('search-phone');
  const longyByName = longyShown.filter((id) => longy.find((a) => a.id === id).artist === 'Longy');
  for (const fuzzy of ['true', 'false']) {
    const { results } = await get(`/api/search?q=longy&limit=200&fuzzy=${fuzzy}`);
    const albums = results.albums.map((a) => a.id);
    check(longyByName.every((id) => albums.includes(id)) && !albums.some(isHidden), `API, fuzzy=${fuzzy}: every shown copy, no hidden copy (${albums.length})`, albums.filter(isHidden));
    const songs = results.tracks.map((t) => t.feedId);
    check(songs.length > 0 && !songs.some(isHidden), `API, fuzzy=${fuzzy}: ${songs.length} songs, none from a hidden copy`);
    const artist = results.artists.find((a) => a.name === 'Longy');
    check(artist?.albumCount === longyByName.length, `API, fuzzy=${fuzzy}: the artist has ${artist?.albumCount} releases`, artist);
  }
  const trackSearch = await get('/api/tracks/search?q=butterfly');
  check(trackSearch.total > 0 && !trackSearch.all.some((t) => isHidden(t.feedId)), `track search: ${trackSearch.total} songs, none from a hidden copy`);
  const half = (await get('/api/search?q=shadow%20test&type=albums')).results.albums.map((a) => a.id);
  check(same(half, ['half-old']), 'a new copy with fewer songs: the Wavlake copy is the shown one', half);
  const unlisted = (await get('/api/search?q=unlisted%20test&type=albums')).results.albums.map((a) => a.id).sort();
  check(same(unlisted, ['places-other', 'places-wavlake']), 'a pair that nobody confirmed: both copies are found', unlisted);

  console.log('\n4. The other lists');
  const lists = {
    'home grid': (await get('/api/albums-fast?limit=500&tier=all&filter=all')).albums.map((a) => a.feedId || a.id),
    'New': (await get('/api/feeds/recent?limit=200')).albums.map((a) => a.feedId || a.id),
    'albums': (await get('/api/albums?limit=0')).albums.map((a) => a.feedId || a.id),
    'publisher API': (await get('/api/publishers/longy')).publisherItems.map((a) => a.feedGuid),
    'parsed feeds': (await get('/api/parsed-feeds')).feeds.map((f) => f.id),
  };
  for (const [name, list] of Object.entries(lists)) {
    // These two never dropped Henrik Flyman's mirrors, and his own rule stays as it is.
    const gone = list.filter((id) => isHidden(id) && !(id === 'henrik-mirror' && ['albums', 'parsed feeds'].includes(name)));
    check(list.length > 0 && gone.length === 0, `${name}: ${list.length} rows, no hidden copy`, gone);
    const albumsOnly = name === 'New' ? wavlakeOnly.filter((a) => a.type === 'album') : wavlakeOnly;
    check(albumsOnly.every((a) => list.includes(a.id)), `${name}: the Wavlake-only albums are there`, albumsOnly.filter((a) => !list.includes(a.id)).map((a) => a.id));
  }
  for (const [name, list] of Object.entries(lists)) {
    if (name === 'publisher API') continue; // Longy's own list.
    check(BOTH_STAY.every((id) => list.includes(id)), `${name}: both copies stay of a pair that nobody confirmed, of a Fountain copy with a time split, of an unfinished copy beside a Wavlake feed that nobody named, and of two feeds on Wavlake`, BOTH_STAY.filter((id) => !list.includes(id)));
    check(['closed-old', 'fountain-new'].every((id) => list.includes(id)), `${name}: the Wavlake copy when the new one pays a closed node, and the confirmed Fountain copy`);
  }
  check(/\[superseded-copies\].*nobody confirmed.*3 in all/.test(serverLog()) && ['["places-wavlake","places-other"]', '["split-old","split-new"]', '["fountain-old","fountain-other"]'].every((pair) => serverLog().includes(pair)), 'the server log names those three pairs');
  check(!lists['home grid'].includes('fountain-other') && lists.albums.includes('fountain-other'), 'home grid: the confirmed copy wins over one with more songs on its side');
  const side = lists['home grid'].filter((id) => id.startsWith('side-')).sort();
  check(same(side, ['side-ep', 'side-full', 'side-no-slash', 'side-single']), 'home grid: two feeds are two tiles, one feed at two addresses is one, and a copy without songs gives way', side);
  for (const name of ['home grid', 'albums']) {
    check(lists[name].includes('henrik-own') && lists[name].includes('stay-3') && lists[name].includes('longy-potential'), `${name}: Henrik's own album, and one title by two artists, stay`);
  }
  await open('/');
  ids = await albumLinks();
  check(ids.length > 0 && !ids.some(isHidden), `the home page shows ${ids.length} albums, no hidden copy`, ids.filter(isHidden));
  await open('/?filter=singles', phone);
  ids = await albumLinks();
  check(['side-single', 'side-full'].every((id) => ids.includes(id)) && !ids.includes('side-slash') && !ids.includes('side-empty'), 'the singles on a phone: the single that has the title of an EP is there', ids.filter((id) => id.startsWith('side-')));
  await shot('singles-phone');

  const artistCard = async (id) => {
    const cards = (await get('/api/publishers?limit=200')).publishers.filter((p) => p.title === 'Longy');
    check(cards.length === 1 && cards[0].id === id && cards[0].itemCount === longyByName.length, `one artist card, ${cards[0]?.itemCount} releases, row "${cards[0]?.id}"`, cards);
  };
  await artistCard('longy');
  const stay = (await get('/api/publishers?limit=200')).publishers.filter((p) => p.title === 'Stay Putters').map((p) => p.id);
  check(same(stay, ['stay-putters']), 'an artist with a second publisher feed that nobody confirmed keeps the first one on the card', stay);

  console.log('\n5. /library: the songs of the lists, and no others');
  const library = async (query) => get(`/api/tracks?${query}`);
  const feedsOf = (answer) => [...new Set(answer.tracks.map((t) => t.feedId))];
  // Henrik Flyman's mirror stays, as in "albums" and "parsed feeds" above.
  const listed = catalog.filter((a) => !(a.id in HIDDEN));
  const listedSongs = listed.reduce((sum, a) => sum + a.songs.length, 0);
  const everySong = await library('limit=500');
  check(
    same(feedsOf(everySong).sort(), listed.filter((a) => a.songs.length > 0).map((a) => a.id).sort()),
    `the songs of ${feedsOf(everySong).length} feeds: every shown copy, no hidden copy, no feed that no list shows`,
    feedsOf(everySong).filter((id) => !listed.some((a) => a.id === id))
  );
  check(!everySong.tracks.some((t) => t.title.startsWith('Kept Out')), 'no song without audio, and none that is switched off', everySong.tracks.filter((t) => t.title.startsWith('Kept Out')).map((t) => t.id));
  check(everySong.tracks.length === listedSongs, `${listedSongs} songs`, everySong.tracks.length);
  const firstPage = await library('page=1&limit=50');
  check(firstPage.pagination.total === listedSongs && firstPage.pagination.totalPages === Math.ceil(listedSongs / 50), 'the count of the songs and of the pages leaves them out too', firstPage.pagination);
  for (const query of ['search=kept%20out', 'artist=kept%20out', 'album=kept%20out', 'search=kept%20out&hasV4V=true']) {
    const answer = await library(query);
    check(answer.pagination.total === 0, `${query}: nothing`, feedsOf(answer));
  }
  const butterfly = await library('search=butterfly&limit=500');
  check(butterfly.tracks.length > 0 && !butterfly.tracks.some((t) => t.feedId in HIDDEN), `search=butterfly: ${butterfly.tracks.length} songs, none from a hidden copy`, feedsOf(butterfly));
  const filterLists = (await post('/api/tracks/search', { query: 'kept out', pagination: { page: 1, limit: 0 } })).json;
  check(filterLists.pagination.total === 0 && filterLists.facets.artists.length === 0 && filterLists.facets.albums.length === 0, 'the artists and albums to filter by: none of them', filterLists.facets);
  const keptOut = await get('/api/tracks/search?q=kept%20out');
  check(keptOut.total === 0, 'track search: none of them', keptOut.all.map((t) => t.feedId));
  // The heart page and a download ask for one album by its id.
  for (const [id, songs] of [['off-hidden', 1], ['off-blocked', 1], ['off-error', 1], ['53bf88e3-486c-537f-b531-c03e28e8bd71', catalog.find((a) => a.id === '53bf88e3-486c-537f-b531-c03e28e8bd71').songs.length]]) {
    const answer = await library(`feedId=${id}&limit=500&sortBy=trackOrder&sortOrder=asc`);
    check(answer.tracks.length === songs && answer.tracks.every((t) => t.feedId === id), `feedId=${id}: an album that is asked for by its id still gives its songs (${songs})`, answer.tracks.length);
  }
  const { album: byLink } = await get('/api/albums/off-hidden');
  check(byLink?.feedId === 'off-hidden' && same(byLink.v4vValue?.recipients?.map((r) => r.address), ['off-hidden@pay.example.com']), 'the album link of a feed that Chad hid still opens it, and it pays its own recipient', byLink);
  for (const [asked, given] of [['100000', 500], ['501', 500], ['500', 500], ['50', 50], ['-100000', 0], ['0', 0], ['many', 50], ['', 50]]) {
    const { pagination, tracks } = await library(`limit=${asked}`);
    check(pagination?.limit === given && tracks.length <= given, `limit=${asked || '(empty)'}: ${given} songs at most`, pagination);
  }
  for (const [size, viewport] of [['phone', phone], ['desktop', desktop]]) {
    await open('/library', viewport);
    const rows = await page.evaluate(() => document.querySelectorAll('button[aria-label^="Play "]').length);
    check(rows === 50 && !(await page.evaluate(() => document.body.innerText.includes('Kept Out'))), `${size}: the page shows 50 songs, none of them`, rows);
    await shot(`library-${size}`);
    await page.type('input[aria-label="Search tracks, artists, albums"]', 'kept out');
    await sleep(1500);
    check(await page.evaluate(() => !document.body.innerText.includes('Kept Out') && document.querySelectorAll('button[aria-label^="Play "]').length === 0), `${size}: nor does its search`);
  }

  console.log('\n6. The hidden copy still opens and plays, with its own splits');
  for (const [hidden, shown] of [['53bf88e3-486c-537f-b531-c03e28e8bd71', 'longy-tape-up'], ['6518226', HIDDEN['6518226']]]) {
    for (const id of [hidden, shown]) {
      const { album } = await get(`/api/albums/${id}`);
      const pays = album?.v4vValue?.recipients?.map((r) => r.address);
      check((album?.feedId || album?.id) === id && same(pays, [`${id}@pay.example.com`]), `/api/albums/${id}: this copy, and it pays its own recipient`, { id: album?.feedId, pays });
    }
    songsAsked.length = 0;
    await open(`/album/${hidden}`, phone);
    const title = catalog.find((a) => a.id === hidden).title;
    const text = await page.evaluate(() => document.body.innerText);
    check(text.includes(title), `/album/${hidden} opens "${title}"`);
    const pressed = await page.evaluate((label) => {
      const button = document.querySelector(`button[aria-label=${JSON.stringify(label)}]`);
      button?.click();
      return Boolean(button);
    }, `Play ${title}`);
    let playing = null;
    for (let i = 0; i < 40 && !playing; i++) {
      await sleep(250);
      playing = await page.evaluate(() => {
        const a = [...document.querySelectorAll('audio')].find((e) => e.src && !e.paused && e.currentTime > 0);
        return a ? a.src : null;
      });
    }
    check(Boolean(playing) && songsAsked.includes(`/${hidden}/0.wav`), 'it plays its own first song', { pressed, playing, songsAsked });
  }

  console.log('\n7. Nightly Step 5: the publisher row follows the feed that is not on Wavlake');
  const rows = async () => Object.fromEntries((await db.feed.findMany({ where: { id: { in: ['longy', 'longy-longy-everything'] } } })).map((f) => [f.id, f]));
  feedReads.length = 0;
  const step5 = await post('/api/parse-feeds?action=parse-publishers');
  let r = await rows();
  check(step5.status === 200 && r.longy.originalUrl === NEW_LIST && r.longy.guid === GUID && r.longy.lastFetched, 'the row with the GUID reads the new feed', { step5, r });
  const second = r['longy-longy-everything'];
  check(second.originalUrl === WAVLAKE_LIST && second.status === 'active' && second.lastError === null, 'the second row reads the Wavlake list, active', second);
  check(feedReads.includes(NEW_LIST) && feedReads.includes(WAVLAKE_LIST), 'the same night reads both lists', feedReads);
  for (const id of ['longy', 'longy-longy-everything']) {
    const reparse = await post(`/api/admin/feeds/${id}/reparse`);
    check(reparse.status === 200, `reparse of ${id} → 200`, reparse);
  }
  r = await rows();
  check(r.longy.guid === GUID && r['longy-longy-everything'].guid === second.guid, 'both rows keep their GUID');
  const before = JSON.stringify([r.longy.originalUrl, r['longy-longy-everything'].originalUrl]);
  await post('/api/parse-feeds?action=parse-publishers');
  r = await rows();
  check(JSON.stringify([r.longy.originalUrl, r['longy-longy-everything'].originalUrl]) === before, 'the next night changes nothing');
  await artistPage('8. The artist page after the handover');
  await artistCard('longy');

  console.log('\n9. A refresh of a copy asks the rule again at once');
  const listsNow = async () => ({
    'home grid': (await get('/api/albums-fast?limit=500&tier=all&filter=all')).albums.map((a) => a.feedId || a.id),
    'New': (await get('/api/feeds/recent?limit=200')).albums.map((a) => a.feedId || a.id),
    'albums': (await get('/api/albums?limit=0')).albums.map((a) => a.feedId || a.id),
    'search': (await get('/api/search?q=waterfall&type=albums')).results.albums.map((a) => a.id),
  });
  for (const [name, list] of Object.entries(await listsNow())) {
    check(list.includes('fountain-new') && !list.includes('fountain-old'), `${name}: before, one copy`);
  }
  const refresh = await post('/api/feeds/refresh-by-url', { originalUrl: FOUNTAIN_FEED });
  const song = await db.track.findUnique({ where: { id: 'fountain-new-song-0' } });
  check(refresh.status === 200 && feedReads.includes(FOUNTAIN_FEED) && song.valueTimeSplits?.length === 1, 'the refresh stores the time split', { refresh, splits: song.valueTimeSplits });
  for (const [name, list] of Object.entries(await listsNow())) {
    check(['fountain-new', 'fountain-old', 'fountain-other'].every((id) => list.includes(id)), `${name}: after, both copies, and the one that nobody confirmed`, list.filter((id) => id.startsWith('fountain')));
  }

  console.log('\n10. Nothing went wrong on the way');
  check(refused.length === 0, 'the browser asked no other host', [...new Set(refused)]);
  const crashes = serverLog().match(/uncaughtException|unhandledRejection|PrismaClient\w*Error|superseded-copies\] read failed/g);
  check(!crashes, 'no crash and no database error in the server log', crashes);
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
