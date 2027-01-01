/**
 * npm run e2e:library-boost
 *
 * Who gets the sats for a song that starts from /library, and how many. The rule: the same as for
 * the same song from its album page. Each lane starts one song from both places, and compares what
 * the wallet is asked for: the payee, the amount, the routing record, and what the boost says.
 *
 *   own      a song with a split of its own: by hand from Now Playing, then the auto boost at its end
 *   album    a song without one: the split of its album, never that of the first song
 *   none     nobody to pay: no Send button, and no auto boost
 *   show     an episode with time splits: each part pays its own song, the talk pays the show
 *   hand     a boost by hand inside such a part: the song and the share of the show
 *   two      from one episode to another in /library, then a jump over the end of a part: neither pays
 *   next     Next in a late part of an episode, also with "repeat one": the part that is left is not paid
 *   chapters the same from chapter to chapter, and for an episode with an intro
 *   end      a real end of an episode still pays its last part, once, also with "repeat one"
 *   again    Play on the same episode, after a visit to another page: the same
 *   lock     a jump and a Next on the lock screen: the same
 *   back     a jump back out of a part into talk: the talk pays the show, not the part that was left
 *   hidden   a jump on the lock screen of a phone that draws the page again only on the return: the
 *            parts that it went over are not paid, and those that were heard before or after it are
 *   saved    Next when the episode was saved for offline while it played: the same
 *   part     a song that is a part of a longer file: one auto boost at the end of the part
 *   off      auto boost is not turned on: the end of a song pays nobody
 *   skip     a song that is left before its end pays nobody
 *   nwc      a wallet over Nostr Wallet Connect that offers keysend, pasted as a plain link: it is asked for
 *            the same as an Alby Hub, by hand and at the end
 *   address  a payee with a Lightning Address that also publishes a node: a plain link pays its invoice, an
 *            Alby Hub tries the node first in a boost by hand, and an auto boost pays the invoice
 *   refused  a wallet over Nostr Wallet Connect that offers no keysend (Primal), or only multi_pay_keysend:
 *            the sheet says so, and the wallet is asked for nothing
 *   segments /music-tracks hands over names only: no Send button, and no auto boost
 *   nostr    the payment record says what the box "Post this boost to Nostr" showed at the press, and an
 *            empty box sends nothing to Nostr: no signature, no request, no event. An auto boost says nothing
 *
 * The wallet is a stub that writes down what it is asked for, and pays nothing. Everything is on
 * loopback: a throwaway database, the standalone server of a PRODUCTION build, the songs over TLS, and
 * the relay of the Nostr Wallet Connect wallets (e2e-standin-wallet.mjs):
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * About 110 s. E2E_LANES=own,show runs only those. E2E_SHOTS=<folder> saves each Boost sheet.
 *
 * Needs: a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none
 * answers), Chrome (CHROME_PATH), openssl, and the ports E2E_PORT (4060) to E2E_PORT + 2.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';
import { SESSION_COOKIE_NAME, signSession } from '../lib/auth/session.ts';
import { walletRelay } from './e2e-standin-wallet.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-library-boost-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');
const { bech32 } = require('bech32');

const PORT = Number(process.env.E2E_PORT || 4060);
const DB = `sk_library_boost_e2e_${PORT}`;
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname)) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const CHROME = process.env.CHROME_PATH || findChrome();
const MEDIA_PORT = PORT + 1;
const APP = `http://127.0.0.1:${PORT}`;
const SESSION_SECRET = crypto.randomBytes(48).toString('base64');
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-library-boost-${PORT}`);
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

const cleanups = [];
let failures = 0;
let wallets; // the relay of the wallets over Nostr Wallet Connect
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

// --- songs: silence, 8 kHz mono. `/<name>-<seconds>.wav` -----------------------------------------
const RATE = 16000;
function serveSong(req, res) {
  const size = RATE * Number(req.url.match(/-(\d+)\.wav/)?.[1] || 1);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + size, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(RATE, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(size, 40);
  const wav = Buffer.concat([h, Buffer.alloc(size)]);
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const from = range ? Number(range[1]) : 0;
  const body = wav.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined);
  res.writeHead(range ? 206 : 200, {
    'Access-Control-Allow-Origin': '*', 'Content-Type': 'audio/wav', 'Accept-Ranges': 'bytes', 'Content-Length': body.length,
    ...(range && { 'Content-Range': `bytes ${from}-${from + body.length - 1}/${wav.length}` }),
  });
  res.end(body);
}

// --- the catalog -----------------------------------------------------------------------------------
/** Each payee is a node of its own, so that no two can be mixed up. */
const node = (name) => `02${crypto.createHash('sha256').update(name).digest('hex')}`;
const NAMES = Object.fromEntries(['band', 'guest', 'own label', 'album band', 'album label', 'first song', 'host', 'part', 'artist'].map((n) => [node(n), n]));
const pays = (...rows) => ({ type: 'lightning', method: 'keysend', recipients: rows.map(([name, split, account]) => ({ name, type: 'node', address: node(name), split, ...(account && { customKey: '696969', customValue: account }) })) });
const part = (startTime, duration, remotePercentage, feed, song) => ({ startTime, duration, remotePercentage, remoteItem: { feedGuid: `guid-${feed}`, itemGuid: `item-${song}` } });
const CHAPTERS = (...at) => ['Own Song by Own Band', 'Album Song by Album Band', 'Talk'].map((title, i) => ({ title, startTime: at[i], ...(i < 2 && { endTime: at[i + 1] }) }));
/** feed → its split and its songs: [title, seconds, its own split, more]. The song under test is never the first one. */
const FEEDS = {
  own: ['Own Album', 'Own Band', pays(['band', 100]), [
    ['Own First', 30, pays(['first song', 100])],
    ['Own Song', 14, pays(['guest', 60, 'acct-guest'], ['own label', 40])],
  ]],
  album: ['Album Album', 'Album Band', pays(['album band', 90, 'acct-band'], ['album label', 10]), [
    ['Album First', 30, pays(['first song', 100])],
    ['Album Song', 14],
  ]],
  none: ['None Album', 'None Band', undefined, [['None First', 30], ['None Song', 9]]],
  show: ['Probe Show', 'Probe Host', pays(['host', 100]), [
    ['Show One', 14, undefined, { valueTimeSplits: [part(0, 5, 90, 'own', 'Own Song'), part(5, 5, 100, 'album', 'Album Song')], chapters: CHAPTERS(0, 5, 10) }],
    ['Show Two', 60, undefined, { valueTimeSplits: [part(0, 40, 90, 'own', 'Own Song'), part(40, 10, 100, 'album', 'Album Song')], chapters: CHAPTERS(0, 40, 50) }],
    // No chapters, so Next leaves the episode at any place.
    ['Show Three', 60, undefined, { valueTimeSplits: [part(0, 4, 90, 'own', 'Own Song'), part(4, 50, 100, 'album', 'Album Song')] }],
    ['Show Four', 60, undefined, { valueTimeSplits: [part(2, 2, 90, 'own', 'Own Song'), part(4, 50, 100, 'album', 'Album Song')] }],
    ['Show Five', 8, undefined, { valueTimeSplits: [part(0, 4, 90, 'own', 'Own Song'), part(4, 4, 100, 'album', 'Album Song')] }],
    // Talk up to 3 s, from 11 s to 14 s, and from 50 s.
    ['Show Six', 60, undefined, { valueTimeSplits: [part(3, 8, 90, 'own', 'Own Song'), part(14, 26, 100, 'album', 'Album Song'), part(40, 10, 100, 'part', 'Part Song')] }],
  ]],
  choice: ['Choice Album', 'Choice Band', pays(['band', 60], ['guest', 40, 'acct-guest']), [['Choice Song', 90]]],
  address: ['Address Album', 'Address Band', { ...pays(['band', 60]), recipients: [...pays(['band', 60]).recipients, { name: 'artist', type: 'lnaddress', address: 'artist@pay.example.com', split: 40 }] }, [['Address Song', 14]]],
  part: ['Part Album', 'Part Band', pays(['part', 100]), [['Part First', 30], ['Part Song', 24, undefined, { startTime: 3, endTime: 9 }]]],
};

// Runs in the page before its own scripts: a wallet that writes down each call.
function seed({ auto }) {
  // `probe_signer`: signed in with an extension, whose signatures are not real. Everything that could
  // take an event off the page is written down in `__nostr`, and no socket is a real one.
  window.__nostr = [];
  if (localStorage.getItem('probe_signer')) {
    auto = false;
    const pubkey = 'ab'.repeat(32);
    localStorage.setItem('nostr_login_type', 'extension');
    localStorage.setItem('nostr_user', JSON.stringify({ id: 'probe-user', nostrPubkey: pubkey, nostrNpub: 'npub1probe', displayName: 'Probe', loginType: 'extension', relays: [] }));
    window.nostr = {
      getPublicKey: async () => pubkey,
      signEvent: async (event) => { window.__nostr.push(`signature of kind ${event.kind}`); return { ...event, pubkey, id: 'cd'.repeat(32), sig: 'ef'.repeat(64) }; },
    };
  }
  window.__Socket = window.WebSocket;
  window.WebSocket = class extends EventTarget {
    constructor(url) { super(); this.url = url; this.readyState = 0; setTimeout(() => { this.readyState = 1; this.tell('open', {}); }, 5); }
    tell(type, more) { const e = Object.assign(new Event(type), more); this[`on${type}`]?.(e); this.dispatchEvent(e); }
    send(text) {
      const [verb, body] = JSON.parse(text);
      if (verb === 'EVENT') window.__nostr.push(`event of kind ${body.kind} to a relay`);
      const answer = verb === 'EVENT' ? ['OK', body.id, true, ''] : verb === 'REQ' ? ['EOSE', body] : null;
      if (answer) setTimeout(() => this.tell('message', { data: JSON.stringify(answer) }), 5);
    }
    close() { this.readyState = 3; this.tell('close', {}); }
  };
  Object.assign(window.WebSocket, { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 });
  localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: auto, autoBoostAmount: 1000 }));
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__asked = [];
  // What the lock screen and a headset would call.
  window.__media = {};
  const set = MediaSession.prototype.setActionHandler;
  MediaSession.prototype.setActionHandler = function (action, handler) { window.__media[action] = handler; return set.call(this, action, handler); };
  // `__late`: React asks for each draw of the page through a MessagePort, and `__draw` lets it go on.
  const [post, waiting] = [MessagePort.prototype.postMessage, []];
  MessagePort.prototype.postMessage = function (...args) { if (window.__late) waiting.push(() => post.apply(this, args)); else post.apply(this, args); };
  // `__inDraw`: runs once in the middle of a draw, after the page has the new clock and before React's effects of it.
  const write = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    write.call(this, name, value);
    const go = name === 'aria-valuetext' && window.__inDraw;
    if (go) { window.__inDraw = null; go(); }
  };
  window.__draw = () => { window.__late = false; for (const go of waiting.splice(0)) go(); };
  const pay = async (call) => {
    const records = { ...call?.customRecords };
    const says = JSON.parse(records['7629169'] || '{}');
    delete records['7629169'];
    window.__asked.push({ to: call?.destination ?? 'an invoice', sats: Number(call?.amount), records, says });
    if (window.__refuse) throw new Error('FAILURE_REASON_NO_ROUTE');
    return { preimage: 'aa'.repeat(32) };
  };
  window.webln = {
    enabled: true, enable: async () => {}, isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }), keysend: pay, sendPayment: pay,
  };
}

const sum = (rows) => rows.map((r) => `${r.name} ${r.sats}`).sort().join(', ');
/** What a boost says about the song. `feedId` is a row id of this app, and `publisher_guid` only the album page knows. */
const SAYS = ['action', 'podcast', 'episode', 'album', 'url', 'feed', 'remote_feed_guid', 'remote_item_guid', 'name'];
const whole = (rows) => rows.map((r) => JSON.stringify([r.name, r.sats, r.records, SAYS.map((k) => r.says[k] ?? null)])).sort();

const lanes = {
  /** By hand and at the end, from the album page and from /library: the same calls to the wallet. */
  async same(t, { feed, title, hand, end }) {
    const got = {};
    for (const from of [`/album/${feed}`, '/library']) {
      await t.start(from, title);
      const byHand = await t.boost();
      t.check(sum(byHand) === hand, `${title} from ${from}, by hand: ${hand}`, sum(byHand));
      const atEnd = await t.toTheEnd(title);
      t.check(sum(atEnd) === end, `${title} from ${from}, at its end: ${end}`, sum(atEnd));
      t.check(atEnd.every((r) => r.says.action === 'auto' && !('nostr' in r.says)), 'its record says nothing about Nostr: there was no box', atEnd.map((r) => r.says));
      got[from] = [whole(byHand), whole(atEnd)];
    }
    const [page, library] = Object.values(got);
    t.check(JSON.stringify(library) === JSON.stringify(page), 'both places ask the wallet for the same, and say the same', { page, library });
    return library;
  },
  async own(t) {
    const [hand] = await lanes.same(t, { feed: 'own', title: 'Own Song', hand: 'guest 600, own label 400', end: 'guest 600, own label 400' });
    t.check(hand?.some((r) => r.includes('acct-guest')) && hand.every((r) => r.includes('"guid-own"') && r.includes('"item-Own Song"')), 'the account of a shared node goes along, and the boost names the feed and the song', hand);
  },
  async album(t) {
    await lanes.same(t, { feed: 'album', title: 'Album Song', hand: 'album band 900, album label 100', end: 'album band 900, album label 100' });
  },
  async none(t) {
    for (const from of ['/album/none', '/library']) {
      await t.start(from, 'None Song');
      await t.noSend(`None Song from ${from}`);
      t.check(sum(await t.toTheEnd('None Song')) === '', 'and its end pays nobody', await t.asked());
    }
  },
  async show(t) {
    const got = [];
    for (const from of ['/album/show', '/library']) {
      await t.start(from, 'Show One');
      const rows = await t.toTheEnd('Show One');
      const want = 'album band 900, album label 100, guest 540, host 100, host 1000, own label 360';
      t.check(sum(rows) === want, `Show One from ${from}: part 1 pays its song and the show, part 2 its song, the talk the show`, sum(rows));
      got.push(whole(rows));
    }
    t.check(JSON.stringify(got[0]) === JSON.stringify(got[1]), 'both places ask the wallet for the same, and say the same', got);
  },
  async hand(t) {
    const got = [];
    for (const from of ['/album/show', '/library']) {
      await t.start(from, 'Show Two');
      const rows = await t.boost();
      t.check(sum(rows) === 'guest 540, host 100, own label 360', `a boost by hand in part 1 of Show Two from ${from}: the song, and the share of the show`, sum(rows));
      got.push(whole(rows));
    }
    t.check(JSON.stringify(got[0]) === JSON.stringify(got[1]), 'both places ask the wallet for the same, and say the same', got);
  },
  async two(t) {
    await t.start('/library', 'Show One');
    const first = await until(async () => { const rows = await t.asked(); return rows.length >= 3 && rows; }, 15_000);
    t.check(sum(first || []) === 'guest 540, host 100, own label 360', 'Show One pays part 1 when part 2 starts', sum(await t.asked()));
    await sleep(1_000);
    await t.clear();
    await t.press('Play Show Two');
    t.check(await until(async () => (await t.audio()).src.includes('Show%20Two') && (await t.audio()).playing, 10_000), 'then Show Two plays', await t.audio());
    await sleep(3_000);
    t.check((await t.asked()).length === 0, 'and the change of the episode pays nobody', sum(await t.asked()));
    // Show Two has a part up to 40 s and one up to 50 s: jump with the page's own bar from the first into the second.
    const bar = await t.page.evaluate(() => {
      const el = [...document.querySelectorAll('input.sk-seek')].filter((e) => e.getClientRects().length).sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top)[0];
      el.scrollIntoView({ block: 'center' });
      const r = el.getBoundingClientRect();
      return [r.left + r.width * 0.72, r.top + r.height / 2];
    });
    await t.page.mouse.click(...bar);
    t.check(await until(async () => (await t.audio()).t > 42, 3_000), "a click on the page's bar jumps over the end of part 1", await t.audio());
    await sleep(2_500);
    t.check((await t.asked()).length === 0, 'and the jump pays nobody', sum(await t.asked()));
  },
  /** Next leaves the episode: its clock goes back to 0, and that is no change of a part. */
  async next(t) {
    await t.start('/library', 'Show Three');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 of Show Three is paid when it was heard', sum(await t.asked()));
    await t.press('Next track');
    await t.nobody('Next in part 2');
    t.check(!(await t.audio()).playing, 'the episode is over, and waits at its start', await t.audio());
    await t.press('Play');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'heard again, part 1 is paid again', sum(await t.asked()));
    await t.repeatOne();
    await t.press('Next track');
    await t.nobody('Next in part 2 with "repeat one"');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'it plays again from its start, and part 1 is paid when it was heard', sum(await t.asked()));
  },
  async chapters(t) {
    await t.start('/library', 'Show Two');
    for (let i = 0; i < 2; i++) { await t.press('Next track'); await sleep(700); }
    t.check((await t.audio()).t > 49, 'Next goes from chapter to chapter, up to the last talk', await t.audio());
    await t.press('Next track');
    await t.nobody('Next from chapter to chapter and out of the episode');
    // An episode with an intro: what is kept from the last listen may not be paid by the next one.
    await t.start('/library', 'Show Four');
    t.check(await t.heard('host 1000'), 'the intro of Show Four pays the show', sum(await t.asked()));
    t.check(await t.heard('guest 540, host 100, own label 360'), 'and part 1 its song', sum(await t.asked()));
    await t.press('Next track');
    await t.nobody('Next in part 2');
    await t.press('Play');
    t.check(await t.heard('host 1000'), 'heard again, the intro pays the show, and the part that was left stays unpaid', sum(await t.asked()));
  },
  /** A real end still pays the last part, once; and what the end left behind does not hide a Next after it. */
  async end(t) {
    await t.start('/library', 'Show Five');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 of Show Five is paid when it was heard', sum(await t.asked()));
    t.check(await t.heard('album band 900, album label 100'), 'part 2 is paid at the end of the episode', sum(await t.asked()));
    await t.nobody('the end itself, after that,');
    await t.repeatOne();
    await t.press('Play');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'heard again: part 1', sum(await t.asked()));
    t.check(await t.heard('album band 900, album label 100'), 'and part 2, at an end that starts it again', sum(await t.asked()));
    t.check(await t.heard('guest 540, host 100, own label 360'), 'and part 1, the third time', sum(await t.asked()));
    await t.press('Next track');
    await t.nobody('Next in part 2, after an end with "repeat one",');
  },
  async again(t) {
    await t.start('/library', 'Show Three');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 of Show Three is paid when it was heard', sum(await t.asked()));
    await t.route('/about', 'About Project StableKraft');
    await t.route('/library', 'Show Three');
    await t.press('Play Show Three');
    await t.nobody('Play on the same episode, after another page,');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'and part 1 is paid when it was heard again', sum(await t.asked()));
  },
  async lock(t) {
    await t.start('/library', 'Show Three');
    await sleep(1_000);
    await t.media('seekto', { seekTime: 20 });
    await t.nobody('a jump on the lock screen from part 1 to part 2');
    t.check((await t.audio()).t > 20 && (await t.audio()).playing, 'and the episode plays on from there', await t.audio());
    await t.media('seekto', { seekTime: 1 });
    await t.nobody('and one back');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 is paid when it was heard', sum(await t.asked()));
    await t.page.evaluate(() => { for (const seekTime of [0, 0.5]) window.__media.seekto({ action: 'seekto', seekTime }); });
    await t.nobody('a jump from part 2 to 0:00, and one more at once,');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 is paid when it was heard again', sum(await t.asked()));
    await t.media('seekto', { seekTime: 0.5 });
    await sleep(600);
    await t.page.evaluate(() => { window.__inDraw = () => window.__media.seekto({ action: 'seekto', seekTime: 20 }); });
    await t.nobody('a jump from part 1 to part 2 in the middle of a draw of the page');
    t.check((await t.audio()).t > 20, 'and the episode is at that place', await t.audio());
    await t.media('nexttrack');
    await t.nobody('Next on the lock screen in part 2');
  },
  async back(t) {
    for (const from of ['/library', '/album/show']) {
      await t.start(from, 'Show Six');
      t.check(await t.heard('host 1000'), `Show Six from ${from}: the first talk pays the show`, sum(await t.asked()));
      await t.media('seekto', { seekTime: 1 });
      await t.nobody('a jump from part 1 back into the talk before it, which was paid, and into part 1 again,');
      t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 is paid when it was heard', sum(await t.asked()));
      await t.media('seekto', { seekTime: 20 });
      await t.nobody('a jump into part 2');
      await t.media('seekto', { seekTime: 1.5 });
      t.check(await t.heard('host 1000'), 'a jump from part 2 back into the first talk: its end pays the show, not part 2', sum(await t.asked()));
      await t.media('seekto', { seekTime: 12 });
      t.check(await t.heard('host 1000'), 'a jump forward from part 1 into the next talk: its end pays the show, not part 1', sum(await t.asked()));
    }
  },
  async hidden(t) {
    const drawn = () => t.page.evaluate(() => Number([...document.querySelectorAll('input.sk-seek')].find((e) => e.getClientRects().length)?.value));
    /** The listener does that behind the lock screen, and then comes back to the page. */
    const locked = async (todo) => {
      await t.page.evaluate(() => { window.__late = true; });
      const before = await drawn();
      await todo();
      await sleep(700);
      const during = await drawn();
      t.check(before === during, 'the page is not drawn behind the lock screen', { before, during });
      await t.page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')); window.__draw(); });
    };
    /** Time goes by. */
    const later = (time) => t.page.evaluate((to) => { [...document.querySelectorAll('audio')].find((a) => !a.paused).currentTime = to; }, time);
    await t.start('/library', 'Show Six');
    t.check(await t.heard('host 1000'), 'the first talk of Show Six pays the show', sum(await t.asked()));
    await locked(() => t.media('seekto', { seekTime: 20 }));
    await t.nobody('a jump over the end of part 1');
    await locked(async () => { await t.media('seekto', { seekTime: 5 }); await later(42); });
    t.check(await t.heard('album band 900, album label 100, guest 540, host 100, own label 360'), 'a jump back to part 1, and the return in part 3: parts 1 and 2 were heard, and each is paid once', sum(await t.asked()));
    await t.clear();
    await locked(() => t.media('seekto', { seekTime: 5 }));
    await t.nobody('a jump from part 3 back to part 1');
    await locked(async () => { await later(42); await sleep(300); await t.media('seekto', { seekTime: 5 }); });
    t.check(await t.heard('album band 900, album label 100, guest 540, host 100, own label 360'), 'part 3 is reached, and then a jump back to part 1: parts 1 and 2 were heard before it, and each is paid once', sum(await t.asked()));
    await t.nobody('the return itself, after that,');
    await locked(async () => { await later(12); await sleep(300); await t.media('seekto', { seekTime: 20 }); });
    t.check(await t.heard('guest 540, host 100, own label 360'), 'the talk after part 1 is reached, and then a jump into part 2: part 1 is paid once', sum(await t.asked()));
    await t.nobody('the return itself, after that,');
  },
  /** With a saved copy, the way back to the start waits for the file, and the old clock ticks once more. */
  async saved(t) {
    await t.start('/library', 'Show Three');
    t.check(await t.heard('guest 540, host 100, own label 360'), 'part 1 of Show Three is paid when it was heard', sum(await t.asked()));
    await t.route('/album/show', 'Show Three');
    await t.save('Show Three');
    await t.press('Next track');
    await t.nobody('Next in part 2, after the episode was saved while it played,');
    t.check((await t.audio()).src.startsWith('blob:') && !(await t.audio()).playing, 'the saved copy waits at its start', await t.audio());
  },
  async part(t) {
    await t.start('/library', 'Part Song');
    const at = (await t.audio()).t;
    t.check(at >= 3 && at < 7, 'the part starts at its own place', at);
    const rows = await until(async () => { const r = await t.asked(); return r.length && r; }, 15_000);
    await sleep(4_000);
    t.check(sum(await t.asked()) === 'part 1000', 'its end pays one auto boost, and only one', { first: sum(rows || []), all: sum(await t.asked()) });
    t.check(!(await t.audio()).playing, 'and the rest of the file does not play', await t.audio());
  },
  async off(t) {
    await t.start('/library', 'Own Song');
    t.check(sum(await t.toTheEnd('Own Song')) === '', 'auto boost is off: the end of the song pays nobody', sum(await t.asked()));
  },
  async skip(t) {
    await t.start('/library', 'Own Song');
    await sleep(3_000);
    await t.press('Play Album Song');
    t.check(await until(async () => (await t.audio()).src.includes('Album%20Song') && (await t.audio()).playing, 10_000), 'another song starts', await t.audio());
    await sleep(2_000);
    await t.press('Next track');
    await sleep(2_500);
    t.check((await t.asked()).length === 0, 'two songs that were left before their end pay nobody', sum(await t.asked()));
  },
  async nwc(t) {
    const got = [];
    for (const type of ['nwc.albyhub', 'nwc.generic']) {
      await t.connect(type, 'pay_keysend');
      await t.start('/album/own', 'Own Song');
      const byHand = await t.boost();
      t.check(sum(byHand) === 'guest 600, own label 400', `${type}, by hand: both nodes are paid`, { rows: sum(byHand), heard: t.wallet.heard });
      const atEnd = await t.toTheEnd('Own Song');
      t.check(sum(atEnd) === 'guest 600, own label 400', `${type}, at the end of the song: the same`, { rows: sum(atEnd), heard: t.wallet.heard });
      got.push([whole(byHand), whole(atEnd)]);
    }
    t.check(got[0][0].some((r) => r.includes('acct-guest') && r.includes('"item-Own Song"')), 'the account of a shared node and the name of the song go along', got[0]);
    t.check(JSON.stringify(got[0]) === JSON.stringify(got[1]), 'both wallets are asked for the same, with the same records', got);
  },
  async address(t) {
    await t.lightningAddresses();
    for (const [type, hand] of [['nwc.albyhub', 'an invoice 2, artist 400, band 600'], ['nwc.generic', 'an invoice 2, an invoice 400, band 600']]) {
      await t.connect(type, 'pay_keysend');
      await t.start('/album/address', 'Address Song');
      const byHand = await t.boost();
      t.check(sum(byHand) === hand, `${type}, by hand, with the fee of 2: ${hand}`, sum(byHand));
      const atEnd = await t.toTheEnd('Address Song');
      t.check(sum(atEnd) === 'an invoice 400, band 600', `${type}, at the end of the song: the invoice and the node`, sum(atEnd));
    }
  },
  async refused(t) {
    for (const [type, ...more] of [['nwc.primal'], ['nwc.generic', 'multi_pay_keysend']]) {
      const what = `${type} with ${more[0] ?? 'no keysend'}`;
      await t.connect(type, ...more);
      await t.start('/album/own', 'Own Song');
      t.check(await until(() => t.wallet.heard.includes('get_info'), 10_000), `${what}: the wallet says what it offers`, t.wallet.heard);
      await t.sheet();
      const says = () => t.page.evaluate((m) => document.body.innerText.split(m).length - 1, 'Keysend is not supported by your wallet. Try Alby via NWC.');
      t.check((await says()) === 1, `${what}: the sheet says that the wallet has no keysend`, await says());
      await t.amount();
      await t.send();
      t.check(await until(async () => (await says()) === 2, 8_000), 'and Send gives the same message', await says());
      t.check(sum(await t.toTheEnd('Own Song')) === '' && !t.wallet.heard.some((m) => m.includes('pay')), 'the wallet is asked for nothing, by hand and at the end', t.wallet.heard);
    }
  },
  async segments(t) {
    await t.start('/music-tracks', 'Part Song');
    await t.noSend('Part Song from /music-tracks');
    await until(async () => !(await t.audio()).playing, 12_000);
    await sleep(2_000);
    t.check(!(await t.audio()).playing && (await t.asked()).length === 0, 'and its end pays nobody', { ...(await t.audio()), asked: sum(await t.asked()) });
  },
  /** The box, the record of each payment and the note say the same. The 2 sat fee goes over LNURL, so it shows the BoostBox record. */
  async nostr(t) {
    const box = () => t.page.evaluate(() => { const b = document.querySelector('#postToNostr'); return b && `${b.checked ? 'ticked' : 'empty'}${b.disabled ? ', grey' : ''}`; });
    const tick = () => t.page.evaluate(() => document.querySelector('#postToNostr').click());
    /** Press Send: `want` in each record, and what went to Nostr after the press. */
    const press = async (what, want, { fee = true, atPress } = {}) => {
      await t.clear();
      const [boxes, posts] = [t.boostbox.length, t.nostrPosts.length];
      await t.page.evaluate(() => { window.__nostr = []; });
      await t.send(atPress);
      const rows = await t.settled();
      t.check(sum(rows) === 'band 600, guest 400', `${what}: both payees are asked for`, sum(rows));
      t.check(rows.every((r) => r.says.nostr === want), `${what}: each payment says "nostr": ${want}`, rows.map((r) => r.says.nostr ?? 'nothing'));
      t.check(rows.every((r) => r.says.sender_name && r.says.episode === 'Choice Song' && r.says.remote_item_guid === 'item-Choice Song'), 'and still the name and the song', rows.map((r) => r.says));
      if (fee) {
        await until(() => t.boostbox.length > boxes, 8_000);
        const stored = t.boostbox.slice(boxes);
        t.check(stored.length === 1 && stored[0].nostr === want, `the BoostBox record of the fee says "nostr": ${want}`, stored);
      }
      await sleep(1_500);
      return { page: await t.page.evaluate(() => window.__nostr), posts: t.nostrPosts.slice(posts) };
    };
    const silent = (went) => t.check(went.page.length === 0 && went.posts.length === 0, 'nothing went to Nostr: no signature, no event, no request', went);
    const posted = (went) => t.check(went.page.join() === 'signature of kind 1' && went.posts.join() === 'POST /api/nostr/boost', 'one note is signed, and goes to the server once', went);

    await t.start('/album/choice', 'Choice Song');
    await t.sheet();
    await t.amount();
    t.check((await box()) === 'empty, grey', 'signed out: the box is empty and grey', await box());
    silent(await press('signed out', false));

    // The account has no row in the database, so the server refuses the note and opens no relay.
    await t.page.setCookie({ name: SESSION_COOKIE_NAME, value: signSession('probe-user', true, SESSION_SECRET, Date.now() - 1_000), url: APP });
    await t.page.evaluate(() => localStorage.setItem('probe_signer', '1'));
    await t.start('/album/choice', 'Choice Song');
    await t.sheet();
    await t.amount();
    await until(async () => (await box()) === 'ticked', 10_000);
    t.check((await box()) === 'ticked', 'signed in: the box is ticked', await box());
    await tick();
    t.check((await box()) === 'empty', 'a click makes it empty', await box());
    await t.page.evaluate(() => { window.__refuse = true; });
    silent(await press('empty box, the wallet refuses', false, { fee: false }));
    silent(await press('the same again (a retry)', false, { fee: false }));
    await tick();
    silent(await press('then ticked, the wallet still refuses', true, { fee: false }));
    await tick();
    await t.page.evaluate(() => { window.__refuse = false; });
    // The value at the press counts: a click on the box right after it changes nothing for this boost.
    silent(await press('empty again, and the box is ticked right after the press', false, { atPress: '#postToNostr' }));

    await t.start('/album/choice', 'Choice Song');
    await t.sheet();
    await t.amount();
    await until(async () => (await box()) === 'ticked', 10_000);
    t.check((await box()) === 'ticked', 'the page keeps the choice: the box is ticked', await box());
    posted(await press('ticked, and made empty right after the press', true, { atPress: '#postToNostr' }));
  },
};
/** lane → the sizes it runs at. The long ones first, so that the last page does not wait for them. */
const SIZES = { own: ['phone', 'desktop'], nwc: ['phone'], address: ['desktop'], refused: ['desktop'], album: ['phone'], show: ['desktop'], none: ['desktop', 'phone'], off: ['desktop'], chapters: ['desktop'], next: ['desktop'], end: ['desktop'], again: ['desktop'], lock: ['desktop'], back: ['desktop'], hidden: ['desktop'], nostr: ['phone'], saved: ['desktop'], two: ['desktop'], part: ['phone'], segments: ['phone'], skip: ['desktop'], hand: ['phone'] };

async function openLane(browser, name, size) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(size === 'phone' ? PHONE : DESKTOP);
  await page.evaluateOnNewDocument(seed, { auto: name !== 'off' });
  const [outside, answered] = [[], []];
  page.on('request', (r) => { if (/^(https?|wss?):/.test(r.url()) && new URL(r.url()).hostname !== '127.0.0.1' && r.resourceType() !== 'image' && !answered.some((a) => r.url().startsWith(a))) outside.push(r.url()); });
  const [boostbox, nostrPosts] = [[], []];
  page.on('request', (r) => {
    const { pathname } = new URL(r.url());
    if (pathname === '/api/lightning/boostbox') boostbox.push(JSON.parse(r.postData() || '{}'));
    if (pathname.startsWith('/api/nostr/') && r.method() !== 'GET') nostrPosts.push(`${r.method()} ${pathname}`);
  });
  const cdp = await page.createCDPSession();
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const out = [];
  const started = Date.now();
  const check = (cond, m, detail) => {
    if (!cond) failures++;
    out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 1200)}`}`);
  };
  const SHEET = '[role="dialog"][aria-labelledby="sk-boost-title"]';
  const t = {
    page, check, boostbox, nostrPosts,
    audio: () => page.evaluate(() => {
      const all = [...document.querySelectorAll('audio')];
      const el = all.find((a) => !a.paused) || all.find((a) => a.src);
      return { playing: !!el && !el.paused && !el.ended && el.readyState >= 2, t: el?.currentTime ?? 0, src: el?.src ?? '' };
    }),
    asked: async () => (t.wallet ? [...t.wallet.asked] : await page.evaluate(() => window.__asked)).map((r) => ({ ...r, name: NAMES[r.to] ?? r.to })),
    clear: async () => { if (t.wallet) t.wallet.asked.length = 0; else await page.evaluate(() => { window.__asked = []; }); },
    /** From the next page on: no extension, but a wallet over Nostr Wallet Connect that offers `more` beside the basics. */
    async connect(connectorType, ...more) {
      t.wallet = wallets.wallet('get_info', 'get_balance', 'pay_invoice', ...more);
      await page.evaluateOnNewDocument((config, relay) => {
        delete window.webln;
        localStorage.setItem('bc:config', JSON.stringify(config));
        window.WebSocket = new Proxy(window.WebSocket, { construct: (Fake, [url]) => (url.startsWith(relay) ? new window.__Socket(url) : new Fake(url)) });
      }, { connectorName: 'Probe', connectorType, nwcUrl: t.wallet.link }, wallets.url);
    },
    /** Press the button with that name: in the full player when it is open, else on the page. */
    async press(label) {
      const ok = await page.evaluate((l) => {
        const root = document.querySelector('[role="dialog"][aria-label="Now playing"]') || document;
        const b = [...root.querySelectorAll('button')].find((e) => e.getClientRects().length && (e.getAttribute('aria-label') || e.title).endsWith(l));
        b?.click();
        return !!b;
      }, label);
      if (!ok) check(false, `the button "${label}" is there`);
    },
    /** A new visit to that page, and the song plays from there. */
    async start(from, title) {
      t.from = from.split('/')[1];
      await page.goto('about:blank');
      await page.goto(APP + from, { waitUntil: 'load', timeout: 60_000 });
      if (!(await until(() => page.evaluate((s) => document.body.innerText.includes(s), title), 20_000))) check(false, `${from} shows ${title}`);
      await sleep(500);
      if (from === '/music-tracks') {
        await page.evaluate((s) => { let e = [...document.querySelectorAll('h3, h4')].find((x) => x.textContent.trim() === s); while (e && !e.querySelector('button')) e = e.parentElement; e?.querySelector('button').click(); }, title);
      } else await t.press(`Play ${title}`);
      const file = encodeURIComponent(title);
      check(await until(async () => { const a = await t.audio(); return a.playing && a.src.includes(file); }, 15_000), `${title} plays from ${from}`, await t.audio());
    },
    async sheet() {
      await t.press('Open the full player');
      await until(() => page.$('[role="dialog"][aria-label="Now playing"]'), 5_000);
      await t.press('Send a boost');
      if (!(await until(() => page.$(SHEET), 5_000))) check(false, 'the Boost sheet opens');
      await sleep(700); // it can still look up the split
      if (process.env.E2E_SHOTS) await page.screenshot({ path: path.join(process.env.E2E_SHOTS, `${name}-from-${t.from}-${size}.png`) });
    },
    /** 1,000 sats in the open sheet. */
    async amount() {
      await page.evaluate((s) => {
        const el = document.querySelector(`${s} input[placeholder="Enter amount in sats"]`);
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '1000');
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }, SHEET);
      await sleep(200);
    },
    /** Press Send, and `also` (a selector) in the same moment. */
    async send(also) {
      const sent = await page.evaluate((s, more) => { const b = [...document.querySelectorAll(`${s} button`)].find((e) => e.textContent.trim() === 'Send 1000 sats' && !e.disabled); b?.click(); if (b && more) document.querySelector(more).click(); return !!b; }, SHEET, also);
      if (!sent) check(false, 'the sheet offers "Send 1000 sats"', await page.evaluate((s) => document.querySelector(s)?.innerText, SHEET));
      return sent;
    },
    /** 1,000 sats by hand from Now Playing. Returns what the wallet was asked for. */
    async boost() {
      await t.clear();
      await t.sheet();
      await t.amount();
      const sent = await t.send();
      const rows = sent ? await t.settled() : [];
      await t.clear();
      return rows;
    },
    /** Wait for the next payment and take it off the list: was it this one? */
    async heard(want) {
      await until(async () => (await t.asked()).length, 12_000);
      const rows = await t.settled();
      if (sum(rows) !== want) return false;
      await t.clear();
      return true;
    },
    async nobody(what) {
      await sleep(2_500);
      check((await t.asked()).length === 0, `${what} pays nobody`, sum(await t.asked()));
      await t.clear();
    },
    /** Answer for Lightning Addresses, so that nothing leaves this machine: each publishes a node, and has an invoice for each amount. */
    async lightningAddresses() {
      answered.push('https://api.getalby.com/');
      await page.setRequestInterception(true);
      page.on('request', (r) => {
        const headers = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' };
        const json = (body) => r.respond({ status: 200, contentType: 'application/json', headers, body: JSON.stringify(body) });
        if (r.url().startsWith(answered[0])) return json({ keysend: { status: 'OK', tag: 'keysend', pubkey: node('artist') } });
        if (r.url() === `${APP}/api/lightning/lnurl/resolve`) return json({ tag: 'payRequest', callback: 'https://pay.example.com/cb', minSendable: 1000, maxSendable: 1e11, metadata: '[["text/plain","probe"]]' });
        if (r.url() === `${APP}/api/lightning/lnurl/invoice`) return json({ pr: bech32.encode(`lnbc${JSON.parse(r.postData()).amount / 100}n`, Array.from({ length: 300 }, (_, i) => (i * 5) % 32), 2000) });
        return r.continue();
      });
    },
    async media(action, details) {
      await page.evaluate((a, d) => window.__media[a]({ action: a, ...d }), action, details);
    },
    async save(title) {
      const row = (s) => { let e = [...document.querySelectorAll('button')].find((b) => (b.getAttribute('aria-label') || '').endsWith(`Play ${s}`)); while (e && !e.querySelector('button[title*="ownload"]')) e = e.parentElement; return e?.querySelector('button[title*="ownload"]'); };
      await page.evaluate(`(${row})(${JSON.stringify(title)})?.click()`);
      const label = () => page.evaluate(`(${row})(${JSON.stringify(title)})?.title`);
      check(await until(async () => (await label())?.startsWith('Downloaded'), 15_000), `${title} is saved`, await label());
    },
    async repeatOne() {
      for (let i = 0; i < 3; i++) {
        const on = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.getClientRects().length && /repeat/i.test(e.getAttribute('aria-label') || e.title)); const l = b?.getAttribute('aria-label') || b?.title; if (/one/i.test(l)) return l; b?.click(); return ''; });
        if (on) return;
        await sleep(200);
      }
      check(false, '"repeat one" is on');
    },
    async route(to, text) {
      await page.evaluate((p) => window.next.router.push(p), to);
      if (!(await until(() => page.url().endsWith(to) && page.evaluate((s) => document.body.innerText.includes(s), text), 10_000))) check(false, `${to} opened`);
      await sleep(300);
    },
    /** The calls to the wallet, when none came for a second. */
    async settled() {
      await until(async () => (await t.asked()).length, 8_000);
      for (let n = -1; n !== (await t.asked()).length; ) { n = (await t.asked()).length; await sleep(1_000); }
      return t.asked();
    },
    async noSend(what) {
      await t.sheet();
      const text = await page.evaluate((s) => { const b = [...document.querySelectorAll(`${s} button`)].find((e) => /^(Send|No V4V)/.test(e.textContent.trim())); return b && `${b.textContent.trim()}${b.disabled ? ' (off)' : ''}`; }, SHEET);
      check(text === 'No V4V Info (off)', `${what}: the Send button is off`, text);
      await t.clear();
    },
    /** Let it play to its end. Returns what the wallet was asked for on the way and at the end. */
    async toTheEnd(title) {
      const file = encodeURIComponent(title);
      check(await until(async () => { const a = await t.audio(); return !a.playing || !a.src.includes(file); }, 40_000), `${title} played to its end`, await t.audio());
      await sleep(2_500);
      return t.asked();
    },
  };
  return async () => {
    try { await lanes[name](t); } catch (e) { check(false, `aborted: ${e?.stack || e}`); }
    check(outside.length === 0, `no request left this machine (${outside.length})`, outside.slice(0, 3));
    console.log(`\n${name} (${size}, ${Math.round((Date.now() - started) / 1000)} s)\n${out.join('\n')}`);
    await context.close();
  };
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
  for (const [id, [title, artist, v4vValue, songs]] of Object.entries(FEEDS)) {
    await db.feed.create({ data: { id, title, artist, type: 'album', medium: id === 'show' ? 'podcast' : 'music', guid: `guid-${id}`, originalUrl: `https://feeds.example.com/${id}.xml`, status: 'active', v4vValue, lastFetched: new Date(), updatedAt: new Date() } });
    for (const [n, [song, seconds, split, more]] of songs.entries()) {
      await db.track.create({ data: { id: `row-${id}-${n + 1}`, guid: `item-${song}`, title: song, feedId: id, audioUrl: `https://127.0.0.1:${MEDIA_PORT}/${encodeURIComponent(song)}-${seconds}.wav`, duration: seconds, trackOrder: n + 1, v4vValue: split, updatedAt: new Date(), ...more } });
    }
  }
  await db.$disconnect();

  // --- songs and app ---------------------------------------------------------------
  const [key, cert] = [path.join(SCRATCH, 'key.pem'), path.join(SCRATCH, 'cert.pem')];
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const media = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveSong);
  await new Promise((r) => media.listen(MEDIA_PORT, '127.0.0.1', r));
  cleanups.push(['stop song server', () => { media.close(); media.closeAllConnections(); }]);
  wallets = await walletRelay(PORT + 2);
  cleanups.push(['stop the wallet relay', () => wallets.close()]);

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
      ADMIN_SECRET: crypto.randomBytes(24).toString('hex'), SESSION_SECRET,
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => server.kill('SIGTERM')]);
  await until(() => fetch(`${APP}/api/version`).then((r) => r.ok, () => false), 30_000);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  // --- browser ----------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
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
  const wanted = process.env.E2E_LANES?.split(',') ?? Object.keys(SIZES);
  const todo = wanted.flatMap((name) => SIZES[name].map((size) => [name, size]));
  await Promise.all([0, 1, 2, 3, 4].map(async () => {
    for (let next; (next = todo.shift()); ) await (await openLane(browser, ...next))();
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
