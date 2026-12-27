/**
 * npm run e2e:signal-wait
 *
 * Browser test for a song that loses the signal (docs/signal-wait.md, Chad 2026-12-22: "Wait a
 * little but don't let it stop the app from working"). Before it, a lost signal looked like a dead
 * file, and the player ran through the album.
 *
 * Each lane is one tab with its own "cell connection": a TCP relay in front of the app and in front
 * of the song server. `cut` closes every connection and refuses new ones; `weak` keeps them open and
 * carries nothing, as a phone at the edge of a cell does. `navigator.onLine` stays true in both, so
 * nothing here can pass because of it. The page, its service worker and its media all go through it.
 *
 *   back     (desktop) cut for 10 s in a song with time splits: same song, same place, one payment
 *   once     (phone)   weak for 10 s, then the song plays to its end: exactly one auto boost
 *   long     (phone)   no signal for the whole wait: it stops, starts nothing, and Play goes on
 *   dead     (desktop) a 404 and a file that is no audio: skipped at once, never a wait
 *   pause    (phone)   Pause ends the wait, and nothing starts when the signal is back
 *   other    (desktop) a tap on another song, Next and a seek during the wait
 *   page     (phone)   other pages open during the wait
 *   later    (phone)   after the whole wait, a downloaded song of the album goes on
 *   local    (desktop) a downloaded song with no signal plays at once
 *   android  (phone)   the ping-pong path: the next song has no signal to start with
 *   shuffle  (phone)   Next during the wait, and the song is not skipped; Next on the last song ends the wait
 *   radio    (phone)   /radio, which has a player of its own
 *   pending  (phone)   Android: Pause while the next song still loads; Pause while a stored song still loads
 *   restart  (phone)   a host with no byte ranges: the song starts at 0 again, and no split is paid twice
 *
 * The wallet is a stub that counts, and pays nothing. Everything is on loopback: a throwaway
 * database, the standalone server of a PRODUCTION build, the songs over TLS. Build first:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * The lanes run side by side, about ABOUT_S s. While a song waits, the page's clock runs 10 times as fast
 * (scripts/page-clock.mjs); while one sounds, every second is real. E2E_LANES=long,dead runs only those.
 *
 * Needs: a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none
 * answers), Chrome (CHROME_PATH), openssl, and the ports E2E_PORT (4070) to E2E_PORT + 29.
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import https from 'node:https';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';
import { REST_MS, pageClock } from './page-clock.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-signal-wait-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');

const DB = 'sk_signal_wait_e2e';
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname)) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const CHROME = process.env.CHROME_PATH || findChrome();
const PORT = Number(process.env.E2E_PORT || 4070);
const MEDIA_PORT = PORT + 29;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const SHOTS = process.env.E2E_SHOTS;
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-signal-wait`);
const PHONE = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
const ANDROID_UA = 'Mozilla/5.0 (Linux; Android 16; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';

const cleanups = [];
let failures = 0;
const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms, step = 200) => {
  for (const end = Date.now() + ms; ; ) {
    const v = await fn();
    if (v || Date.now() > end) return v;
    await sleep(step);
  }
};

// --- songs ----------------------------------------------------------------------
// Bytes a second: 44.1 kHz, stereo, 16 bit. Chrome reads about 300 KB before it starts a WAV.
const RATE = 176400;
const wav = (seconds) => {
  const data = Buffer.alloc(RATE * seconds);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(RATE, 28); h.writeUInt16LE(4, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
};
const asked = []; // { at, path }
/** restart, song 2: its data stops here. Chrome stops 0.2 s before that, just after the split that ends at 5 s. */
const SHORT = 5.27;
let short = true;
/** Android: song 2 sends nothing before `letGo`, so no early load can help it. */
const holding = { android: [], pending: [] };
const letGo = (lane) => { const all = holding[lane] ?? []; delete holding[lane]; for (const send of all) send(); };
/** `/<lane>/<n>-<seconds>.wav`, sent a little faster than it plays, so the player holds only seconds. */
function serveSong(req, res) {
  asked.push({ at: Date.now(), path: req.url });
  const [, lane, song] = req.url.split('/');
  if (holding[lane] && song.startsWith('2-')) return holding[lane].push(() => sendSong(req, res));
  sendSong(req, res);
}
function sendSong(req, res) {
  const cors = { 'Access-Control-Allow-Origin': '*' };
  if (req.url.includes('404')) { res.writeHead(404, cors); return res.end('gone'); }
  if (req.url.includes('html')) { res.writeHead(200, { ...cors, 'Content-Type': 'text/html' }); return res.end('<p>not a song</p>'); }
  const file = wav(Number(req.url.match(/-(\d+)\.wav/)[1]));
  const ranges = !req.url.startsWith('/restart/'); // some hosts have none: a load starts at 0 again
  const range = ranges && /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const from = range ? Number(range[1]) : 0;
  const body = file.subarray(from, range?.[2] ? Number(range[2]) + 1 : undefined);
  res.writeHead(range ? 206 : 200, {
    ...cors, 'Content-Type': 'audio/wav', 'Accept-Ranges': ranges ? 'bytes' : 'none', 'Content-Length': body.length,
    ...(range && { 'Content-Range': `bytes ${from}-${from + body.length - 1}/${file.length}` }),
  });
  const stop = short && req.url.startsWith('/restart/2') ? RATE * SHORT : body.length;
  let sent = 0;
  const send = (n) => { res.write(body.subarray(sent, Math.min(stop, sent + n))); sent = Math.min(stop, sent + n); if (sent >= body.length) { clearInterval(timer); res.end(); } };
  const timer = setInterval(() => send(RATE * 0.265), 250);
  res.on('close', () => clearInterval(timer));
  send(RATE * (/\/(later\/2|local\/|android\/1)/.test(req.url) ? 60 : 2));
}

/** One phone's connection: every byte of a lane goes through it. */
class Signal {
  state = 'up';
  sockets = new Set();
  async relay(port, target) {
    const server = net.createServer((client) => {
      if (this.state === 'cut') return client.destroy();
      const upstream = net.connect(target, '127.0.0.1');
      for (const s of [client, upstream]) {
        this.sockets.add(s);
        s.on('error', () => {});
        s.on('close', () => { this.sockets.delete(s); client.destroy(); upstream.destroy(); });
      }
      client.on('data', (d) => upstream.write(d));
      upstream.on('data', (d) => client.write(d));
      if (this.state === 'weak') { client.pause(); upstream.pause(); }
    });
    await new Promise((r) => server.listen(port, '127.0.0.1', r));
    cleanups.push([`relay ${port}`, () => { server.close(); this.set('cut'); }]);
  }
  set(state) {
    this.state = state;
    for (const s of this.sockets) {
      if (state === 'cut') s.destroy();
      else if (state === 'weak') s.pause();
      else s.resume();
    }
  }
}

// Runs in the page before its own scripts: Auto boost on, a stub wallet that counts, and a record
// of every line that the player showed.
function seed() {
  localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: true, autoBoostAmount: 100 }));
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__paid = [];
  window.__lines = [];
  window.__loadedAt = Date.now();
  const pay = (kind) => async () => { window.__paid.push({ kind, at: Date.now() }); return { preimage: 'aa'.repeat(32) }; };
  window.webln = {
    enabled: true, enable: async () => {}, isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: pay('keysend'), sendPayment: pay('invoice'),
  };
  setInterval(() => {
    const line = [...document.querySelectorAll('[data-signal]')].find((e) => e.offsetParent)?.textContent || '';
    if (line !== (window.__lines.at(-1) ?? '')) window.__lines.push(line);
  }, 50);
}

const NODE = `03${'a1'.repeat(32)}`;
const value = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Probe Band', type: 'node', address: NODE, split: 100 }] };
/** lane → its songs: the length in seconds, or a dead file. */
const SONGS = {
  back: [60, 30], once: [22, 30], long: [60, 30, 30], dead: ['404', 'html', 30], pause: [60, 30],
  other: [60, 40, 30], page: [60, 30], later: [60, 30], local: [30, 30], android: [10, 40],
  shuffle: [30, 30, 30],
  radio: [60, 60], pending: [60, 5], restart: [60, 60],
};
const WAITING = 'Waiting for signal';

const lanes = {
  async back(t) {
    await t.play(1);
    await t.reach(8);
    t.check((await t.paid()) === 1, 'the first time split was paid once');
    const lostAt = await t.lose('cut');
    await t.shot('bar-waiting');
    await t.pass(Math.max(0, lostAt + 10_000 - (await t.clock())));
    const held = await t.now();
    t.check(held.song === 1 && held.button === 'Pause', 'after 10 s: the same song, and the button is Pause', held);
    await t.fullscreen('screen-waiting');
    await t.back(held.shown);
    t.check((await t.paid()) === 1, `no second payment for the wait or the retry (${await t.paid()})`);
    t.check(!(await t.reloaded()), 'the page was not loaded again');
  },
  async once(t) {
    await t.play(1);
    await t.reach(5);
    await t.lose('weak');
    await t.pass(8_000);
    t.check((await t.paid()) === 0, 'nothing is paid while it waits');
    const { shown } = await t.now();
    await t.back(shown);
    t.check((await t.paid()) === 0, 'nothing is paid for the retry');
    const next = await until(async () => (await t.now()).song === 2 && (await t.now()).playing, 30_000);
    t.check(next, 'the song played to its end, and the next one plays');
    await sleep(1_500);
    t.check((await t.paid()) === 1, `one auto boost for one song (${await t.paid()})`);
  },
  async long(t) {
    await t.play(1);
    await t.reach(5);
    const lostAt = await t.lose('cut');
    await t.shot('bar-waiting');
    await t.fullscreen('screen-waiting');
    const { shown } = await t.now();
    const stopped = await t.passUntil(async () => /^No signal/.test((await t.now()).line), 60_000);
    const took = Math.round(((await t.clock()) - lostAt) / 1000);
    t.check(stopped && took >= 44 && took <= 58, `it gave up after the wait (${took} s after the loss)`);
    await t.shot('bar-lost');
    const held = await t.now();
    t.check(held.song === 1 && held.button === 'Play' && Math.abs(held.shown - shown) <= 1, 'it stopped on the same song and place', { held, shown });
    t.check(!t.asked().some((p) => !p.includes('/1-')), 'it did not run through the album', t.asked());
    t.signal.set('up');
    await t.pass(6_000);
    t.check(!(await t.now()).playing, 'nothing starts by itself when the signal is back');
    await t.press('Play');
    const on = await until(async () => { const n = await t.now(); return n.playing && n.t > shown + 0.5 && n; }, 8_000);
    t.check(on && on.song === 1 && on.t < shown + 8, 'one press on Play goes on from there', on || (await t.now()));
    t.check((await t.paid()) === 0, 'nothing was paid');
  },
  async dead(t) {
    const from = Date.now();
    await t.play(1);
    const on = await until(async () => { const n = await t.now(); return n.song === 3 && n.playing; }, 10_000, 50);
    t.check(on, `the 404 and the file that is no audio are skipped (${((Date.now() - from) / 1000).toFixed(1)} s for both)`, await t.now());
    t.check((await t.lines()).length === 0, 'the player never said that it waits', await t.lines());
    t.check((await t.paid()) === 0, 'nothing was paid for a dead file');
  },
  async pause(t) {
    await t.play(1);
    await t.reach(5);
    await t.lose('cut');
    const { shown } = await t.now();
    await t.press('Pause');
    await sleep(300);
    const p = await t.now();
    t.check(p.line === '' && p.button === 'Play' && Math.abs(p.shown - shown) <= 1, 'Pause ends the wait at once and keeps the place', p);
    t.signal.set('up');
    await t.page.evaluate(() => window.dispatchEvent(new Event('online')));
    await t.page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await t.pass(10_000);
    const still = await t.now();
    t.check(!still.playing && still.button === 'Play' && still.shown === p.shown, 'nothing starts by itself later', still);
    await t.press('Play');
    const on = await until(async () => { const n = await t.now(); return n.playing && n.t > shown + 0.5 && n; }, 8_000);
    t.check(on && on.t < shown + 8, 'Play goes on from the same place', on || (await t.now()));
    // Lost while paused: no music, and Play still knows the place.
    await t.press('Pause');
    await sleep(300);
    const again = (await t.now()).shown;
    t.signal.set('cut');
    await t.pass(8_000);
    const quiet = await t.now();
    t.check(!quiet.playing && quiet.song === 1 && quiet.line === '', 'a signal lost during a pause starts nothing', quiet);
    t.signal.set('up');
    await t.press('Play');
    const last = await until(async () => { const n = await t.now(); return n.playing && n.t > again + 0.5 && n; }, 12_000);
    t.check(last && last.song === 1 && last.t < again + 10, 'and Play goes on from there', last || (await t.now()));
  },
  async other(t) {
    await t.play(1);
    await t.reach(5);
    await t.lose('cut');
    await t.seekTo(0.5);
    const s = await t.now();
    t.check(Math.abs(s.shown - 30) <= 1 && s.line === WAITING, 'a seek during the wait moves the place', s);
    await t.back(30);
    await t.lose('cut');
    await t.press('Next track');
    const n = await until(async () => { const x = await t.now(); return x.song === 2 && x.line === WAITING && x; }, 9_000);
    t.check(n && n.shown === 0, 'Next during the wait: the next song, which waits at its start', n || (await t.now()));
    await t.play(3);
    const o = await until(async () => { const x = await t.now(); return x.song === 3 && x; }, 1_000, 50);
    t.check(o, 'a tap on another song ends the wait at once', await t.now());
    const mark = Date.now();
    await t.pass(2_000);
    t.signal.set('up');
    const on = await until(async () => { const x = await t.now(); return x.song === 3 && x.playing && x.t > 0.5 && x; }, 14_000);
    t.check(on && on.t < 6, 'that song plays from its start when the signal is back', on || (await t.now()));
    t.check(!t.asked(mark).some((p) => !p.includes('/3-')), 'the song before is not asked for again', t.asked(mark));
    t.check((await t.paid()) === 0, 'nothing was paid for songs that did not end');
  },
  async page(t) {
    await t.play(1);
    await t.reach(5);
    // Pages that this phone opened before the loss are the ones that can open without a signal.
    await t.route('/downloads', 'Downloads');
    await t.page.evaluate(() => history.back());
    await until(() => t.page.url().includes('/album/'), 5_000);
    await t.reach(7);
    await t.lose('cut');
    const { shown } = await t.now();
    await t.page.evaluate(() => history.forward());
    const opened = await until(() => t.page.url().endsWith('/downloads') && t.page.evaluate(() => document.body.innerText.includes('Downloads')), 8_000);
    t.check(opened, 'another page opens during the wait');
    const s = await t.now();
    t.check(s.line === WAITING && s.song === 1 && !(await t.reloaded()), 'the song still waits, on the same page load', { ...s, reloaded: await t.reloaded() });
    await t.back(shown);
    t.check((await t.now()).song === 1, 'and goes on there');
  },
  async later(t) {
    await t.download(1);
    await t.play(1);
    await t.reach(5);
    await t.lose('cut');
    const on = await t.passUntil(async () => { const n = await t.now(); return n.song === 2 && n.playing && n; }, 60_000);
    t.check(on && on.blob, 'after the whole wait, the downloaded song plays', on || (await t.now()));
    t.check((await t.paid()) === 0, 'nothing was paid for the song that did not end');
  },
  async local(t) {
    await t.download(0);
    t.signal.set('cut');
    await t.play(2);
    const on = await until(async () => { const n = await t.now(); return n.song === 2 && n.playing && n.t > 0.3 && n; }, 4_000);
    t.check(on && on.blob, 'a downloaded song plays at once with no signal', on || (await t.now()));
    t.check((await t.lines()).length === 0, 'and the player says nothing about a signal', await t.lines());
  },
  async android(t) {
    await t.play(1);
    await t.reach(7.5);
    t.signal.set('weak');
    const w = await until(async () => { const n = await t.now(); return n.song === 2 && n.line === WAITING && n; }, 25_000);
    await sleep(500); // the progress bar moves with an animation
    const start = await t.now();
    t.check(w && start.shown === 0 && !start.playing, 'the next song waits at its start, and no song plays under its title', start);
    t.check((await t.paid()) === 1, `the song that ended was paid once (${await t.paid()})`);
    t.signal.set('up');
    letGo('android');
    const on = await until(async () => { const n = await t.now(); return n.song === 2 && n.playing && n.t > 0.5 && n; }, 14_000);
    t.check(on && on.sounding === 1, 'it plays when the signal is back, on one element', on || (await t.now()));
    t.check((await t.paid()) === 1, `and no second payment (${await t.paid()})`);
  },
  async shuffle(t) {
    t.length = 30;
    await t.press('Shuffle');
    const first = await until(async () => { const n = await t.now(); return n.playing && n.t > 1 && n; }, 15_000);
    t.check(first, 'the shuffle plays', first || (await t.now()));
    await t.lose('cut');
    const { song } = await t.now();
    t.check(song === first.song, 'the same song waits');
    await t.press('Next track');
    const next = await until(async () => { const n = await t.now(); return n.song !== song && n.line === WAITING && n; }, 9_000);
    t.check(next, 'Next during the wait: the next song of the shuffle waits', next || (await t.now()));
    await t.pass(3_000);
    t.check((await t.now()).song === next.song, 'and it is not skipped');
    await t.back(0);
    t.check((await t.now()).song === next.song && (await t.paid()) === 0, 'it plays, and nothing was paid');
    await t.press('Next track');
    const last = await until(async () => { const n = await t.now(); return n.song !== next.song && n.playing && n.t > 1 && n; }, 10_000);
    t.check(last, 'the last song plays', last || (await t.now()));
    await t.lose('cut');
    await until(() => t.page.evaluate(() => [...document.querySelectorAll('audio')].some((a) => a.error)), 25_000); // Chrome says so after about 18 s
    await t.press('Next track');
    await sleep(500);
    const end = await t.now();
    t.check(end.line === '' && end.button === 'Play', 'Next on the last song ends the wait', end);
    t.signal.set('up');
    await t.pass(9_000);
    t.check(!(await t.now()).playing, 'and nothing starts by itself later', await t.now());
  },
  async pending(t) {
    await t.play(1);
    await t.reach(8);
    await t.press('Next track');
    await until(async () => (await t.now()).song === 2, 3_000);
    await sleep(1_500);
    await t.press('Pause');
    await sleep(700); // the progress bar moves with an animation
    const p = await t.now();
    t.check(p.song === 2 && p.shown === 0 && p.button === 'Play' && !p.playing, 'Pause while the next song loads: it holds the start of that song', p);
    letGo('pending');
    await t.press('Play');
    const on = await until(async () => { const n = await t.now(); return n.song === 2 && n.playing && n.t > 0.3 && n; }, 10_000, 50);
    t.check(on && on.t < 3 && (await t.paid()) === 0, 'Play starts it at its start, and nothing was paid', { ...on, paid: await t.paid() });
    // The app opens again with the stored song, on a signal that carries nothing.
    await t.play(1);
    await t.reach(6);
    await t.press('Pause');
    await sleep(500);
    await t.page.reload({ waitUntil: 'load' });
    await until(async () => (await t.now()).button === 'Play', 10_000);
    await sleep(1_000);
    t.signal.set('weak');
    await t.press('Play');
    await until(async () => (await t.now()).button === 'Pause', 5_000);
    await sleep(500);
    await t.press('Pause');
    await sleep(1_000);
    const text = await t.page.evaluate(() => document.body.innerText);
    t.check(!/Couldn.t reload|Unable to play/.test(text) && (await t.now()).button === 'Play', 'Pause while a stored song loads is no error', text.match(/.*(Couldn.t reload|Unable to play).*/)?.[0]);
    t.signal.set('up');
    await t.press('Play');
    const back = await until(async () => { const n = await t.now(); return n.playing && n.t > 5 && n; }, 12_000);
    t.check(back && back.song === 1 && back.t < 12, 'and Play goes on from its place', back || (await t.now()));
  },
  async restart(t) {
    await t.play(1);
    await t.reach(8);
    t.check((await t.paid()) === 1, 'the first time split was paid once');
    await t.lose('cut');
    const { shown } = await t.now();
    t.signal.set('up');
    const low = await until(async () => { const n = await t.now(); return n.playing && n.line === '' && n; }, 14_000, 50);
    t.check(low && low.t < 5, 'the host has no byte ranges, so the song starts again', low || (await t.now()));
    await t.reach(shown + 1);
    t.check((await t.paid()) === 1, `the split that plays a second time is not paid again (${await t.paid()})`);
    // The same, but the signal goes just after a split ends: the tick that crosses the held place
    // is also the one that leaves that split.
    await t.play(2);
    await t.reach(3.5);
    await t.lose('cut');
    const edge = await t.page.evaluate(() => [...document.querySelectorAll('audio')].find((a) => a.src).currentTime);
    const before = await t.paid();
    t.check(edge > 5 && edge < 5.25 && before === 2, `song 2 waits just after its split ended (${edge.toFixed(2)} s), which was paid`, { edge, before });
    short = false;
    t.signal.set('up');
    await until(async () => { const n = await t.now(); return n.playing && n.line === '' && n.t < 5; }, 14_000, 50);
    await t.reach(7);
    t.check((await t.paid()) === before, `and that split is not paid again either (${(await t.paid()) - before})`);
  },
  async radio(t) {
    await t.page.goto(t.page.url().replace(/\/album\/.*/, '/radio'), { waitUntil: 'load' });
    await sleep(1_500); // the page fetches its songs
    await t.press('Play StableKraft Radio');
    const on = await until(async () => { const n = await t.now(); return n.playing && n.t > 1 && n; }, 15_000);
    t.check(on, 'the radio plays', on || (await t.now()));
    await t.lose('cut');
    await t.shot('radio-waiting');
    await t.page.setViewport({ ...t.page.viewport(), width: 1280, height: 800, deviceScaleFactor: 1 });
    await sleep(500);
    await t.shot('radio-waiting', 'desktop');
    await t.back(0);
    t.check((await t.now()).song === on.song && (await t.paid()) === 0, 'the same song, and nothing was paid');
  },
};

async function openLane(browser, name, index) {
  const signal = new Signal();
  const [appPort, songPort] = [PORT + 1 + index, PORT + 15 + index];
  await signal.relay(appPort, PORT);
  await signal.relay(songPort, MEDIA_PORT);
  const app = `http://127.0.0.1:${appPort}`;
  const size = ['back', 'dead', 'other', 'local'].includes(name) ? 'desktop' : 'phone';
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(size === 'phone' ? PHONE : DESKTOP);
  if (name === 'android' || name === 'pending') await page.setUserAgent(ANDROID_UA);
  const clock = await pageClock(page);
  await page.evaluateOnNewDocument(seed);
  const outside = [];
  page.on('request', (r) => { if (/^(https?|wss?):/.test(r.url()) && new URL(r.url()).hostname !== '127.0.0.1') outside.push(r.url()); });
  const out = [];
  const started = Date.now();
  if (process.env.E2E_TRACE) {
    const say = (m) => console.log(`${name} ${((Date.now() - started) / 1000).toFixed(1)} ${m}`.slice(0, 260));
    page.on('console', (m) => ['warn', 'error'].includes(m.type()) && say(`${m.type()}: ${m.text()}`));
    await page.exposeFunction('__trace', say);
    await page.evaluateOnNewDocument(() => document.addEventListener('DOMContentLoaded', () => setInterval(() => {
      for (const a of document.querySelectorAll('audio')) {
        if (a.__t || !a.src) continue;
        a.__t = true;
        for (const e of ['play', 'playing', 'pause', 'waiting', 'stalled', 'error', 'ended', 'emptied', 'loadedmetadata', 'seeked', 'suspend', 'abort', 'canplay']) {
          a.addEventListener(e, () => window.__trace(`${e} t=${a.currentTime.toFixed(2)} ready=${a.readyState} paused=${a.paused} err=${a.error?.code ?? '-'} ${a.src.slice(-24)}`));
        }
      }
    }, 100)));
  }
  const check = (cond, m, detail) => {
    if (!cond) failures++;
    out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 700)}`}`);
  };
  const t = {
    page, signal, check,
    asked: (since = 0) => asked.filter((a) => a.at >= since && a.path.startsWith(`/${name}/`)).map((a) => a.path),
    now: () => page.evaluate(() => {
      const seen = (e) => e.offsetParent !== null;
      const all = [...document.querySelectorAll('audio')];
      const sounding = all.filter((a) => !a.paused && !a.ended && a.readyState >= 3);
      const el = sounding[0] || all.find((a) => a.src);
      const text = [...document.querySelectorAll('span.font-bold, p.font-bold, h1, h2')].filter(seen).map((e) => e.textContent.trim());
      const bar = [...document.querySelectorAll('button')].filter(seen).map((b) => b.getAttribute('aria-label'));
      return {
        song: Number(text.map((s) => /^Song (\d) of/.exec(s)?.[1]).find(Boolean)) || null,
        button: bar.filter((l) => ['Play', 'Pause', 'Loading'].includes(l)).at(-1) || null,
        line: [...document.querySelectorAll('[data-signal]')].find(seen)?.textContent || '',
        playing: sounding.length > 0, sounding: sounding.length, t: el?.currentTime ?? 0, blob: !!el?.src.startsWith('blob:'),
      };
    }).then(async (n) => ({ ...n, shown: await t.shown() })),
    /** The place that the player holds: what it saves for the next start. */
    shown: () => page.evaluate(() => {
      const bar = document.querySelector('.h-full.bg-orange-500.rounded-full');
      return bar ? parseFloat(bar.style.width) : 0;
    }).then((pct) => Math.round((pct / 100) * t.length * 10) / 10),
    length: 0,
    /**
     * `ms` of the page's time in which the song only waits, 10 times as fast, so a load of the song has its real
     * time; then a moment of real time. Never while a song sounds: the media element does not go faster.
     */
    async pass(ms) {
      await clock.skip(ms, { rate: 10 });
      await sleep(REST_MS);
    },
    /** Let the page's time pass until `test` is true: its value, or a falsy one after `ms`. */
    async passUntil(test, ms) {
      let value;
      await clock.skipUntil(async () => (value = await test()), ms, { rate: 10 });
      return value;
    },
    clock: () => page.evaluate(() => Date.now()),
    paid: () => page.evaluate(() => window.__paid.length),
    lines: () => page.evaluate(() => window.__lines.filter(Boolean)),
    reloaded: () => page.evaluate((at) => window.__loadedAt !== at, t.loadedAt),
    press: (label) => page.evaluate((l) => {
      const b = [...document.querySelectorAll('button')].filter((e) => e.offsetParent && e.getAttribute('aria-label') === l && !e.disabled).at(-1);
      b?.click();
      return !!b;
    }, label).then((ok) => { if (!ok) check(false, `the button ${label} is there`); }),
    async play(n) {
      const len = SONGS[name][n - 1];
      const ok = await page.evaluate((title) => {
        const el = [...document.querySelectorAll('p.font-medium')].find((e) => e.offsetParent && e.textContent.trim().startsWith(title));
        el?.click();
        return !!el;
      }, `Song ${n} of ${name}`);
      if (!ok) check(false, `song ${n} is on the page`);
      t.length = typeof len === 'number' ? len : 30;
    },
    reach: async (sec) => {
      const ok = await until(async () => (await t.now()).t >= sec, sec * 1000 + 15_000, 100);
      if (!ok) check(false, `the song reached ${sec} s`, await t.now());
    },
    /** Take the signal away and wait until the player says so. */
    async lose(how) {
      const [at, from] = [await t.clock(), Date.now()];
      signal.set(how);
      const ok = await until(async () => (await t.now()).line === WAITING, 22_000);
      check(ok, `the signal is ${how}: the player says "${WAITING}" (${((Date.now() - from) / 1000).toFixed(1)} s, when its data ran out)`, await t.now());
      return at;
    },
    /** Give it back and wait for sound at the same place. */
    async back(place) {
      const at = Date.now();
      signal.set('up');
      const on = await until(async () => { const n = await t.now(); return n.playing && n.line === '' && n.t > place + 0.3 && n; }, 14_000);
      check(on && on.t < place + 12, `the signal is back: it goes on by itself from ${place} s (${((Date.now() - at) / 1000).toFixed(1)} s)`, on || (await t.now()));
    },
    seekTo: async (part) => {
      const at = await page.evaluate((p) => {
        const r = document.querySelector('.h-2.bg-gray-600.rounded-full').getBoundingClientRect();
        return [r.left + r.width * p, r.top + 2];
      }, part);
      await page.mouse.click(...at);
    },
    route: async (to, text) => {
      await page.evaluate((p) => window.next.router.push(p), to);
      const ok = await until(() => page.url().endsWith(to) && page.evaluate((s) => document.body.innerText.includes(s), text), 10_000);
      if (!ok) check(false, `${to} opened`);
    },
    /** Download the album, or only its last song, and wait for the bytes. */
    async download(lastOnly) {
      if (lastOnly) await page.evaluate(() => [...document.querySelectorAll('button[aria-label="Show track actions"]')].at(-1)?.click());
      await sleep(500);
      await page.evaluate((last) => {
        const all = [...document.querySelectorAll('button[aria-label="Download for offline"]')].filter((e) => e.offsetParent);
        (last ? all.at(-1) : all[0])?.click();
      }, lastOnly);
      const count = lastOnly ? 1 : SONGS[name].length;
      const ok = await until(() => page.evaluate(() => new Promise((resolve) => {
        const open = indexedDB.open('StableKraftDownloadsDB');
        open.onsuccess = () => {
          const db = open.result;
          if (!db.objectStoreNames.contains('downloads')) { db.close(); return resolve(0); }
          const req = db.transaction('downloads').objectStore('downloads').getAll();
          req.onsuccess = () => { db.close(); resolve(req.result.length); };
        };
        open.onerror = () => resolve(0);
      })).then((n) => n === count), 20_000, 500);
      check(ok, `${count} song(s) downloaded`);
    },
    async shot(what, at = size) {
      const [wide, client] = await page.evaluate(() => [document.documentElement.scrollWidth, document.documentElement.clientWidth]);
      check(wide <= client, `${what}: no sideways scroll at ${at} size (${wide} / ${client})`);
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: path.join(SHOTS, `${what}-${at}.png`) });
    },
    async fullscreen(what) {
      await page.evaluate(() => [...document.querySelectorAll('.cursor-pointer img')].filter((e) => e.offsetParent).at(-1)?.click());
      const ok = await until(() => page.evaluate(() => !!document.querySelector('button[aria-label*="lose" i], button[aria-label*="inimi" i]')), 3_000);
      await sleep(600);
      const line = (await t.now()).line;
      check(ok && line === WAITING, 'the full player says it too', line);
      await t.shot(what);
      await page.keyboard.press('Escape');
      await until(() => page.evaluate(() => !!document.querySelector('.h-full.bg-orange-500.rounded-full')), 3_000);
    },
  };
  // Shuffle takes the whole catalog; a lane may use only the songs behind its own connection.
  if (name === 'shuffle' || name === 'radio') {
    await page.evaluateOnNewDocument((title) => {
      const real = window.fetch;
      window.fetch = async (...args) => {
        const res = await real(...args);
        if (!String(args[0]?.url || args[0]).includes('/api/albums')) return res;
        const body = await res.clone().json().catch(() => null);
        if (!Array.isArray(body?.albums)) return res;
        return Response.json({ ...body, albums: body.albums.filter((a) => a.title === title) });
      };
    }, `Signal ${name}`);
  }
  await page.goto(`${app}/album/signal-${name}`, { waitUntil: 'load', timeout: 60_000 });
  await until(() => page.evaluate((s) => document.body.innerText.includes(s), `Song 1 of ${name}`), 20_000);
  const worker = await until(() => page.evaluate(() => navigator.serviceWorker?.ready.then((r) => !!r.active)), 10_000);
  check(worker, 'the service worker runs, as in the installed app');
  await sleep(1_000);
  t.loadedAt = await page.evaluate(() => window.__loadedAt);
  return {
    name, size,
    async go() {
      try { await lanes[name](t); } catch (e) { check(false, `aborted: ${e?.stack || e}`); }
      check(outside.length === 0, `no request left this machine (${outside.length})`, outside.slice(0, 3));
      console.log(`\n${name} (${size}, ${Math.round((Date.now() - started) / 1000)} s)\n${out.join('\n')}`);
      signal.set('cut');
      await context.close();
    },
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

  const wanted = (process.env.E2E_LANES || Object.keys(lanes).join(',')).split(',');
  const db = new PrismaClient({ datasourceUrl: DB_URL });
  for (const [i, name] of Object.keys(lanes).entries()) {
    const id = `signal-${name}`;
    await db.feed.create({
      data: { id, title: `Signal ${name}`, artist: 'Probe Band', type: 'album', medium: 'music', guid: id, originalUrl: `https://feeds.example.com/${id}.xml`, status: 'active', v4vValue: value, lastFetched: new Date(), updatedAt: new Date() },
    });
    await db.track.createMany({
      data: SONGS[name].map((len, n) => ({
        id: `${id}-${n + 1}`, guid: `${id}-${n + 1}`, title: `Song ${n + 1} of ${name}`, artist: 'Probe Band', album: `Signal ${name}`, feedId: id,
        audioUrl: `https://127.0.0.1:${PORT + 15 + i}/${name}/${n + 1}-${len}.wav`, duration: typeof len === 'number' ? len : 30, trackOrder: n + 1, v4vValue: value, updatedAt: new Date(),
        ...((name === 'restart' || (name === 'back' && n === 0)) && { valueTimeSplits: [{ startTime: 0, duration: 5, remotePercentage: 0 }, { startTime: 5, duration: 55, remotePercentage: 0 }] }),
      })),
    });
  }
  await db.$disconnect();

  // --- songs and app ---------------------------------------------------------------
  const [key, cert] = [path.join(SCRATCH, 'key.pem'), path.join(SCRATCH, 'cert.pem')];
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const media = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveSong);
  await new Promise((r) => media.listen(MEDIA_PORT, '127.0.0.1', r));
  cleanups.push(['stop song server', () => { media.close(); media.closeAllConnections(); }]);

  if (await fetch(`http://127.0.0.1:${PORT}`).then(() => true, () => false)) throw new Error(`port ${PORT} is in use`);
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
  await until(() => fetch(`http://127.0.0.1:${PORT}/api/version`).then((r) => r.ok, () => false), 30_000);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  // --- browser ----------------------------------------------------------------------
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [
      '--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required',
      '--ignore-certificate-errors', // the song server's certificate is self-signed; this browser is the test's own
      `--user-data-dir=${PROFILE}`, '--no-first-run',
    ],
  });
  cleanups.push(['close Chrome', async () => { await browser.close(); await sleep(500); fs.rmSync(PROFILE, { recursive: true, force: true }); }]);
  // Two pages open at a time (the slow part for the processor); each lane starts when its page is there.
  // The longest start first: these wait for sound, which plays in real time.
  const longest = ['restart', 'shuffle', 'once', 'pending', 'other', 'long'];
  const place = (name) => (longest.indexOf(name) + 1 || longest.length + 1);
  const todo = [...Object.keys(lanes).entries()].filter(([, name]) => wanted.includes(name)).sort((a, b) => place(a[1]) - place(b[1]));
  const running = [];
  await Promise.all([0, 1].map(async () => {
    for (let next; (next = todo.shift()); ) running.push((await openLane(browser, next[1], next[0])).go());
  }));
  await Promise.all(running);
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
