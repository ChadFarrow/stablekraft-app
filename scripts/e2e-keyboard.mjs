/**
 * npm run e2e:keyboard
 *
 * The app without a mouse and without a screen, in a real browser: what a keyboard reaches, what a
 * screen reader is told, and what a person with weak sight can read (accessibility audit,
 * 2026-12-26). Every check that names an audit line failed on main before that change.
 *
 *   task     (desktop) one whole task, keys only: choose an album, play its second track, seek, open
 *                      and close the full player
 *   held     (desktop) a key held down on the seek bar ends one song at most, so it pays at most once; and
 *                      after a mouse click on a button Space and the arrows are still the page's
 *   phone    (phone)   the album page as a phone draws it; pinch zoom; the text size in fields
 *   players  (desktop) the seek bars of /radio and /library, by key and by mouse
 *   wallet   (desktop) the wallet picker takes the focus, keeps it and gives it back
 *   dialogs  (desktop) three more pop-ups do the same: Fund Wallet, Delete Local Favorites, the battery hint
 *   names    (both)    every control on nine pages has a name; landmarks, headings, the current track
 *   colors   (both)    text on teal, also under the pointer; the borders of the search fields; the text of
 *                      /library, over the brightest wallpaper there could be
 *   share    (both)    Share covers nothing: no control floats over six pages, the menu copies the link, and
 *                      in the player bar of a computer it has its own place. The hint of the home search field is whole
 *
 * Auto boost is on with a stub wallet that counts: a seek by key pays nothing, as by mouse.
 *
 * Everything is on loopback: a throwaway database, the server, the songs over TLS. It runs the
 * standalone server of a PRODUCTION build:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * or, with E2E_DEV=1, `next dev`. E2E_LANES=task,names runs only those. E2E_HOLD=1 runs
 * no lane and keeps the server up, to look at it by hand, until Ctrl-C.
 *
 * Needs: a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none
 * answers), Chrome (CHROME_PATH), openssl, and the ports E2E_PORT (4060) and E2E_PORT + 1.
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
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-keyboard-'));
const require = createRequire(path.join(ROOT, 'package.json'));
const puppeteer = require('puppeteer-core');
const { PrismaClient } = require('@prisma/client');

const PORT = Number(process.env.E2E_PORT || 4060);
const DB = `sk_keyboard_e2e_${PORT}`; // so two builds can run side by side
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
const DEV = process.env.E2E_DEV === '1';
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const PROFILE = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-keyboard-${PORT}`);
const PHONE = { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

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

// --- songs: silence, 8 kHz mono, so a whole song is one small answer -----------------------------
const SECONDS = 180;
const RATE = 16000;
const WAV = (() => {
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + RATE * SECONDS, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22); h.writeUInt32LE(8000, 24); h.writeUInt32LE(RATE, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34);
  h.write('data', 36); h.writeUInt32LE(RATE * SECONDS, 40);
  return Buffer.concat([h, Buffer.alloc(RATE * SECONDS)]);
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

const SESSION = 'e2e-keyboard-session';
const NODE = `03${'a1'.repeat(32)}`;
const value = { type: 'lightning', method: 'keysend', recipients: [{ name: 'Probe Band', type: 'node', address: NODE, split: 100 }] };
const songUrl = (n) => `https://127.0.0.1:${MEDIA_PORT}/song-${n}.wav`;
const PLAYLIST = (() => {
  const tracks = [1, 2, 3, 4].map((n) => ({
    id: `list-${n}`, title: `List song ${n}`, artist: 'Probe Band', audioUrl: songUrl(n), url: songUrl(n), duration: SECONDS,
    image: '/placeholder-album.jpg', publishedAt: '2026-01-01T00:00:00.000Z', feedTitle: 'Keys Album', guid: `list-${n}`,
  }));
  const episodes = [0, 1].map((e) => ({ id: `ep-${e}`, title: `Episode ${e + 1}`, trackCount: 2, tracks: tracks.slice(e * 2, e * 2 + 2), index: e }));
  return { success: true, albums: [{ id: 'mmm', title: 'Probe list', artist: 'Various', coverArt: '/placeholder-album.jpg', tracks, episodes, hasEpisodeMarkers: true }] };
})();

// Runs in the page before its own scripts.
function seed({ session, playlist, wallet }) {
  localStorage.setItem('favorites-session-id', session);
  if (wallet) {
    // Auto boost on, and a wallet that only counts.
    localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: true, autoBoostAmount: 100 }));
    localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
    const pay = async () => { window.__paid.push(Math.max(...[...document.querySelectorAll('audio')].map((e) => e.currentTime))); return { preimage: 'aa'.repeat(32) }; };
    window.webln = {
      enabled: true, enable: async () => {}, isEnabled: async () => true,
      getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
      getBalance: async () => ({ balance: 1000000 }), keysend: pay, sendPayment: pay,
    };
  }
  window.__paid = [];
  // The playlist route reads a feed on the internet, so its answer is made here.
  const real = window.fetch;
  window.fetch = (...args) => (/\/api\/playlist\/mmm/.test(String(args[0]?.url || args[0])) ? Promise.resolve(Response.json(playlist)) : real(...args));
  // What a screen reader is told: each text that comes into a live region.
  window.__said = [];
  const LIVE = '[aria-live]:not([aria-live="off"]), [role="status"], [role="alert"], [role="log"]';
  const start = () => new MutationObserver((list) => {
    for (const m of list) {
      const at = m.target.nodeType === 1 ? m.target : m.target.parentElement;
      if (!at?.closest(LIVE)) continue;
      const text = m.type === 'characterData' ? m.target.data : [...m.addedNodes].map((n) => n.textContent).join('');
      if (text.trim()) window.__said.push(text.trim());
    }
  }).observe(document, { childList: true, subtree: true, characterData: true });
  start();
  // No animation between two states, so a color is read when it is final. (After the page's own CSS.)
  document.addEventListener('DOMContentLoaded', () => {
    const s = document.createElement('style');
    s.textContent = '*,*::before,*::after{transition:none!important}';
    document.head.append(s);
  });
}

// Runs in the page: contrast of a color pair, and the text on teal with its ratio.
function readColors(selector, ground = [17, 24, 39]) {
  const rgb = (c) => { const m = c.match(/[\d.]+/g).map(Number); return { c: m.slice(0, 3), a: m[3] ?? 1 }; };
  const lum = (c) => { const [r, g, b] = c.map((v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const over = (top, under) => top.c.map((v, i) => v * top.a + under[i] * (1 - top.a));
  const behind = (el) => {
    const layers = [];
    for (let e = el; e; e = e.parentElement) { const b = rgb(getComputedStyle(e).backgroundColor); if (b.a) layers.push(b); if (b.a === 1) break; }
    return layers.reverse().reduce((under, l) => over(l, under), ground);
  };
  return [...document.querySelectorAll(selector)].filter((e) => e.offsetParent || getComputedStyle(e).position === 'fixed').map((e) => {
    const s = getComputedStyle(e);
    const bg = behind(e);
    return {
      what: (e.getAttribute('aria-label') || e.textContent.trim() || e.placeholder || e.tagName).slice(0, 40), bg: bg.map(Math.round),
      text: ratio(over(rgb(s.color), bg), bg), border: ratio(over(rgb(s.borderTopColor), behind(e.parentElement)), behind(e.parentElement)),
    };
  });
}

// /music-tracks shows a fixed list of one show: these are its covers. They reach nothing here (`--host-resolver-rules`).
const SHOW_LIST_COVERS = /^https:\/\/(d12wklypp119aj\.cloudfront\.net\/image|www\.doerfelverse\.com\/art|files\.heycitizen\.xyz\/Songs)\/.+\.(jpe?g|png)$/;

const PAGES = {
  '/': 'Keys Album', '/album/keys-album': 'Song 2', '/favorites': 'Keys Album', '/playlist/mmm': 'List song 2', '/radio': '' /* only a button */,
  '/library': 'Song 2', '/search?q=Keys': 'Keys Album', '/settings': 'Settings', '/about': 'About Project StableKraft',
};

const lanes = {
  async task(t) {
    const { page, check } = t;
    await t.open('/', 'Keys Album');
    check(await t.tabTo((e) => e.matches('a[href*="/album/"]') && /Keys Album/.test(e.getAttribute('aria-label') || e.textContent)), 'Tab reaches the album');
    await page.keyboard.press('Enter');
    check(await until(() => t.sees('Song 2'), 20_000), 'Enter opens it');

    // Line 3
    const onTrack = await t.tabTo((e) => e.matches('button') && /^Play Song 2$/.test(e.getAttribute('aria-label') || ''));
    check(onTrack, '3: Tab reaches a button with the name "Play Song 2"', await t.focused());
    const seen = await page.evaluate(() => { let o = 1; for (let e = document.activeElement; e; e = e.parentElement) o *= Number(getComputedStyle(e).opacity); return o; });
    check(onTrack && seen > 0.9, '3: and it shows while it has the focus', seen);
    if (onTrack) await page.keyboard.press('Enter');
    else await page.evaluate(() => [...document.querySelectorAll('p.font-medium')].find((e) => e.offsetParent && e.textContent.trim().startsWith('Song 2'))?.click());
    check(await until(async () => (await t.audio()).playing, 15_000), 'the second track plays', await t.audio());

    // Line 9
    await sleep(4_000);
    const said = (await page.evaluate(() => window.__said)).filter((s) => /Song 2/.test(s));
    check(said.length === 1 && /^Now playing: Song 2, Probe Band$/.test(said[0]), '9: the new track is said once, and not again while it plays', said);
    const marked = await page.evaluate(() => [...document.querySelectorAll('[aria-current="true"]')].filter((e) => e.offsetParent).map((e) => e.getAttribute('aria-label')));
    check(marked.length === 1 && /Song 2/.test(marked[0]), '9: one element is the current track', marked);

    // Line 1: song 2 has a time split from 20 s; a jump into or out of a split pays nothing.
    const bar = await t.slider();
    check(bar?.name === 'Seek' && /^0:\d\d of 3:00$/.test(bar.value), '1: the bar has a slider with a name and a spoken time', bar);
    check(await t.tabTo((e) => e.matches('input[type="range"], [role="slider"]')), '1: Tab reaches it', await t.focused());
    const ring = await t.ring();
    check(ring.wide >= 2 && ring.ratio >= 3, '1: and a ring of 3:1 shows it', ring);
    // Each key moves by 5 s. A key that lands just before 20 s lets the song play over the end of the first
    // part, and that part is then paid, as it must be. So start where no key lands near it.
    check(await until(async () => { const { t: at } = await t.audio(); return at % 5 > 0.5 && at % 5 < 2; }, 10_000), 'the clock is clear of the end of the first part');
    const from = (await t.audio()).t;
    for (let i = 0; i < 4; i++) await page.keyboard.press('ArrowRight');
    await sleep(700);
    const on = await t.audio();
    check(on.t > from + 19 && on.t < from + 26 && on.song === 'Song 2', '1: four Right keys go on by 20 s in the same song', { from, on });
    await page.keyboard.press('ArrowLeft');
    await sleep(500);
    const back = await t.audio();
    check(back.t < on.t - 3 && back.t > on.t - 6, '1: a Left key goes back by 5 s', { on, back });
    await page.keyboard.press('Home');
    await sleep(500);
    check((await t.audio()).t < 2, '1: Home goes to the start', await t.audio());
    await t.mouseSeek(0.5);
    const mid = await t.audio();
    check(Math.abs(mid.t - 90) < 5, 'the mouse still seeks', mid);
    // A person with a mouse: no control has the focus, and the click on the bar gives it none.
    await page.evaluate(() => document.activeElement.blur());
    await t.mouseSeek(0.4);
    check((await t.focused()).tag === 'BODY', 'a mouse seek takes no focus', await t.focused());
    await page.keyboard.press('Space');
    await sleep(400);
    check(!(await t.audio()).playing, 'and after a mouse seek Space still pauses');
    await page.keyboard.press('Space');
    await sleep(400);
    check((await t.audio()).playing && (await t.paid()) === 0, 'no seek paid anything', await page.evaluate(() => ({ paidAt: window.__paid })));

    // Line 4
    const repeat = await t.tabTo((e) => e.matches('button') && /repeat/i.test(e.getAttribute('aria-label') || e.title || ''));
    const label = () => page.evaluate(() => document.activeElement.getAttribute('aria-label') || document.activeElement.title);
    const was = await label();
    await page.keyboard.press('Space');
    await sleep(400);
    check(repeat && (await label()) !== was && (await t.audio()).playing, '4: Space on a focused button presses that button, and does not pause', { was, now: await label(), ...(await t.audio()) });
    await page.keyboard.press('ArrowRight');
    await sleep(700);
    check((await t.audio()).song === 'Song 2', '4: an arrow on a focused button does not change the song', await t.audio());

    // Line 5
    const opener = await t.tabTo((e) => e.matches('button') && /full player/i.test(e.getAttribute('aria-label') || ''));
    check(opener, '5: Tab reaches a button that opens the full player', await t.focused());
    if (opener) await page.keyboard.press('Enter');
    else await page.evaluate(() => [...document.querySelectorAll('.cursor-pointer img')].filter((e) => e.offsetParent).at(-1)?.click());
    const inside = () => page.evaluate(() => !!document.activeElement.closest('[role="dialog"][aria-label="Now playing"]'));
    check(await until(inside, 3_000), 'the full player has the focus');
    check(await t.tabTo((e) => e.matches('[role="dialog"] input[type="range"], [role="dialog"] [role="slider"]')), '1: Tab reaches its slider');
    const before = (await t.audio()).t;
    await page.keyboard.press('ArrowRight');
    await sleep(500);
    check((await t.audio()).t > before + 4, '1: and the Right key seeks there');
    await page.keyboard.press('Escape');
    check(await until(() => page.evaluate(() => !document.querySelector('[role="dialog"][aria-label="Now playing"]')), 3_000), 'Escape closes it');
    await sleep(400);
    check(/full player/i.test((await t.focused()).name || ''), '5: and the focus is back on the button that opened it', await t.focused());
    check((await page.evaluate(() => window.__said)).filter((s) => /Song 2/.test(s)).length === 1, '9: the full player does not say the song again');
    check((await t.paid()) === 0, 'and nothing was paid');
  },

  /** Songs 3 and 1 have no time splits, so their end is an auto boost. */
  async held(t) {
    const { page, check } = t;
    await t.open('/album/keys-album', 'Song 2');
    await t.tabTo((e) => e.matches('button') && /^Play Song 2$/.test(e.getAttribute('aria-label') || ''));
    await page.keyboard.press('Enter');
    check(await until(async () => (await t.audio()).playing, 15_000), 'song 2 plays', await t.audio());

    // Repeat, by mouse: the focus stays on it.
    const repeat = await page.evaluateHandle(() => [...document.querySelectorAll('button')].find((e) => e.offsetParent && /repeat/i.test(e.getAttribute('aria-label') || e.title || '')));
    const label = () => repeat.evaluate((e) => e.getAttribute('aria-label') || e.title);
    await repeat.click();
    await sleep(300);
    const was = await label();
    check(await repeat.evaluate((e) => document.activeElement === e), 'a mouse click leaves the focus on the button', await t.focused());
    await page.keyboard.press('Space');
    await sleep(400);
    check(!(await t.audio()).playing && (await label()) === was, 'Space after a mouse click pauses, and does not press the button again', { was, now: await label(), ...(await t.audio()) });
    await page.keyboard.press('Space');
    await sleep(400);
    await page.keyboard.press('ArrowRight');
    check(await until(async () => { const a = await t.audio(); return a.song === 'Song 3' && a.playing; }, 8_000), 'and the Right key goes to the next song', await t.audio());

    // As a keyboard does it: one keydown, then repeats, then one keyup.
    const hold = async (key, ms) => { for (const end = Date.now() + ms; Date.now() < end; ) { await page.keyboard.down(key); await sleep(40); } };
    const isNext = async (song) => { const a = await t.audio(); return a.playing && a.song !== song; };
    check(await t.tabTo((e) => e.matches('input[type="range"]')), 'Tab reaches the slider');
    await sleep(1_000);
    await hold('ArrowRight', 3_500);
    const near = await t.audio();
    check(near.song === 'Song 3' && near.t > 165 && (await t.paid()) === 0, 'a held Right key goes forward and stops short of the end', near);
    await hold('ArrowRight', 12_000);
    const next = await t.audio();
    check(next.song !== 'Song 3' && next.t < 12, 'the song ends by itself, and the key that is still down does not move the next one', next);
    check((await t.paid()) === 1, 'one end, one auto boost', await t.paid());
    await page.keyboard.up('ArrowRight');
    await page.keyboard.press('ArrowRight');
    await sleep(500);
    check((await t.audio()).t > next.t + 4, 'a fresh press moves again', await t.audio());
    await hold('End', 5_000);
    await page.keyboard.up('End');
    const last = await t.audio();
    check(last.song !== next.song && last.t < 8, 'a held End key ends one song, not the next', { next, last });
    check((await t.paid()) === 2, 'and that is one auto boost more', await t.paid());
    // With Ctrl the browser moves its own range, and that comes in by another way.
    await page.keyboard.press('ArrowLeft');
    for (let i = 0; i < 32; i++) await page.keyboard.press('ArrowRight');
    await sleep(500);
    const late = await t.audio();
    await page.keyboard.down('Control');
    await hold('ArrowRight', 3_000);
    await until(() => isNext(late.song), 25_000);
    await hold('ArrowRight', 2_000);
    await page.keyboard.up('ArrowRight');
    await page.keyboard.up('Control');
    const after = await t.audio();
    check(late.t > 150 && after.song !== late.song && after.t < 8, 'a held Ctrl and Right key ends one song too, and does not move the next', { late, after });
  },

  /** Line 2, with no wallet: from the menu, and from a Boost button. */
  async wallet(t) {
    const { page, check } = t;
    await t.open('/album/keys-album', 'Song 2');
    const picker = '[aria-label="Connect a Lightning wallet"]';
    const isOpen = () => page.evaluate((s) => !!document.querySelector(s), picker);
    const inside = () => page.evaluate((s) => !!document.activeElement.closest(s), picker);
    const ways = {
      'the menu': async () => {
        await t.tabTo((e) => e.title === 'User Menu');
        await page.keyboard.press('Enter');
        await sleep(400);
        return t.tabTo((e) => /Connect Lightning Wallet/.test(e.textContent) && e.matches('button'));
      },
      'a Boost button': () => t.tabTo((e) => e.matches('button') && /boost/i.test(`${e.getAttribute('aria-label')} ${e.textContent}`)),
    };
    for (const [way, reach] of Object.entries(ways)) {
      check(await reach(), `Tab reaches ${way}`, await t.focused());
      // The menu closes first, so its own button is what the picker gives the focus back to.
      const opener = way === 'the menu' ? { tag: 'BUTTON', name: 'User Menu' } : await t.focused();
      await page.keyboard.press('Enter');
      check(await until(isOpen, 8_000), `the wallet picker opens from ${way}`);
      await sleep(400);
      check(await inside(), '2: it takes the focus', await t.focused());
      let left = 0;
      for (let i = 0; i < 15; i++) { await page.keyboard.press('Tab'); if (!(await inside())) left++; }
      check(left === 0, '2: Tab stays in it', left);
      await page.keyboard.press('Escape');
      check(await until(async () => !(await isOpen()), 2_000), 'Escape closes it');
      await sleep(400);
      check(JSON.stringify(await t.focused()) === JSON.stringify(opener), '2: and the focus is back on what opened it', { opener, now: await t.focused() });
      await page.keyboard.press('Escape');
      await sleep(300);
    }
    // Closed from its second view, it opens at the first one again.
    await ways['a Boost button']();
    const opener = await t.focused();
    await page.keyboard.press('Enter');
    await until(isOpen, 8_000);
    await sleep(400);
    check(await t.tabTo((e) => e.matches('button') && /^Nostr Wallet Connect/.test(e.textContent.trim()), 20), 'Tab reaches "Nostr Wallet Connect"');
    await page.keyboard.press('Enter');
    check(await until(() => page.evaluate(() => document.activeElement.id === 'nwc-uri'), 2_000), 'its field takes the focus', await t.focused());
    for (const time of ['first', 'second']) {
      await page.keyboard.press('Escape');
      await until(async () => !(await isOpen()), 2_000);
      await sleep(400);
      check(JSON.stringify(await t.focused()) === JSON.stringify(opener), `2: the focus is back after the ${time} close`, { opener, now: await t.focused() });
      if (time === 'second') break;
      await page.keyboard.press('Enter');
      await until(isOpen, 8_000);
      await sleep(400);
      check(await inside(), '2: opened again, it has the focus', await t.focused());
    }
  },

  /** Line 2, "look for more pop-ups": three that need no sign-in. Nothing in them is confirmed. */
  async dialogs(t) {
    const { page, check } = t;
    const mark = () => page.evaluate(() => { window.__opener = document.activeElement; });
    const press = async (is) => { const ok = await t.tabTo(is); await mark(); if (ok) await page.keyboard.press('Enter'); return ok; };
    const all = [
      ['Fund Wallet', '/album/keys-album', 'Song 2', async () => {
        await press((e) => e.title === 'User Menu');
        await until(() => t.sees('Fund Wallet'), 8_000);
        return press((e) => e.matches('button') && /^Fund Wallet$/.test(e.textContent.trim()));
      }],
      ['Delete Local Favorites', '/settings', '1 albums, 1 tracks', () => press((e) => e.matches('button') && /^Delete Local Favorites$/.test(e.textContent.trim()))],
      ['the battery hint', '/', 'Keys Album', async () => {
        const ok = await t.tabTo((e) => e.matches('input[type="text"], input[type="search"]'));
        await mark();
        await page.evaluate(() => window.dispatchEvent(new CustomEvent('android-battery-hint'))); // as AudioContext does
        return ok;
      }],
    ];
    for (const [what, at, text, open] of all) {
      await t.open(at, text);
      const count = () => page.evaluate(() => document.querySelectorAll('[aria-modal="true"]').length);
      check(await open(), `Tab reaches what opens ${what}`, await t.focused());
      const opener = await page.evaluateHandle(() => window.__opener);
      const there = await until(() => page.evaluate(() => { const d = document.activeElement.closest('[aria-modal="true"]'); return !!d && (!!d.getAttribute('aria-label') || !!document.getElementById(d.getAttribute('aria-labelledby'))) && !d.contains(window.__opener); }), 4_000);
      check(there, `2: ${what} takes the focus and has a name`, await t.focused());
      const open_ = await count();
      let left = 0;
      for (let i = 0; i < 12; i++) { await page.keyboard.press('Tab'); if (await page.evaluate(() => { const d = document.activeElement.closest('[aria-modal="true"]'); return !d || d.contains(window.__opener); })) left++; }
      check(there && left === 0, '2: Tab stays in it', left);
      await page.keyboard.press('Escape');
      check(await until(async () => (await count()) === open_ - 1, 2_000), '2: Escape closes it, and only it', { before: open_, after: await count() });
      await sleep(300);
      check(await page.evaluate((o) => document.activeElement === o, opener), '2: and the focus is back on what opened it', await t.focused());
    }
    check((await t.paid()) === 0, 'and nothing was paid');
  },

  async phone(t) {
    const { page, check } = t;
    for (const at of ['/', '/radio']) {
      await t.open(at, PAGES[at]);
      const meta = await page.evaluate(() => document.querySelector('meta[name="viewport"]').content);
      check(!/maximum-scale|user-scalable\s*=\s*(no|0)/.test(meta), `6: ${at} can be zoomed with two fingers`, meta);
    }
    for (const at of ['/', '/favorites', '/playlist/mmm', '/library']) {
      await t.open(at, PAGES[at]);
      // An iPhone zooms into a field with smaller text, which maximum-scale used to stop.
      const small = await page.evaluate(() => [...document.querySelectorAll('select, textarea, input:not([type="range"]):not([type="checkbox"]):not([type="radio"])')]
        .filter((e) => e.offsetParent && parseFloat(getComputedStyle(e).fontSize) < 16).map((e) => e.outerHTML.slice(0, 120)));
      check(small.length === 0, `the text in the fields of ${at} is 16 px or more`, small);
    }
    await t.open('/', 'Keys Album');
    const cut = await page.evaluate(() => [...document.querySelectorAll('button, select, a')].filter((e) => e.getClientRects().length && e.getBoundingClientRect().right > innerWidth + 1).map((e) => e.getAttribute('aria-label')));
    check(cut.length === 0, 'and that text pushes no control off the screen', cut);
    await t.open('/album/keys-album', 'Song 2');
    const onTrack = await t.tabTo((e) => e.matches('button') && /^Play Song 2$/.test(e.getAttribute('aria-label') || ''));
    check(onTrack, '3: a track row on a phone has a button too', await t.focused());
    await page.keyboard.press('Enter');
    check(await until(async () => (await t.audio()).playing, 15_000), 'and it plays the track', await t.audio());
    await sleep(500);
    check((await page.evaluate(() => [...document.querySelectorAll('[data-current-mark]')].filter((e) => e.getClientRects().length).length)) >= 1, '11: the current track has a mark, not only a shade');
  },

  async players(t) {
    const { page, check } = t;
    const drive = async (what) => {
      check(await until(async () => (await t.audio()).playing, 15_000), `${what} plays`, await t.audio());
      const bar = await t.slider();
      check(bar?.name === 'Seek' && / of 3:00$/.test(bar.value), `1: ${what} has a slider with a name and a spoken time`, bar);
      check(await t.tabTo((e) => e.matches('input[type="range"], [role="slider"]')), `1: Tab reaches it`);
      const ring = await t.ring();
      // A dark picture lies behind both pages, which no computed color shows: the ring must be light.
      check(ring.wide >= 2 && ring.color.match(/\d+/g).slice(0, 3).every((v) => v > 200), '1: and a light ring shows it', ring);
      const { t: from } = await t.audio();
      await page.keyboard.press('ArrowRight');
      await page.keyboard.press('ArrowRight');
      await sleep(600);
      const { t: to } = await t.audio();
      check(to > from + 9 && to < from + 15, '1: two Right keys go on by 10 s', { from, to });
      await t.mouseSeek(0.25);
      check(Math.abs((await t.audio()).t - 45) < 5, 'and the mouse seeks', await t.audio());
    };
    await t.open('/radio', PAGES['/radio']);
    await sleep(1_500); // it fetches its songs
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /radio/i.test(b.getAttribute('aria-label') || ''))?.click());
    await drive('the radio');
    check((await page.evaluate(() => window.__said)).filter((s) => /^Now playing: /.test(s)).length === 1, '9: the radio says its song once');
    await t.open('/library', 'Song 2');
    await page.evaluate(() => {
      let e = [...document.querySelectorAll('h2, h3, h4, p')].find((x) => x.offsetParent && x.textContent.trim() === 'Song 2');
      while (e && !e.querySelector('button')) e = e.parentElement;
      e?.querySelector('button').click();
    });
    await drive('the library');
  },

  async names(t) {
    const { page, check } = t;
    for (const [at, text] of Object.entries(PAGES)) {
      await t.open(at, text);
      await sleep(500);
      const tree = await t.tree();
      const nameless = tree.filter((n) => ['button', 'link', 'combobox', 'textbox', 'searchbox', 'slider', 'spinbutton', 'checkbox', 'switch'].includes(n.role) && !n.name);
      check(nameless.length === 0, `3, 8: every control on ${at} has a name (${t.size})`, nameless.length);
      const main = tree.filter((n) => n.role === 'main').length;
      const h1 = await page.evaluate(() => [...document.querySelectorAll('h1')].filter((e) => e.getClientRects().length).length);
      check(main === 1 && h1 === 1, `12, 14: ${at} has one main part and one h1`, { main, h1 });
    }
    await t.open('/', 'Keys Album');
    const card = await page.evaluate(() => { const a = [...document.querySelectorAll('a[href*="/album/"]')].find((e) => /Keys Album/.test(e.textContent)); return { name: a.getAttribute('aria-label'), words: [...a.querySelectorAll('h3, h3 ~ p')].map((e) => e.textContent.trim()) }; });
    check(card.name.startsWith(card.words[0]) && card.words.every((w) => card.name.includes(w)), '15: the name of a card starts with the words on it', card);
    // Line 10
    await page.emulateMediaFeatures([{ name: 'prefers-reduced-motion', value: 'reduce' }]);
    const pulse = await page.evaluate(() => { const d = document.createElement('div'); d.className = 'animate-pulse'; document.body.append(d); const s = getComputedStyle(d); return s.animationName === 'none' ? 0 : s.animationIterationCount; });
    check(pulse !== 'infinite', '10: with "reduce motion" nothing pulses without an end', pulse);
  },

  async colors(t) {
    const { page, check } = t;
    const TEAL = '[class*="bg-stablekraft-teal"], [class*="bg-teal-"], .btn-primary';
    for (const [at, text] of Object.entries(PAGES)) {
      await t.open(at, text);
      const solid = (list) => list.filter((e) => e.bg[1] > e.bg[0] + 60); // teal itself, no tint of it
      const all = solid(await page.evaluate(readColors, TEAL));
      const bad = all.filter((e) => e.text < 4.5);
      check(bad.length === 0, `7: text on teal on ${at} (${t.size}, ${all.length} places)`, bad);
      if (t.size === 'phone') continue;
      const handles = await page.$$(TEAL);
      const dim = [];
      for (const h of handles.slice(0, 12)) {
        if (!(await h.isVisible())) continue;
        await h.hover().catch(() => {});
        const [now] = await h.evaluate((e, fn) => { e.setAttribute('data-probe', ''); const r = new Function(`return ${fn}`)()('[data-probe]'); e.removeAttribute('data-probe'); return r; }, readColors.toString());
        if (now && now.text < 4.5) dim.push(now);
      }
      check(dim.length === 0, `7: also under the pointer on ${at}`, dim);
    }
    // A picture lies behind /library, which no computed color shows. So count with the brightest one: white.
    await t.open('/library', 'Song 2');
    const words = await page.evaluate(readColors, 'main h1, main h2, main p, main span', [255, 255, 255]);
    check(words.length > 10 && words.every((e) => e.text >= 4.5), `the text of /library is 4.5:1 or more over any picture (${t.size}, ${words.length} places)`, words.filter((e) => e.text < 4.5).slice(0, 4));
    for (const at of ['/', '/playlist/mmm']) {
      await t.open(at, PAGES[at]);
      const faint = (await page.evaluate(readColors, 'input[type="text"], input[type="search"]')).filter((e) => e.border < 3);
      check(faint.length === 0, `13: the border of the search field on ${at} is 3:1 or more`, faint);
    }
  },

  async share(t) {
    const { page, check } = t;
    // A control that stays in place while the page moves below it. (A whole page can be fixed too: that covers nothing.)
    const floating = () => page.evaluate(() => [...document.querySelectorAll('button, a[href]')].filter((e) => {
      if (!e.getClientRects().length || e.closest('[aria-label="Player"]')) return false;
      for (let p = e; p; p = p.parentElement) {
        if (getComputedStyle(p).position === 'fixed') { const r = p.getBoundingClientRect(); return r.width * r.height < (innerWidth * innerHeight) / 4; }
      }
      return false;
    }).map((e) => e.getAttribute('aria-label') || e.title || e.textContent.trim()));
    for (const at of ['/', '/about', '/settings', '/favorites', '/playlist/mmm', '/publisher/probe-band']) {
      await t.open(at, PAGES[at] ?? 'Probe Band');
      const over = (await floating()).filter((name) => name !== 'User Menu');
      check(over.length === 0, `no button floats over ${at} (${t.size})`, over);
    }
    check(await page.evaluate(() => [...document.querySelectorAll('button')].some((e) => e.textContent.trim() === 'Share' && e.getClientRects().length)), '/publisher has Share in its header');

    await t.open('/about', PAGES['/about']);
    await page.evaluate(() => { window.__copied = []; navigator.clipboard.writeText = async (text) => { window.__copied.push(text); }; });
    await page.click('button[title="User Menu"]');
    await page.evaluate(() => [...document.querySelectorAll('#sk-user-menu button')].find((e) => e.textContent.trim() === 'Copy page link')?.click());
    check(await until(() => t.sees('Link copied!'), 3000), 'the menu copies the link of the page, and says so');
    check((await page.evaluate(() => window.__copied.join())) === `${APP}/about`, 'the link is the one of the page', await page.evaluate(() => window.__copied));
    check(!(await page.$('#sk-user-menu')), 'and the menu closes');
    if (t.size === 'phone') return;

    await t.open('/', PAGES['/']);
    const hint = await page.evaluate(() => {
      const field = [...document.querySelectorAll('input[aria-label="Search"]')].find((e) => e.offsetParent);
      const s = getComputedStyle(field);
      const pen = Object.assign(document.createElement('canvas').getContext('2d'), { font: s.font });
      return { text: Math.ceil(pen.measureText(field.placeholder).width), room: ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((w, side) => w - parseFloat(s[side]), field.offsetWidth) };
    });
    check(hint.text <= hint.room, 'the hint of the search field on / is whole', hint);
    await t.open('/album/keys-album', 'Song 2');
    await page.evaluate(() => [...document.querySelectorAll('button[aria-label]')].find((e) => /^Play .*Song 2/.test(e.getAttribute('aria-label'))).click());
    await until(async () => (await t.audio()).playing, 10_000);
    const bar = await page.evaluate(() => {
      const bar = document.querySelector('[role="region"][aria-label="Player"]');
      const share = bar.querySelector('button[aria-label^="Copy page link"]')?.getBoundingClientRect();
      const rest = [...bar.querySelectorAll('img, button, input, p')].filter((e) => e.getClientRects().length && !/^Copy page link/.test(e.getAttribute('aria-label') || ''));
      const hit = (r) => r.left < share.right && r.right > share.left && r.top < share.bottom && r.bottom > share.top;
      return { share: !!share, under: share && rest.filter((e) => hit(e.getBoundingClientRect())).map((e) => e.getAttribute('aria-label') || e.tagName) };
    });
    check(bar.share && bar.under.length === 0, 'Share in the player bar lies on nothing', bar);
    // The album card, while the bar is up. A press must land on Share at its middle and near each corner.
    for (const [at, text] of [['/album/plain-album', 'Plain Song 1'], ['/album/keys-album', 'Song 2']] /* no payment, one way to support; Boost, two ways to support */) {
      await t.open(at, text);
      await until(() => page.$('[role="region"][aria-label="Player"]'), 10_000);
      for (const [width, height] of [[1280, 800], [1024, 768], [1366, 657], [1440, 900]]) {
        await page.setViewport({ ...DESKTOP, width, height });
        await sleep(300);
        const share = await page.evaluate(() => {
          const button = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Share' && e.getClientRects().length);
          if (!button) return 'no Share';
          const r = button.getBoundingClientRect();
          return [[0.5, 0.5], [0.1, 0.15], [0.9, 0.15], [0.1, 0.85], [0.9, 0.85]].filter(([x, y]) => !button.contains(document.elementFromPoint(r.left + r.width * x, r.top + r.height * y))).length;
        });
        check(share === 0, `Share of ${at} is whole in a window of ${width} by ${height}`, share);
        const lines = await page.evaluate(() => { const b = [...document.querySelectorAll('button')].find((e) => e.textContent.trim() === 'Share' && e.getClientRects().length); return new Set([...b.parentElement.children].map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.top + r.height / 2); })).size; });
        check(lines === 1, 'and in one line with its neighbours', lines);
      }
    }
  },

  /** A song that starts from a list of songs, not from its album: every place names it. */
  async song(t) {
    const { page, check } = t;
    const press = (label) => page.evaluate((l) => { const b = [...(document.querySelector('[role="dialog"][aria-label="Now playing"]') || document).querySelectorAll('button')].find((e) => e.getClientRects().length && (e.getAttribute('aria-label') || e.title).endsWith(l)); b?.click(); return !!b; }, label);
    for (const [from, title, artist, album] of [
      ['/library', 'Plain Song 2', 'Plain Band', 'plain-album'], // the row has no artist of its own: the feed names it
      ['/library', 'Song 3', 'Probe Band', 'keys-album'],
      ['/library', 'Plain Song 3', 'Plain Band', 'plain-album'],
      ['/music-tracks', 'Plain Song 3', 'Plain Band', 'plain-album'],
    ]) {
      await t.open(from, title);
      if (from === '/library') {
        const row = await page.evaluate((s) => [...document.querySelectorAll('h2')].find((e) => e.textContent.trim() === s)?.parentElement.nextElementSibling.textContent, title);
        check(row?.startsWith(artist), `the row of ${from} names ${artist}`, row);
        await press(`Play ${title}`);
      } else {
        await page.evaluate((s) => { let e = [...document.querySelectorAll('h3, h4')].find((x) => x.textContent.trim() === s); while (e && !e.querySelector('button')) e = e.parentElement; e?.querySelector('button').click(); }, title);
      }
      check(await until(async () => (await t.audio()).playing, 15_000), `${title} plays from ${from} (${t.size})`, await t.audio());
      if (title === 'Plain Song 3') check(await until(async () => { const { t: at } = await t.audio(); return at >= 60 && at < 75; }, 5_000), 'a part of a file starts at its own place', (await t.audio()).t);
      const names = (text) => text?.includes(title) && text.includes(artist) && !/Unknown Artist|Single Track/.test(text);
      const bar = () => page.evaluate(() => document.querySelector('[role="region"][aria-label="Player"]')?.innerText);
      check(await until(async () => names(await bar()), 3_000), 'the player bar names the song and the artist', await bar());
      const lock = () => page.evaluate(() => { const m = navigator.mediaSession.metadata; return m && [m.title, m.artist, m.album]; });
      check(await until(async () => names((await lock())?.join()), 3_000), 'so does the lock screen', await lock());
      check((await page.evaluate(() => window.__said)).includes(`Now playing: ${title}, ${artist}`), 'and a screen reader is told so', await page.evaluate(() => window.__said));
      await press('Open the full player');
      const full = () => page.evaluate(() => { const d = document.querySelector('[role="dialog"][aria-label="Now playing"]'); return d && { text: d.innerText, to: [...d.querySelectorAll('a')].map((a) => a.getAttribute('href')) }; });
      check(await until(async () => names((await full())?.text), 5_000), 'Now Playing names them too', await full());
      check((await full())?.to.every((to) => to.startsWith(`/album/${album}`)) ?? false, 'and its links go to the album of the song', (await full())?.to);
      await press('Send a boost');
      const sheet = () => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].at(-1)?.innerText);
      check(await until(async () => { const s = await sheet(); return /Boosting/.test(s) && names(s); }, 5_000), 'the Boost sheet names them', await sheet());
      check((await t.paid()) === 0, 'and nothing was paid');
      if (from !== '/library') continue;
      // From here to the album, with the song still playing: its row is the marked one, not the first.
      await until(() => page.evaluate(() => [...document.querySelectorAll('[role="dialog"]')].at(-1).contains(document.activeElement)), 2_000);
      await page.keyboard.press('Escape');
      await page.evaluate((to) => document.querySelector(`[role="dialog"][aria-label="Now playing"] a[href^="/album/${to}"]`)?.click(), album);
      const marked = () => page.evaluate(() => location.pathname + ' ' + [...new Set([...document.querySelectorAll('button[aria-current="true"]')].map((e) => e.getAttribute('aria-label')))].join());
      check(await until(async () => (await marked()) === `/album/${album} Play ${title}`, 10_000), 'the album page marks that song and no other', await marked());
    }
  },

  async radio(t, withBar = false) {
    const { page, check } = t;
    await t.open('/radio', PAGES['/radio']);
    await sleep(1_500); // it fetches its songs
    await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => /radio/i.test(b.getAttribute('aria-label') || ''))?.click());
    check(await until(async () => (await t.audio()).playing, 15_000), 'the radio plays', await t.audio());
    const sizes = t.size === 'phone' ? [[390, 844], [320, 568], [844, 390]] : [[1280, 800], [1366, 657], [1920, 1080]];
    for (const [width, height] of sizes) {
      await page.setViewport({ ...(t.size === 'phone' ? PHONE : DESKTOP), width, height });
      await sleep(300);
      const at = await page.evaluate(() => {
        const box = (e) => { const r = e.getBoundingClientRect(); return [r.left, r.top, r.right, r.bottom].map(Math.round); };
        const label = [...document.querySelectorAll('div')].filter((e) => e.textContent.trim() === 'StableKraft Radio' && e.getClientRects().length).at(-1);
        const cover = [...document.images].find((i) => i.className.includes('rounded-2xl') && i.getClientRects().length);
        return { label: box(label), cover: cover ? box(cover) : null, buttons: [...document.querySelectorAll('button[aria-label$=" track"], button[aria-label="Pause"]')].filter((e) => e.getClientRects().length && !e.closest('[aria-label="Player"]')).map(box) };
      });
      if (height > 500) { // a phone on its side has no room for a cover
        const [left, top, right, bottom] = at.cover;
        check(at.label[3] <= top, `the label of the radio lies above the cover, not on it (${width} by ${height})`, at);
        check(Math.abs(right - left - (bottom - top)) <= 1 && right - left >= (withBar ? 60 : 100), 'the cover is a square', at.cover);
      } else check(at.cover === null, `no cover in a window of ${width} by ${height}`, at.cover);
      const floor = withBar ? await page.evaluate(() => document.querySelector('[role="region"][aria-label="Player"]').getBoundingClientRect().top) : height;
      check(at.buttons.length === 3 && at.buttons.every((b) => b[0] >= 0 && b[1] >= at.label[3] && b[2] <= width && b[3] <= floor), `and the three buttons are in the window${withBar ? ', above the player bar' : ''}`, { buttons: at.buttons, floor });
    }
    if (withBar) return;
    // Again, with a song of the last visit in the player bar.
    await page.setViewport(t.size === 'phone' ? PHONE : DESKTOP);
    await t.open('/album/keys-album', 'Song 2');
    await page.evaluate(() => [...document.querySelectorAll('button[aria-label]')].find((e) => /^Play .*Song 2/.test(e.getAttribute('aria-label'))).click());
    await until(async () => (await t.audio()).playing, 10_000);
    await sleep(500);
    await lanes.radio(t, true);
  },
};
/** lane → the sizes it runs at. */
const SIZES = { held: ['desktop'], task: ['desktop'], wallet: ['desktop'], dialogs: ['desktop'], phone: ['phone'], players: ['desktop'], names: ['phone', 'desktop'], colors: ['phone', 'desktop'], share: ['phone', 'desktop'], song: ['phone', 'desktop'], radio: ['phone', 'desktop'] };

async function openLane(browser, name, size) {
  const context = await browser.createBrowserContext();
  const page = await context.newPage();
  await page.setViewport(size === 'phone' ? PHONE : DESKTOP);
  // `eval` in the page is for the test's own probe; the policy itself has its own test.
  await page.setBypassCSP(true);
  await page.evaluateOnNewDocument(seed, { session: SESSION, playlist: PLAYLIST, wallet: ['task', 'held', 'dialogs', 'song'].includes(name) });
  const outside = [];
  page.on('request', (r) => { if (/^(https?|wss?):/.test(r.url()) && new URL(r.url()).hostname !== '127.0.0.1' && !SHOW_LIST_COVERS.test(r.url())) outside.push(r.url()); });
  const cdp = await page.createCDPSession();
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  const out = [];
  const started = Date.now();
  const check = (cond, m, detail) => {
    if (!cond) failures++;
    out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 500)}`}`);
  };
  const t = {
    page, size, check,
    sees: (text) => page.evaluate((s) => document.body.innerText.includes(s), text),
    async open(at, text) {
      await page.goto(APP + at, { waitUntil: 'load', timeout: 90_000 });
      if (!(await until(() => t.sees(text), 30_000))) check(false, `${at} shows "${text}"`);
      await sleep(300);
    },
    /** Press Tab until the focused element is the one. */
    async tabTo(is, max = 140) {
      for (let i = 0; i < max; i++) {
        await page.keyboard.press('Tab');
        if (await page.evaluate((fn) => { const e = document.activeElement; return e !== document.body && !!new Function(`return ${fn}`)()(e); }, is.toString())) return true;
      }
      return false;
    },
    focused: () => page.evaluate(() => { const e = document.activeElement; return { tag: e.tagName, name: e.getAttribute('aria-label') || e.title || e.textContent.trim().slice(0, 40) }; }),
    audio: () => page.evaluate(() => {
      const all = [...document.querySelectorAll('audio')];
      const el = all.find((a) => !a.paused) || all.find((a) => a.src);
      return { playing: !!el && !el.paused && el.readyState >= 2, t: el?.currentTime ?? 0, song: el?.src.match(/song-(\d)/) ? `Song ${el.src.match(/song-(\d)/)[1]}` : null };
    }),
    paid: () => page.evaluate(() => window.__paid.length),
    tree: async () => (await cdp.send('Accessibility.getFullAXTree')).nodes.filter((n) => !n.ignored).map((n) => ({
      role: n.role?.value, name: n.name?.value?.trim() || '',
    })),
    /** The first slider of the page. Every one must be ours: the hidden media elements have native ones. */
    async slider() {
      const all = (await cdp.send('Accessibility.getFullAXTree')).nodes.filter((n) => !n.ignored && n.role?.value === 'slider');
      if (!all.length || all.some((n) => n.name?.value !== 'Seek')) return { sliders: all.map((n) => n.name?.value) };
      // The tree of the protocol prints the number for a native range; a screen reader gets the text.
      const { attributes } = (await cdp.send('DOM.describeNode', { backendNodeId: all[0].backendDOMNodeId })).node;
      return { name: 'Seek', value: attributes[attributes.indexOf('aria-valuetext') + 1] };
    },
    /** The focus ring: its width, and its color against the page's own (a picture behind it does not count). */
    ring: () => page.evaluate((fn) => {
      const e = document.activeElement;
      const { outlineStyle, outlineWidth, outlineColor } = getComputedStyle(e);
      e.style.color = outlineColor;
      e.setAttribute('data-probe', '');
      const [read] = new Function(`return ${fn}`)()('[data-probe]');
      e.style.color = '';
      e.removeAttribute('data-probe');
      return { wide: outlineStyle === 'none' ? 0 : parseFloat(outlineWidth), color: outlineColor, ratio: read.text };
    }, readColors.toString()),
    async mouseSeek(part) {
      const box = await page.evaluate(() => { const r = [...document.querySelectorAll('.sk-seek')].filter((e) => e.offsetParent).at(-1)?.getBoundingClientRect(); return r && [r.left, r.top + r.height / 2, r.width]; });
      if (!box) return check(false, 'the seek bar is there for the mouse');
      await page.mouse.click(box[0] + box[2] * part, box[1]);
      await sleep(700);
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
  for (const [id, title, from] of [['keys-album', 'Keys Album', 1], ['other-album', 'Other Album', 5]]) {
    await db.feed.create({
      data: { id, title, artist: 'Probe Band', type: 'album', medium: 'music', guid: id, originalUrl: `https://feeds.example.com/${id}.xml`, status: 'active', v4vValue: value, funding: [{ url: 'https://example.com/support', message: 'Support' }, { url: 'https://example.com/shop', message: 'Shop' }], lastFetched: new Date(), updatedAt: new Date() },
    });
    await db.track.createMany({
      data: [0, 1, 2].map((n) => ({
        id: `${id}-${n + 1}`, guid: `${id}-${n + 1}`, title: `Song ${from + n}`, artist: 'Probe Band', album: title, feedId: id,
        audioUrl: songUrl(from + n), duration: SECONDS, trackOrder: n + 1, v4vValue: value, updatedAt: new Date(),
        ...(n === 1 && { valueTimeSplits: [{ startTime: 0, duration: 20, remotePercentage: 0 }, { startTime: 20, duration: 160, remotePercentage: 0 }] }),
      })),
    });
  }
  // An album that nobody can pay, with an artist on the feed only.
  await db.feed.create({ data: { id: 'plain-album', title: 'Plain Album', artist: 'Plain Band', type: 'album', medium: 'music', guid: 'plain-album', originalUrl: 'https://feeds.example.com/plain-album.xml', status: 'active', funding: [{ url: 'https://example.com/plain', message: 'Support' }], lastFetched: new Date(), updatedAt: new Date() } });
  await db.track.createMany({ data: [1, 2, 3].map((n) => ({ id: `plain-album-${n}`, guid: `plain-album-${n}`, title: `Plain Song ${n}`, feedId: 'plain-album', audioUrl: songUrl(n + 6), duration: SECONDS, trackOrder: n, updatedAt: new Date(), ...(n === 3 && { startTime: 60, endTime: 120 } /* a part of a longer file */) })) });
  await db.favoriteAlbum.create({ data: { sessionId: SESSION, feedId: 'keys-album' } });
  await db.favoriteTrack.create({ data: { sessionId: SESSION, trackId: 'keys-album-2' } });
  await db.$disconnect();

  // --- songs and app ---------------------------------------------------------------
  const [key, cert] = [path.join(SCRATCH, 'key.pem'), path.join(SCRATCH, 'cert.pem')];
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const media = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, serveSong);
  await new Promise((r) => media.listen(MEDIA_PORT, '127.0.0.1', r));
  cleanups.push(['stop song server', () => { media.close(); media.closeAllConnections(); }]);

  if (await fetch(APP).then(() => true, () => false)) throw new Error(`port ${PORT} is in use`);
  if (!DEV) {
    if (!fs.existsSync(path.join(DIST, 'standalone/server.js'))) throw new Error('no production build: run `NEXT_DIST_DIR=.next-build npm run build` first');
    fs.cpSync(path.join(DIST, 'static'), path.join(DIST, 'standalone', path.basename(DIST), 'static'), { recursive: true });
    fs.cpSync(path.join(path.dirname(DIST), 'public'), path.join(DIST, 'standalone/public'), { recursive: true });
  }
  const logFile = path.join(SCRATCH, 'next.log');
  const log = fs.openSync(logFile, 'w');
  const server = spawn(process.execPath, DEV ? [path.join(ROOT, 'node_modules/next/dist/bin/next'), 'dev', '-p', String(PORT), '-H', '127.0.0.1'] : ['server.js'], {
    cwd: DEV ? ROOT : path.join(DIST, 'standalone'),
    stdio: ['ignore', log, log],
    env: {
      ...process.env, NODE_ENV: DEV ? 'development' : 'production', PORT: String(PORT), HOSTNAME: '127.0.0.1', DATABASE_URL: DB_URL,
      ADMIN_SECRET: crypto.randomBytes(24).toString('hex'), SESSION_SECRET: crypto.randomBytes(48).toString('base64'),
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => server.kill('SIGTERM')]);
  if (!(await until(() => fetch(`${APP}/api/version`).then((r) => r.ok, () => false), 60_000, 300))) throw new Error(`the server did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1000)}`);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  if (process.env.E2E_HOLD === '1') {
    console.log(`${APP} (session ${SESSION}); Ctrl-C ends it`);
    return new Promise((r) => { process.once('SIGINT', r); process.once('SIGTERM', r); });
  }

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
  // A few pages at a time; each one believes that it has the focus, so the keys of all arrive.
  const wanted = process.env.E2E_LANES?.split(',') ?? Object.keys(lanes);
  const todo = wanted.flatMap((name) => SIZES[name].map((size) => [name, size]));
  await Promise.all([0, 1, 2].map(async () => {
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
