/**
 * npm run e2e:sign-out
 *
 * What the pages show after a sign-out. A page that shows nobody signed in shows the favorites of this browser: right
 * after the sign-out, when the sign-out request fails, and after a reload. The next account gets its own list.
 *
 * Each case is a browser context of its own, with a signed session as a sign-in with a signer makes it:
 *   list     a sign-out on /favorites: the page loads again with the favorites of this browser
 *   hearts   a sign-out on an album page: the hearts are those of this browser
 *   refused  the sign-out request gets an error: the same, after a reload too, and a heart tap saves for this browser
 *   dead     no request is answered from the sign-out on: an error, and empty lists
 *   timer    a heart tap on /favorites and a sign-out within the half second before its reload
 *   next     a sign-in with a second account right after the sign-out, through the real dialog
 *   session  the sign-out request fails: the session has ended all the same, and one request of the next page load deletes it
 *   admin    the admin session ends with the sign-out, on a page that is not the admin page
 *   again    a failed sign-out, then a sign-in with a second account: its session holds, the first one's are gone
 *   site     a page of another site sends the sign-out and the sign-in: refused, and the person stays signed in
 *   wallet   a sign-out disconnects the wallet, and the boost settings are there for the same person. A session that ends by
 *            itself disconnects nothing. Another person after that: no wallet, and the defaults
 *   webln    the same sign-out with the wallet of a browser extension, which the next sign-in connects again
 *   running  a sign-out while a boost runs in the same tab: that boost ends, and nothing is paid after it
 *   early    a sign-out while the saved wallet is still connecting: it does not come back
 *   out      a sign-out while a second tab pays: what the wallet has stays paid, and nothing more is asked of it
 *   deaf     the same, with a second tab that does not hear of it: the check before each wallet call stops the boost
 *   tabs     as out, but with no sign-out: the session of the first person ends, and another person signs in
 *   frozen   the same, with a second tab that does not hear of it
 *   first    the first sign-in of a browser is no other account: a second tab stays as it is
 *   older    a browser from before it kept whose wallet it holds: the same, by the signer that signed in there last
 *   remote   the other person signs in with a remote signer (bunker://): the same
 *   nip05    the other person signs in with a NIP-05 address, which has no signer: the same
 *   note     a paid boost whose Nostr note fails, with a remote signer that sleeps or refuses: the sheet, and the message of a
 *            closed sheet, say first that the boost is paid; "Reconnect" speaks of the next boost; nothing is paid twice
 *
 * The browser is Chrome, on a PRODUCTION build and with nothing beyond this machine. Every key is made here.
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * Needs a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none answers), Chrome
 * (CHROME_PATH), openssl, and the ports E2E_PORT (4060) to E2E_PORT + 2. The wallets and the remote signer are stand-ins on
 * the last one: nothing is paid. E2E_LANES=list,next runs only those; E2E_SCREENS=<folder> keeps pictures of `note`.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { WebSocketServer } from 'ws';
import { findChrome } from '../lib/probe-chrome.mjs';
import { SESSION_COOKIE_NAME, signSession } from '../lib/auth/session.ts';
import { ADMIN_COOKIE_NAME, signAdminSession } from '../lib/admin-session.ts';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-sign-out-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');
const { finalizeEvent, generateSecretKey, getPublicKey, nip19, nip44 } = require('nostr-tools');

const PORT = Number(process.env.E2E_PORT || 4060);
const DB = `sk_sign_out_e2e_${PORT}`;
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname) || ADMIN_DB.search) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const NEXT = `http://127.0.0.1:${PORT}`;
const APP = `http://127.0.0.1:${PORT + 1}`;
/** The relay of the wallets, and the song: a page plays a song over https only. */
const WALLETS = `wss://127.0.0.1:${PORT + 2}`;
/** The same relay for a remote signer: a production build opens no relay on a loopback address, so the test browser gives it a name. */
const SIGNER = `wss://signer.test:${PORT + 2}`;
const SESSION_SECRET = crypto.randomBytes(48).toString('base64');
const ADMIN_SECRET = crypto.randomBytes(24).toString('hex');
/** lane → the key of its first person, who is an admin and has an admin session too. */
const ADMINS = Object.fromEntries(['session', 'admin', 'again', 'site'].map((lane) => [lane, generateSecretKey()]));
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
/** The way to the live server and back takes about this long. On loopback the order of two requests is chance. */
const NET_MS = 80;
/** The menu is drawn signed out, and the page starts its load right after that: a frame may lie between the two. */
const STEP_MS = 100;

const cleanups = [];
let failures = 0;
const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, step = 50) => {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
};

const FIRST = 'Album of the first account';
const SECOND = 'Album of the second account';
const OWN = 'Album of this browser';
const NEW = 'Album of the community';
const PAYS = 'Album that takes boosts';
/** Three payees of a boost of 100 sats. */
const PAYEES = [['02', 60], ['03', 30], ['02', 10]].map(([start, split], i) => ({ name: `Payee ${i + 1}`, type: 'node', address: start + String(i + 1).repeat(64), split }));
const slug = (title) => title.toLowerCase().replaceAll(' ', '-');

/** lane → how its sign-out request ends, and whether the API is out of reach. The lane is in a cookie of its context. */
const net = {};
const COMMUNITY = {
  success: true, status: 'ok', totals: { people: 1, favorites: 1 },
  people: [{ pubkey: 'c'.repeat(64), npub: 'npub1community', displayName: 'Somebody', favoriteCount: 1, mostRecentAt: 1_760_000_000, favorites: [{ type: 'album', item: { id: slug(NEW), title: NEW, artist: 'Probe Band' }, favoritedAt: 1_760_000_000, nostrEventId: 'e1', originalItemId: slug(NEW) }] }],
};
/** A wallet that a person connects with a nostr+walletconnect:// link. It writes down what it is asked to pay; `hold` keeps its answers, `slow` the one that a connect waits for. */
const wallets = new Map();
function makeWallet() {
  const [sk, secret] = [generateSecretKey(), generateSecretKey()];
  const me = { sk, heard: [], asked: [], hold: null, slow: null, link: `nostr+walletconnect://${getPublicKey(sk)}?relay=${encodeURIComponent(WALLETS)}&secret=${Buffer.from(secret).toString('hex')}` };
  wallets.set(getPublicKey(sk), me);
  return me;
}
/** A remote signer that holds the key of an account. `mood`: 'sleeps' answers nothing, 'refuses' signs nothing; `hold` keeps that answer back. */
const signers = new Map();
function makeSigner(userSk) {
  const [sk, secret] = [generateSecretKey(), crypto.randomBytes(8).toString('hex')];
  const me = { sk, userSk, mood: '', hold: null, heard: [], link: `bunker://${getPublicKey(sk)}?relay=${encodeURIComponent(SIGNER)}&secret=${secret}` };
  signers.set(getPublicKey(sk), me);
  return me;
}
/** The relay of both: it answers each request as the wallet or the signer that it is for. */
function serveRelay(ws) {
  const send = (...msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
  const subs = new Map(); // the request, or the key of an app, that a subscription waits for → its ids
  const waits = (what, id) => subs.set(what, [...(subs.get(what) ?? []), id]);
  const now = () => Math.floor(Date.now() / 1000);
  const methods = ['get_info', 'get_balance', 'pay_invoice', 'pay_keysend'];
  ws.on('error', () => {});
  ws.on('message', async (raw) => {
    const [type, a, filter] = JSON.parse(raw.toString());
    if (type === 'REQ') {
      const wallet = wallets.get(filter.authors?.[0]);
      if (wallet && filter.kinds?.includes(13194)) send('EVENT', a, finalizeEvent({ kind: 13194, created_at: now(), tags: [['encryption', 'nip44_v2']], content: methods.join(' ') }, wallet.sk));
      for (const what of filter['#e'] ?? filter['#p'] ?? []) waits(what, a);
      send('EOSE', a);
    }
    if (type !== 'EVENT') return;
    send('OK', a.id, true, '');
    const to = a.tags.find((t) => t[0] === 'p')?.[1];
    const signer = a.kind === 24133 && signers.get(to);
    if (signer?.mood === 'sleeps') return;
    if (signer) {
      const key = nip44.getConversationKey(signer.sk, a.pubkey);
      const { id, method, params } = JSON.parse(nip44.decrypt(a.content, key));
      signer.heard.push(method);
      if (method === 'sign_event') await signer.hold;
      const result = { connect: () => 'ack', ping: () => 'pong', get_public_key: () => getPublicKey(signer.userSk), sign_event: () => signer.mood !== 'refuses' && JSON.stringify(finalizeEvent(JSON.parse(params[0]), signer.userSk)) }[method]?.();
      const content = nip44.encrypt(JSON.stringify(result ? { id, result } : { id, error: `unsupported: ${method}` }), key);
      const event = finalizeEvent({ kind: 24133, created_at: now(), tags: [['p', a.pubkey]], content }, signer.sk);
      for (const sub of subs.get(a.pubkey) ?? []) send('EVENT', sub, event);
      return;
    }
    const wallet = wallets.get(to);
    if (a.kind !== 23194 || !wallet) return;
    const key = nip44.getConversationKey(wallet.sk, a.pubkey);
    const { method, params } = JSON.parse(nip44.decrypt(a.content, key));
    wallet.heard.push(method);
    if (method.startsWith('pay_')) {
      const boost = params.tlv_records?.find((r) => r.type === 7629169)?.value;
      wallet.asked.push({ sats: params.amount / 1000, name: boost && JSON.parse(Buffer.from(boost, 'hex').toString()).sender_name });
      await wallet.hold;
    }
    if (method === 'get_info') await wallet.slow;
    const result = { get_info: { alias: 'probe', methods }, get_balance: { balance: 1_000_000 } }[method] ?? { preimage: 'aa'.repeat(32) };
    const content = nip44.encrypt(JSON.stringify({ result_type: method, result }), key);
    const event = finalizeEvent({ kind: 23195, created_at: now(), tags: [['p', a.pubkey], ['e', a.id]], content }, wallet.sk);
    for (const sub of subs.get(a.id) ?? []) send('EVENT', sub, event);
  });
}
/** Two seconds of silence. */
function serveSong(req, res) {
  const size = 32_000;
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + size, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(8_000, 24); h.writeUInt32LE(16_000, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(size, 40);
  const wav = Buffer.concat([h, Buffer.alloc(size)]);
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const from = Number(range?.[1] ?? 0);
  const body = wav.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined);
  res.writeHead(range ? 206 : 200, {
    'Access-Control-Allow-Origin': '*', 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': body.length,
    ...(range && { 'Content-Range': `bytes ${from}-${from + body.length - 1}/${wav.length}` }),
  });
  res.end(body);
}

/** In front of the app: the network between, and a page may reach this machine only. */
function front(req, res) {
  const lane = net[/probe_lane=(\w+)/.exec(req.headers.cookie || '')?.[1]] ?? {};
  if (req.url === '/api/nostr/auth/logout') lane.signOuts = (lane.signOuts ?? 0) + 1;
  const at = req.url.split('?')[0];
  const api = at.startsWith('/api/');
  setTimeout(() => {
    if (api && lane.dead) return void req.socket.destroy();
    const [status, body] = at === '/api/nostr/auth/logout' && lane.refused ? [500, { error: 'no' }] : at === '/api/nostr/global-favorites' ? [200, COMMUNITY]
      : at === '/api/nostr/auth/nip05-login' && lane.nip05 ? [200, { success: true, user: lane.nip05 }] : [];
    if (status) { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); return; }
    const up = http.request(NEXT + req.url, { method: req.method, headers: req.headers }, (r) => {
      const headers = { ...r.headers };
      if (headers['content-security-policy']) headers['content-security-policy'] = headers['content-security-policy'].replace(/connect-src [^;]*/, `connect-src 'self' ${WALLETS} ${SIGNER}`);
      res.writeHead(r.statusCode, headers);
      r.pipe(res);
    });
    up.on('error', () => res.destroy());
    req.pipe(up);
  }, api ? NET_MS : 0);
}

/** Runs in the page: before each frame, who is signed in there and whose album stands on it. */
function watch() {
  window.__frames = [];
  let shown, since = 0;
  const look = () => {
    const menu = document.querySelector('button[title="User Menu"]');
    const who = menu ? menu.parentElement.querySelector('[title^="Person"]')?.title ?? 'nobody' : 'no menu';
    const text = document.querySelector('main')?.textContent ?? '';
    if (who !== shown) { shown = who; since = performance.now(); }
    window.__frames.push({ who, first: text.includes('Album of the first account'), age: Math.round(performance.now() - since) });
    requestAnimationFrame(look);
  };
  requestAnimationFrame(look);
}

/** A person with a signer: `window.nostr` signs in this script, with a key that was made for this run. */
async function openLane(browser, db, lane) {
  const out = [];
  const check = (cond, m, detail) => {
    if (!cond) failures++;
    out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 700)}`}`);
  };
  net[lane] = {};
  const session = `session-${lane}-${crypto.randomUUID()}`;
  const account = async (name, title, sk = generateSecretKey()) => {
    const id = getPublicKey(sk);
    const user = { id, nostrPubkey: id, nostrNpub: nip19.npubEncode(id), displayName: name, relays: [] };
    await db.user.create({ data: { ...user, updatedAt: new Date() } });
    // As if published already: nothing here is for a relay.
    await db.favoriteAlbum.create({ data: { userId: id, feedId: slug(title), nostrEventId: crypto.randomBytes(32).toString('hex'), nip51Format: true } });
    return { sk, user };
  };
  const one = await account('Person One', FIRST, ADMINS[lane]);
  const two = await account('Person Two', SECOND);
  await db.favoriteAlbum.create({ data: { sessionId: session, feedId: slug(OWN) } });

  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  await page.setCookie({ name: 'probe_lane', value: lane, url: APP });
  await page.setCookie({ name: SESSION_COOKIE_NAME, value: signSession(one.user.id, true, SESSION_SECRET, Date.now() - 1_000), url: APP, httpOnly: true });
  if (ADMINS[lane]) await page.setCookie({ name: ADMIN_COOKIE_NAME, value: await signAdminSession(one.user.id, ADMIN_SECRET, Date.now()), url: APP, httpOnly: true, secure: true, sameSite: 'Strict' });
  let signer = one;
  await page.exposeFunction('__sign', (event) => finalizeEvent({ kind: event.kind, tags: event.tags, content: event.content, created_at: event.created_at }, signer.sk));
  await page.exposeFunction('__key', () => signer.user.id);
  await page.evaluateOnNewDocument(() => { window.nostr = { getPublicKey: () => window.__key(), signEvent: (e) => window.__sign(e) }; });
  await page.evaluateOnNewDocument(watch);
  const warned = [];
  page.on('console', (m) => { if (['warn', 'error'].includes(m.type())) warned.push(m.text().slice(0, 160)); });
  await page.goto(`${APP}/about`, { waitUntil: 'load' });
  await page.evaluate((user, sessionId) => {
    localStorage.setItem('nostr_user', JSON.stringify(user));
    localStorage.setItem('nostr_login_type', 'extension');
    localStorage.setItem('favorites-session-id', sessionId);
  }, one.user, session);

  const text = () => page.evaluate(() => document.querySelector('main')?.textContent ?? '');
  const press = (sel, label) => page.evaluate((s, l) => { const b = [...document.querySelectorAll(s)].find((e) => e.title === l || e.textContent.includes(l)); b?.click(); return !!b; }, sel, label);
  const t = {
    check, page, session, one, two, text, press, warned,
    open: async (to) => { await page.goto(APP + to, { waitUntil: 'load' }); },
    shows: (title, ms = 15_000) => until(async () => (await text()).includes(title), ms),
    /** Opens the menu and presses a button in it. A menu that closed again before the press is opened again, as a person does. */
    menu: (label) => until(async () => {
      if (await press('#sk-user-menu button', label)) return true;
      await press('button[title="User Menu"][aria-expanded="false"]', 'User Menu');
      return false;
    }, 10_000, 50),
    signOut: async (when = 'the menu has the sign-out') => {
      await page.evaluate(() => { window.__frames.length = 0; });
      check(await t.menu('Logout'), when);
    },
    as: (person) => { signer = person; },
    /** For how long after a change of the person, in ms, an album stands there that is not that person's. 0: no frame. */
    mixed: () => page.evaluate(() => { const f = window.__frames.filter((f) => f.first && f.who !== 'Person One').map((f) => f.age); return f.length ? Math.max(...f, 1) : 0; }),
    hearts: () => page.evaluate(() => [...document.querySelectorAll('.favorite-button')].filter((b) => b.getBoundingClientRect().width).map((b) => b.getAttribute('aria-label'))),
    who: () => page.evaluate(() => window.__frames.at(-1)?.who).catch(() => null),
    // The menu can come later than the list, and a sign-out needs it.
    signedIn: async () => check((await t.shows(FIRST)) && (await until(async () => (await t.who()) === 'Person One', 15_000)), 'signed in: the page shows the favorites of the account', (await text()).slice(0, 300)),
    ownList: async (when) => {
      const own = await t.shows(OWN, 8_000);
      await sleep(1_000); // nothing may come after it
      const now = await text();
      const mixed = await t.mixed();
      check(own && now.includes(OWN) && !now.includes(FIRST) && mixed <= STEP_MS, `${when}: the page shows the favorites of this browser`, { mixed, now: now.slice(0, 300) });
    },
    close: () => context.close(),
    print: () => console.log(`\n${lane}\n${out.join('\n')}`),
  };
  return t;
}

/** What the server answers to this browser, as a request that names the person and as one to an admin route. */
const answers = async (t, person = t.one) => (await t.page.evaluate((id) => Promise.all([
  fetch('/api/nostr/auth/session', { headers: { 'x-nostr-user-id': id }, cache: 'no-store' }).then((r) => r.status),
  fetch('/api/admin/cdn-status', { cache: 'no-store' }).then((r) => r.status),
]), person.user.id)).join();
const cookies = async (t) => (await t.page.cookies(APP)).map((c) => c.name).filter((n) => n.startsWith('sk_')).sort().join();
const both = [ADMIN_COOKIE_NAME, SESSION_COOKIE_NAME].join();
/** On /favorites as an admin. */
async function asAdmin(t) {
  await t.open('/favorites');
  await t.signedIn();
  t.check((await answers(t)) === '200,200' && (await cookies(t)) === both, 'the session and the admin session are open', [await answers(t), await cookies(t)]);
}
async function secondSignsIn(t) {
  t.as(t.two);
  t.check(await t.menu('Sign in with Nostr'), 'the menu has the sign-in');
  await until(() => t.press('[role="dialog"] button', 'Browser Extension'), 10_000, 20);
  t.check(await until(async () => (await t.who()) === 'Person Two', 15_000), 'a second account signs in');
  t.check(await t.shows(SECOND), 'and the page shows its favorites', (await t.text()).slice(0, 300));
  await sleep(1_000);
  t.check((await answers(t, t.two)) === '200,401' && (await cookies(t)) === SESSION_COOKIE_NAME, 'its session holds, and no admin session is open', [await answers(t, t.two), await cookies(t)]);
}

const NAME = 'Name of the first person';
/** What the first person has: a connected wallet, a name for the boosts, and an auto boost of 100 sats at the end of a song. */
async function withWallet(t, wallet = makeWallet()) {
  await until(() => t.page.evaluate(() => localStorage.getItem('user_settings')), 10_000); // the page writes the defaults once, a moment after its load
  await t.page.evaluate((link, name) => {
    if (link) localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Alby Hub', connectorType: 'nwc.albyhub', nwcUrl: link }));
    localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: true, autoBoostAmount: 100, defaultBoostAmount: 77, defaultBoostName: name }));
    localStorage.setItem('boostSenderName', name);
  }, wallet.link, NAME);
  return wallet;
}
/** Plays the song to its end, and gives what the wallet was asked for by then. `rows`: how many payments to wait for. */
async function hear(t, wallet, rows, page = t.page) {
  const before = wallet.asked.length;
  await page.bringToFront();
  const play = () => page.evaluate(() => {
    const button = [...document.querySelectorAll('button')].find((b) => b.getClientRects().length && (b.getAttribute('aria-label') || b.title).endsWith('Play Song 1'));
    if (!button) return false;
    window.__ended = false;
    // The app goes back to the start of the song right after its end.
    for (const a of document.querySelectorAll('audio')) a.addEventListener('ended', () => { window.__ended = true; });
    button.click();
    return true;
  }).catch(() => false);
  await until(play, 10_000);
  if (!(await until(() => page.evaluate(() => window.__ended).catch(() => false), 10_000))) {
    t.check(false, 'the song plays to its end', await page.evaluate(() => [...document.querySelectorAll('audio')].map((a) => [a.src, a.currentTime, a.paused, a.error?.message]).concat([[...document.querySelectorAll('button')].map((b) => b.getAttribute('aria-label') || b.title || b.textContent)])));
  }
  if (!(await until(() => wallet.asked.length >= before + rows, 6_000))) t.check(false, `the wallet is asked for ${rows} payments`, { heard: wallet.heard, page: t.warned.slice(-8), holds: await holds(page) });
  await sleep(rows ? 300 : 3_000); // nothing may come after it
  return wallet.asked.slice(before);
}
/** What the browser holds, and what the menu says about a wallet. */
const holds = (page) => page.evaluate(async () => {
  // To open a database that is not there would make it, without the table of the app.
  const made = (await indexedDB.databases()).some((d) => d.name === 'stablekraft-secure');
  const records = !made ? [] : await new Promise((done) => {
    const open = indexedDB.open('stablekraft-secure');
    open.onsuccess = () => {
      const db = open.result;
      if (!db.objectStoreNames.contains('kv')) { db.close(); done([]); return; }
      const keys = db.transaction('kv').objectStore('kv').getAllKeys();
      keys.onsuccess = () => { db.close(); done(keys.result); };
    };
  });
  const s = JSON.parse(localStorage.getItem('user_settings') || '{}');
  return { wallet: records.includes('secret:wallet-config') || !!localStorage.getItem('sk_wallet_meta') || !!localStorage.getItem('bc:config'), auto: !!s.autoBoostEnabled, sats: s.defaultBoostAmount, name: `${s.defaultBoostName || ''}${localStorage.getItem('boostSenderName') || ''}` };
});
const all = (asked) => asked.map((a) => a.sats).sort().join() === '10,30,60' && asked.every((a) => a.name?.startsWith(NAME));
const kept = (h) => h.wallet && h.auto && h.sats === 77 && h.name === NAME + NAME;
const gone = (h) => !h.wallet && !h.auto && h.sats === 21 && h.name === '';
/** After a sign-out: no wallet, and the settings wait for the same person. */
const ended = (h) => !h.wallet && kept({ ...h, wallet: true });
/** The wallet connects a moment after the page. */
const connected = async (t, page = t.page) => { await until(async () => (await holds(page)).wallet, 10_000); await sleep(1_500); };
async function signsIn(t, person, name, how = 'Browser Extension', typed) {
  t.as(person);
  t.check(await t.menu('Sign in with Nostr'), 'the menu has the sign-in');
  await until(() => t.press('[role="dialog"] button', how), 10_000, 20);
  if (typed) {
    await (await t.page.waitForSelector('[role="dialog"] input[type="text"]')).type(typed);
    await t.press('[role="dialog"] button', 'Connect');
  }
  t.check(await until(async () => (await t.who()) === name, 15_000), `${name} signs in`, await t.who());
}

/** The sign-in ends with no press on the sign-out: its session is over, and the next page load finds that out. */
async function sessionEnds(t) {
  await t.page.deleteCookie({ name: SESSION_COOKIE_NAME, url: APP });
  await t.page.reload({ waitUntil: 'load' });
  t.check(await until(async () => (await t.who()) === 'nobody' && !(await t.page.evaluate(() => localStorage.getItem('nostr_user'))), 15_000), 'the session of the first person is over: nobody is signed in', await t.who());
}
const offersWallet = async (t) => {
  await t.press('button[title="User Menu"][aria-expanded="false"]', 'User Menu');
  t.check(await until(() => t.page.evaluate(() => /Connect Lightning Wallet/.test(document.querySelector('#sk-user-menu')?.textContent ?? '')), 3_000), 'the menu offers to connect a wallet');
};
/** Right after a sign-out, in the tab that did it. */
async function noWallet(t, wallet) {
  t.check(await until(async () => ended(await holds(t.page)), 3_000), 'after the sign-out: no wallet, and the settings stay', await holds(t.page));
  const asked = await hear(t, wallet, 0);
  t.check(!asked.length, 'the end of a song asks the wallet for nothing', asked);
  await offersWallet(t);
}

async function otherWay(t, how, typed) {
  const wallet = await withWallet(t);
  await t.open(`/album/${slug(PAYS)}`);
  await connected(t);
  t.check(kept(await holds(t.page)), 'the first person has a wallet and settings', await holds(t.page));
  await sessionEnds(t);
  await signsIn(t, t.two, 'Person Two', how, typed);
  t.check(await until(async () => gone(await holds(t.page)), 3_000), 'another person: no wallet, and the settings are the defaults', await holds(t.page));
  const asked = await hear(t, wallet, 0);
  t.check(!asked.length, 'the end of a song asks the wallet for nothing', asked);
}

/** `out`: a sign-out alone. Else the session ends by itself, and another person signs in. */
async function secondTab(t, { deaf = false, out = false } = {}) {
  const wallet = await withWallet(t);
  await t.open(`/album/${slug(PAYS)}`);
  const other = await t.page.browserContext().newPage();
  // As a tab that the browser froze: the news of another tab does not reach it.
  if (deaf) await other.evaluateOnNewDocument(() => { const add = window.addEventListener; window.addEventListener = function (type, ...more) { if (type !== 'storage') add.call(this, type, ...more); }; });
  await other.goto(`${APP}/album/${slug(PAYS)}`, { waitUntil: 'load' });
  await connected(t, other);
  let release;
  wallet.hold = new Promise((go) => { release = go; });
  const first = await hear(t, wallet, 1, other);
  t.check(first.length >= 1 && first.length < 3, `a boost runs in the second tab: the wallet has ${first.length} of its 3 payments`, first);
  const shows = () => other.evaluate(() => document.querySelector('[title^="Person"]')?.title ?? (document.querySelector('button[title="User Menu"]') ? 'nobody' : 'no menu')).catch(() => null);
  const [next, left] = out ? ['nobody', ended] : ['Person Two', gone];
  await t.page.bringToFront();
  if (out) await t.signOut();
  else {
    await sessionEnds(t);
    await signsIn(t, t.two, 'Person Two');
  }
  if (!deaf) t.check(await until(async () => (await shows()) === next, 10_000), `the second tab loads again: it shows ${next}`, await shows());
  release();
  await sleep(3_000);
  t.check(wallet.asked.length === first.length, 'the wallet is asked for nothing more', wallet.asked);
  if (deaf) {
    t.check((await shows()) === 'Person One', 'and that tab did not load again', await shows());
    await other.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    t.check(await until(async () => (await shows()) === next, 10_000), `somebody comes back to that tab: it shows ${next}`, await shows());
  }
  t.check(left(await holds(other)), `no wallet is left, and the settings are ${out ? 'as they were' : 'the defaults'}`, await holds(other));
  const asked = await hear(t, wallet, 0, other);
  t.check(!asked.length, 'the end of a song in the second tab asks it for nothing', asked);
}

const LANES = {
  wallet: async (t) => {
    const wallet = await withWallet(t);
    await t.open(`/album/${slug(PAYS)}`);
    await connected(t);
    let asked = await hear(t, wallet, 3);
    t.check(all(asked), 'the end of a song pays 100 sats from the wallet of the first person', asked);
    await t.signOut();
    await noWallet(t, wallet);
    await t.open(`/album/${slug(PAYS)}`);
    await sleep(1_500);
    t.check(ended(await holds(t.page)), 'and after a reload it is the same', await holds(t.page));
    await signsIn(t, t.one, 'Person One');
    await sleep(1_500);
    t.check(ended(await holds(t.page)), 'the same person again: the settings are there, and no wallet', await holds(t.page));
    await withWallet(t, wallet);
    await t.open(`/album/${slug(PAYS)}`);
    await connected(t);
    asked = await hear(t, wallet, 3);
    t.check(all(asked), 'the person connects it again: the end of a song pays', asked);
    await sessionEnds(t);
    await connected(t);
    t.check(kept(await holds(t.page)), 'and with no sign-out the wallet and the settings stay', await holds(t.page));
    asked = await hear(t, wallet, 3);
    t.check(all(asked), 'and the end of a song pays as before', asked);
    await signsIn(t, t.two, 'Person Two');
    t.check(await until(async () => gone(await holds(t.page)), 3_000), 'another person: no wallet, and the settings are the defaults', await holds(t.page));
    asked = await hear(t, wallet, 0);
    t.check(!asked.length, 'the end of a song asks the wallet for nothing', asked);
    await offersWallet(t);
    await t.open('/about');
    await sleep(1_500);
    t.check(gone(await holds(t.page)), 'and after a reload it is the same', await holds(t.page));
  },
  webln: async (t) => {
    const wallet = { heard: [], asked: [] };
    await t.page.exposeFunction('__keysend', (p) => { wallet.asked.push({ sats: Number(p.amount), name: JSON.parse(p.customRecords['7629169']).sender_name }); return { preimage: 'aa'.repeat(32) }; });
    await t.page.evaluateOnNewDocument(() => {
      window.webln = { enable: async () => {}, getInfo: async () => ({ node: { alias: 'probe' }, methods: ['keysend', 'sendPayment'] }), keysend: (p) => window.__keysend(p), sendPayment: () => Promise.reject(new Error('no')) };
    });
    await withWallet(t, wallet);
    await t.open(`/album/${slug(PAYS)}`);
    await until(async () => (await t.who()) === 'Person One', 15_000);
    await sleep(1_500);
    let asked = await hear(t, wallet, 3);
    t.check(all(asked), 'the end of a song pays 100 sats from the wallet of the extension', asked);
    await t.signOut();
    await noWallet(t, wallet);
    await signsIn(t, t.one, 'Person One');
    await sleep(1_500);
    asked = await hear(t, wallet, 3);
    t.check(all(asked), 'the same person again: the extension is connected, as at every sign-in', asked);
  },
  running: async (t) => {
    const wallet = await withWallet(t);
    await t.open(`/album/${slug(PAYS)}`);
    await connected(t);
    let release;
    wallet.hold = new Promise((go) => { release = go; });
    const first = await hear(t, wallet, 1);
    t.check(first.length >= 1 && first.length < 3, `a boost runs: the wallet has ${first.length} of its 3 payments`, first);
    await t.signOut();
    await until(async () => ended(await holds(t.page)), 3_000);
    release();
    await until(() => wallet.asked.length >= 3, 6_000);
    t.check(all(wallet.asked), 'it ends with all three, each one once', wallet.asked);
    await noWallet(t, wallet);
    await signsIn(t, t.two, 'Person Two');
    t.check(await until(async () => gone(await holds(t.page)), 3_000), 'another person after the sign-out: no wallet, and the settings are the defaults', await holds(t.page));
  },
  early: async (t) => {
    const wallet = await withWallet(t);
    let release;
    wallet.slow = new Promise((go) => { release = go; });
    await t.open(`/album/${slug(PAYS)}`);
    t.check(await until(() => wallet.heard.includes('get_info'), 10_000) && (await holds(t.page)).wallet, 'the saved wallet is connecting', wallet.heard);
    await t.signOut();
    await sleep(500);
    release();
    await sleep(1_500);
    await noWallet(t, wallet);
  },
  out: (t) => secondTab(t, { out: true }),
  deaf: (t) => secondTab(t, { out: true, deaf: true }),
  tabs: (t) => secondTab(t),
  frozen: (t) => secondTab(t, { deaf: true }),
  first: async (t) => {
    await t.page.evaluate(() => { for (const key of ['nostr_user', 'nostr_login_type', 'sk_last_account']) localStorage.removeItem(key); });
    await t.open('/about');
    const other = await t.page.browserContext().newPage();
    await other.goto(`${APP}/about`, { waitUntil: 'load' });
    await other.evaluate(() => { window.__stays = true; });
    await t.page.bringToFront();
    await signsIn(t, t.one, 'Person One');
    await sleep(1_500);
    t.check(await other.evaluate(() => window.__stays === true).catch(() => false), 'the first sign-in of the browser: the second tab stays as it is');
    await other.bringToFront();
    await sleep(1_500);
    t.check(await other.evaluate(() => window.__stays === true).catch(() => false), 'also when somebody comes back to it');
  },
  older: async (t) => {
    const wallet = await withWallet(t);
    await t.page.evaluate((id) => {
      localStorage.removeItem('nostr_user');
      localStorage.removeItem('nostr_login_type');
      localStorage.removeItem('sk_last_account');
      localStorage.setItem('nostr_preferred_signer', JSON.stringify({ [`${id}-device-x`]: { userPubkey: id, deviceId: 'device-x', signerType: 'extension', lastUsed: 1_700_000_000_000 } }));
    }, t.one.user.id);
    await t.open(`/album/${slug(PAYS)}`);
    await connected(t);
    t.check(kept(await holds(t.page)), 'nobody is signed in: the wallet and the settings are there', await holds(t.page));
    await signsIn(t, t.two, 'Person Two');
    t.check(await until(async () => gone(await holds(t.page)), 3_000), 'another person than the last one: no wallet, and the defaults', await holds(t.page));
    const asked = await hear(t, wallet, 0);
    t.check(!asked.length, 'the end of a song asks the wallet for nothing', asked);
  },
  remote: (t) => otherWay(t, 'Bunker URI', makeSigner(t.two.sk).link),
  note: async (t) => {
    const PAID = 'Your boost is paid. Do not send it again. Problem with the Nostr note:';
    const signer = makeSigner(t.two.sk);
    await t.open('/about');
    await t.signOut();
    await signsIn(t, t.two, 'Person Two', 'Bunker URI', signer.link);
    const wallet = await withWallet(t);
    const SHEET = '[role="dialog"][aria-labelledby="sk-boost-title"]';
    const said = (sel = 'body') => t.page.evaluate((s) => (document.querySelector(s)?.innerText ?? '').replace(/\s+/g, ' '), sel);
    const hears = (text, sel, ms = 30_000) => until(async () => (await said(sel)).includes(text), ms);
    const picture = async (name) => { if (process.env.E2E_SCREENS) await t.page.screenshot({ path: path.join(process.env.E2E_SCREENS, `${name}.png`) }); };
    /** 77 sats by hand: 3 payments. */
    const boost = async (mood) => {
      const before = wallet.asked.length;
      signer.mood = mood;
      await until(() => t.page.evaluate(() => { const b = [...document.querySelectorAll('button[title="Send a boost"]')].find((e) => e.getClientRects().length); b?.click(); return !!b; }), 10_000);
      await until(async () => (await said(SHEET)).includes('Send 77 sats'), 10_000);
      await t.press(`${SHEET} button`, 'Send 77 sats');
      t.check((await hears('Boost sent.', SHEET)) && wallet.asked.length === before + 3, 'the boost is paid: 3 payments', [wallet.asked.length - before, (await said(SHEET)).slice(-400)]);
    };
    const done = async () => { await t.press(`${SHEET} button`, 'Done'); await until(async () => !(await t.page.$(SHEET)), 5_000); };
    const quiet = async (what, sel) => { const now = await said(sel); t.check(!/try (the boost |it |that )?again/i.test(now), `${what}: nothing asks for a retry`, now.slice(-500)); };
    const REFUSED = `${PAID} Signing failed: NIP-46 error: unsupported: sign_event (code: unknown).`;
    const TIP = 'Tip: "Reconnect signer" in the settings can restore the connection.';
    await t.open(`/album/${slug(PAYS)}`);
    await connected(t);

    await boost('refuses');
    t.check(await hears(`${REFUSED} ${TIP}`, SHEET), 'the signer refuses: the sheet says that the boost is paid, why there is no note, and what helps', (await said(SHEET)).slice(-500));
    await quiet('the sheet', SHEET);
    await picture('note-refused');
    t.check(await until(() => t.press('button', 'Reconnect'), 5_000), 'a message offers "Reconnect"');
    t.check(await hears('Signer reconnected for your next boost. This one is already paid.'), 'after a press on it, it speaks of the next boost', (await said()).slice(0, 500));
    await done();

    // The app asks for a sign of life first and gives up after 5 s. After a page load it takes its whole limit of 45 s.
    await boost('sleeps');
    const region = await t.page.evaluateHandle((s) => [...document.querySelectorAll(`${s} [role="status"]`)].at(-1), SHEET);
    t.check((await region.evaluate((e) => e?.textContent ?? '')).startsWith('Posting to Nostr'), 'the sheet says that it posts the note');
    t.check(await hears(`${PAID} Signer not responding. Open your signer app (Primal/Amber) to wake it up. ${TIP}`, SHEET), 'the signer app fell asleep: the sheet says so', (await said(SHEET)).slice(-500));
    t.check(await region.evaluate((e) => e.isConnected && e.textContent.includes('Your boost is paid')), 'in the same live region, so a screen reader reads it');
    await quiet('the sheet', SHEET);
    await picture('note-sleeps');
    await done();

    let answer;
    signer.hold = new Promise((go) => { answer = go; });
    signer.heard.length = 0;
    await boost('refuses');
    await until(() => signer.heard.includes('sign_event'), 15_000);
    await done();
    answer();
    t.check(await hears(REFUSED), 'the sheet is closed before the note fails: a message says the same', (await said()).slice(0, 500));
    await quiet('the message');
    await sleep(400);
    await picture('note-closed-sheet');
    await sleep(12_000);
    t.check((await said()).includes(PAID), 'and it stays long enough to read it');
    t.check(wallet.asked.length === 9, 'three boosts: 9 payments, and none after them', wallet.asked.length);
  },
  nip05: (t) => { net.nip05.nip05 = t.two.user; return otherWay(t, 'NIP-05 Address', 'two@example.com'); },
  list: async (t) => {
    await t.open('/favorites');
    await t.signedIn();
    await t.signOut();
    await t.ownList('after the sign-out');
    await t.open('/favorites');
    await t.ownList('after a reload');
  },
  hearts: async (t) => {
    await t.open(`/album/${slug(FIRST)}`);
    const filled = async () => (await t.hearts()).filter((h) => h.startsWith('Remove')).length;
    t.check(await until(async () => (await filled()) === 1, 15_000), 'signed in: the album has a filled heart', await t.hearts());
    await t.signOut();
    t.check(await until(async () => (await t.hearts()).length > 0 && (await filled()) === 0, 5_000), 'after the sign-out its heart is empty', await t.hearts());
    await sleep(1_000);
    t.check((await filled()) === 0, '...and stays empty', await t.hearts());
  },
  refused: async (t, db) => {
    await t.open('/favorites');
    await t.signedIn();
    net.refused.refused = true;
    await t.signOut();
    await t.ownList('the sign-out request fails');
    await t.open('/favorites');
    await t.ownList('and after a reload');
    await t.open(`/album/${slug(FIRST)}`);
    await until(async () => (await t.hearts()).length > 0, 15_000);
    await sleep(500);
    t.check((await t.hearts()).every((h) => h.startsWith('Add')), 'the hearts of an album are those of this browser', await t.hearts());
    await t.page.evaluate(() => [...document.querySelectorAll('.favorite-button')].find((b) => b.getBoundingClientRect().width).click());
    const rows = () => db.favoriteAlbum.findMany({ where: { OR: [{ sessionId: t.session }, { userId: t.one.user.id }] }, select: { userId: true, sessionId: true, feedId: true } });
    const mine = (r) => r.filter((x) => x.sessionId === t.session && !x.userId).length;
    await until(async () => mine(await rows()) === 2, 5_000);
    const now = await rows();
    t.check(mine(now) === 2 && now.filter((r) => r.userId).length === 1, 'a heart tap saves for this browser, and the account keeps its row', now);
  },
  dead: async (t) => {
    await t.open('/favorites');
    await t.signedIn();
    net.dead.dead = true;
    await t.signOut();
    t.check(await t.shows('Failed to', 10_000), 'no request is answered: the page says that it could not load', (await t.text()).slice(0, 300));
    await sleep(500);
    t.check((await t.mixed()) <= STEP_MS && !(await t.text()).includes(FIRST), '...and its lists are empty', { mixed: await t.mixed(), now: (await t.text()).slice(0, 300) });
  },
  timer: async (t) => {
    await t.open('/favorites');
    await t.signedIn();
    await t.press('[role="tab"]', 'Community');
    t.check(await until(async () => (await t.hearts()).length === 1, 10_000), 'the community tab has an album with a heart', await t.hearts());
    await t.page.evaluate(() => document.querySelector('.favorite-button').click());
    await t.signOut('a heart tap, and the sign-out right after it');
    await sleep(1_500); // the page loads again half a second after the tap
    await t.press('[role="tab"]', 'Albums');
    await t.ownList('after that');
  },
  next: async (t) => {
    await t.open('/favorites');
    await t.signedIn();
    await t.signOut();
    t.as(t.two);
    t.check(await t.menu('Sign in with Nostr'), 'the menu has the sign-in');
    t.check(await until(() => t.press('[role="dialog"] button', 'Browser Extension'), 10_000, 20), 'the second account signs in with its signer');
    t.check(await until(async () => (await t.who()) === 'Person Two', 15_000), 'the page shows the second account', await t.who());
    t.check(await t.shows(SECOND), 'and its favorites', (await t.text()).slice(0, 300));
    await sleep(1_500);
    const now = await t.text();
    t.check(now.includes(SECOND) && !now.includes(FIRST) && (await t.mixed()) <= STEP_MS, 'and nothing else', { mixed: await t.mixed(), now: now.slice(0, 300) });
    const session = await t.page.evaluate(() => fetch('/api/nostr/auth/me').then((r) => r.json()).then((r) => r.user?.id));
    t.check(session === t.two.user.id, 'the session is that of the second account');
  },
  session: async (t) => {
    const lane = net.session;
    await asAdmin(t);
    lane.refused = true;
    await t.signOut();
    t.check(await until(() => lane.signOuts === 1, 5_000) && (await cookies(t)).startsWith(both), 'the sign-out request fails, and the cookies are still there', [lane.signOuts, await cookies(t)]);
    t.check((await answers(t)) === '401,401', 'the server takes neither session any more', await answers(t));
    await t.open('/favorites');
    await sleep(3_000);
    t.check(lane.signOuts === 2, 'the next page load asks once more, and once only', lane.signOuts);
    t.check((await answers(t)) === '401,401', '...which fails too, and still neither is taken', await answers(t));
    lane.refused = false;
    await t.open('/about');
    t.check(await until(async () => (await cookies(t)) === '', 5_000), 'a page load whose request arrives: the cookies are gone', await cookies(t));
    await t.open('/favorites');
    await sleep(1_500);
    t.check(lane.signOuts === 3 && (await cookies(t)) === '', 'and no page asks again', [lane.signOuts, await cookies(t)]);
  },
  admin: async (t) => {
    await asAdmin(t);
    await t.signOut();
    t.check(await until(async () => (await cookies(t)) === '', 5_000), 'after the sign-out neither cookie is there', await cookies(t));
    t.check((await answers(t)) === '401,401', 'and the server takes neither session', await answers(t));
    await secondSignsIn(t);
  },
  again: async (t) => {
    await asAdmin(t);
    net.again.refused = true;
    await t.signOut();
    await until(() => net.again.signOuts === 1, 5_000);
    await secondSignsIn(t);
  },
  site: async (t) => {
    await asAdmin(t);
    /** A form on a page of no site of ours. Its body reads as JSON. */
    const send = async (to) => {
      await t.page.goto(`data:text/html,${encodeURIComponent(`<form method="post" enctype="text/plain" action="${APP}${to}"><input name='{"a":"' value='"}'></form>`)}`);
      const [res] = await Promise.all([t.page.waitForNavigation(), t.page.evaluate(() => document.forms[0].submit())]);
      return res.status();
    };
    const [out, into] = [await send('/api/nostr/auth/logout'), await send('/api/nostr/auth/login')];
    t.check(out === 403 && into === 403, 'the server refuses both', [out, into]);
    await t.open('/favorites');
    await t.signedIn();
    t.check((await answers(t)) === '200,200', 'and both sessions are still open', await answers(t));
  },
};

async function main() {
  const lanes = (process.env.E2E_LANES || Object.keys(LANES).join()).split(',');
  for (const lane of lanes) if (!LANES[lane]) throw new Error(`no lane "${lane}": ${Object.keys(LANES).join(', ')}`);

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
  cleanups.push(['leave the database', () => db.$disconnect()]);
  for (const title of [FIRST, SECOND, OWN, NEW]) {
    const id = slug(title);
    await db.feed.create({ data: { id, title, artist: 'Probe Band', type: 'album', medium: 'music', guid: crypto.randomUUID(), originalUrl: `https://feeds.example.com/${id}.xml`, status: 'active', lastFetched: new Date(), updatedAt: new Date() } });
    for (const n of [1, 2]) await db.track.create({ data: { id: `${id}-${n}`, guid: `${id}-${n}`, title: `Song ${n}`, artist: 'Probe Band', album: title, feedId: id, audioUrl: `https://feeds.example.com/${id}-${n}.mp3`, duration: 180, trackOrder: n, updatedAt: new Date() } });
  }

  await db.feed.create({ data: { id: slug(PAYS), title: PAYS, artist: 'Probe Band', type: 'album', medium: 'music', guid: crypto.randomUUID(), originalUrl: 'https://feeds.example.com/pays.xml', status: 'active', v4vValue: { type: 'lightning', method: 'keysend', recipients: PAYEES }, updatedAt: new Date() } });
  await db.track.create({ data: { id: 'pays-1', guid: 'pays-1', title: 'Song 1', artist: 'Probe Band', album: PAYS, feedId: slug(PAYS), audioUrl: `${WALLETS.replace('wss', 'https')}/song.wav`, duration: 2, trackOrder: 1, v4vValue: { type: 'lightning', method: 'keysend', recipients: PAYEES }, updatedAt: new Date() } });

  for (const port of [PORT, PORT + 1, PORT + 2]) if (await fetch(`http://127.0.0.1:${port}`).then(() => true, () => false)) throw new Error(`port ${port} is in use`);
  const srv = http.createServer(front);
  await new Promise((r, no) => srv.once('error', no).listen(PORT + 1, '127.0.0.1', r));
  cleanups.push(['stop the front', () => { srv.close(); srv.closeAllConnections(); }]);
  const [key, cert] = ['key.pem', 'cert.pem'].map((f) => path.join(SCRATCH, f));
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const side = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveSong);
  new WebSocketServer({ server: side }).on('connection', serveRelay);
  await new Promise((r, no) => side.once('error', no).listen(PORT + 2, '127.0.0.1', r));
  cleanups.push(['stop the wallets', () => { side.close(); side.closeAllConnections(); }]);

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
      ADMIN_SECRET, ADMIN_NPUBS: Object.values(ADMINS).map((sk) => getPublicKey(sk)).join(), SESSION_SECRET,
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => server.kill('SIGTERM')]);
  if (!(await until(() => fetch(`${NEXT}/api/version`).then((r) => r.ok, () => false), 60_000, 300))) throw new Error(`the server did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1000)}`);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  const browser = await puppeteer.launch({
    executablePath: process.env.CHROME_PATH || findChrome(),
    headless: 'new',
    args: [
      '--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required',
      '--host-resolver-rules=MAP signer.test 127.0.0.1 , MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // this machine and nothing else
      '--ignore-certificate-errors', // the certificate of the wallets' relay is self-signed; this browser is the test's own
      `--user-data-dir=${path.join(SCRATCH, 'chrome')}`, '--no-first-run',
    ],
  });
  cleanups.push(['close Chrome', async () => { await browser.close(); await sleep(500); }]);

  await Promise.all(lanes.map(async (lane) => {
    const t = await openLane(browser, db, lane);
    try {
      await LANES[lane](t, db);
    } catch (err) {
      t.check(false, `the case ended early: ${err?.message || err}`);
    }
    t.print();
    await t.close();
  }));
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
