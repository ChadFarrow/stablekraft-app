/**
 * npm run e2e:bunker-scan
 *
 * Browser test for "Scan" in the sign-in dialog (docs/remote-signer.md, "Scan a bunker:// link"): the
 * camera of a phone reads a bunker:// QR code off another screen and signs in.
 *
 * THE CAMERA IS A FILE (scripts/e2e-camera.mjs), so each lane has its own browser. A real phone
 * camera, its focus, its permission question and the Home Screen app are NOT covered by this.
 *
 *   scan     the tap opens the camera, with no audio track; the signer gets ONE connect, with the
 *            camera off before it, though the code stays in view while the signer takes 3 s; a song
 *            goes on; signed in. Then the sign-out: nothing of the link is left in the browser, and a
 *            page load with nobody signed in clears saved connections. A link that the signer refuses
 *            shows the error of a paste, and nothing tries again.
 *   wrong    a nostrconnect:// code: one line says what it is, the camera stays on, and its text is
 *            nowhere. Stop, Back, a page in the background, a camera that is taken away, Escape and ✕
 *            each stop the track. A picture of the code signs in. The sizes at 390x844 and 375x667.
 *   refused  a refused camera: one line, and a picture and a paste still work
 *   none     no camera: one line. A link whose relay is away: the error names that relay. A computer and
 *            the Android app have no Scan button. The header.
 *
 * Everything is on loopback: a throwaway database, throwaway keys, a signer that is its own relay over
 * TLS, and the standalone server of a PRODUCTION build (the CSP and the lazy chunk of the reader are
 * part of the test, and next dev runs each effect twice). Build first:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * About 30 s. E2E_LANES=scan,none runs only those. E2E_SHOTS=<folder> writes pictures.
 *
 * Needs: a Postgres on loopback (E2E_DATABASE_URL; Homebrew's is started and stopped if none
 * answers), Chrome (CHROME_PATH), openssl, and the ports E2E_PORT (4060) to E2E_PORT + 2 (nothing
 * listens on the last one: the relay that is away).
 */
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { finalizeEvent, generateSecretKey, getPublicKey, nip44 } from 'nostr-tools';
import { WebSocketServer } from 'ws';
import { findChrome } from '../lib/probe-chrome.mjs';
import { cameraClip, picturePng } from './e2e-camera.mjs';
import { REST_MS, pageClock } from './page-clock.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-bunker-scan-'));
const puppeteer = createRequire(path.join(ROOT, 'package.json'))('puppeteer-core');

const DB = 'sk_bunker_scan_e2e';
const ADMIN_DB = new URL(process.env.E2E_DATABASE_URL || `postgresql://${os.userInfo().username}@localhost:5432/postgres`);
if (!['localhost', '127.0.0.1'].includes(ADMIN_DB.hostname)) throw new Error(`refusing ${ADMIN_DB.hostname}: loopback only`);
const DB_URL = (() => { const u = new URL(ADMIN_DB); u.pathname = `/${DB}`; return u.toString(); })();
const PGDATA =
  process.env.E2E_PGDATA ||
  ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
    fs.existsSync(path.join(d, 'PG_VERSION'))
  );
const CHROME = process.env.CHROME_PATH || findChrome();
const PORT = Number(process.env.E2E_PORT || 4060);
const APP = `http://127.0.0.1:${PORT}`;
/** The relay of the signers. A production build opens no relay on a loopback address, so the test browser gives this one a name. */
const RELAY = `wss://signer.test:${PORT + 1}`;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const SHOTS = process.env.E2E_SHOTS;
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1';
const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 6) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Mobile Safari/537.36';
const PHONE = { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true };
const SMALL = { ...PHONE, width: 375, height: 667, deviceScaleFactor: 2 };
const DESKTOP = { width: 1280, height: 800, deviceScaleFactor: 1, isMobile: false, hasTouch: false };

const cleanups = [];
const lines = {}; // lane → what it checked, also when it did not run to its end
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

// --- the signers ------------------------------------------------------------------
const signers = new Map(); // by the key in the link
/** A signer as a web bunker makes one: the secret of its link works for one client. */
function bunker({ answerAfterMs = 0 } = {}) {
  const [userSk, sk] = [generateSecretKey(), generateSecretKey()];
  const secret = `e2e${crypto.randomBytes(8).toString('hex')}`;
  const pk = getPublicKey(sk);
  const me = {
    userSk, sk, secret, answerAfterMs, account: getPublicKey(userSk), heard: [], connects: [], refuse: false,
    link: `bunker://${pk}?relay=${encodeURIComponent(RELAY)}&secret=${secret}`,
  };
  signers.set(pk, me);
  return me;
}

/** How `/slow` waits. A lane that moves its page's clock gives `clock.hold`. */
let slowly = sleep;
/** The one relay: it keeps nothing, and answers each request as the signer that it is for. */
function serveRelay(server) {
  // `/slow`: a relay that takes 4 s to let somebody in.
  const verifyClient = ({ req }, done) => void (req.url === '/slow' ? slowly(4_000) : sleep(0)).then(() => done(true));
  new WebSocketServer({ server, verifyClient }).on('connection', (ws) => {
    const send = (...msg) => ws.readyState === ws.OPEN && ws.send(JSON.stringify(msg));
    const subs = new Map(); // id → the keys it reads for
    ws.on('error', () => {});
    ws.on('message', async (raw) => {
      const [type, a, filter] = JSON.parse(raw.toString());
      if (type === 'CLOSE') subs.delete(a);
      if (type === 'REQ') { subs.set(a, filter['#p'] ?? []); send('EOSE', a); }
      if (type !== 'EVENT') return;
      send('OK', a.id, true, '');
      const signer = signers.get(a.tags.find((t) => t[0] === 'p')?.[1]);
      if (a.kind !== 24133 || !signer) return;
      const key = nip44.getConversationKey(signer.sk, a.pubkey);
      const { id, method, params } = JSON.parse(nip44.decrypt(a.content, key));
      signer.heard.push(method);
      const answer = {
        connect: () => {
          signer.connects.push({ client: a.pubkey, secret: params[1] });
          const owner = signer.connects.find((c) => c.secret === signer.secret)?.client;
          return !signer.refuse && params[1] === signer.secret && owner === a.pubkey ? { result: 'ack' } : { error: 'Invalid or used secret' };
        },
        get_public_key: () => ({ result: signer.account }),
        ping: () => ({ result: 'pong' }),
        sign_event: () => ({ result: JSON.stringify(finalizeEvent(JSON.parse(params[0]), signer.userSk)) }),
      }[method]?.() ?? { error: `unsupported: ${method}` };
      if (method === 'connect') await sleep(signer.answerAfterMs);
      const event = finalizeEvent({
        kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [['p', a.pubkey]],
        content: nip44.encrypt(JSON.stringify({ id, ...answer }), key),
      }, signer.sk);
      for (const [sub, keys] of subs) if (keys.includes(a.pubkey)) send('EVENT', sub, event);
    });
  });
}

// --- a phone ----------------------------------------------------------------------
/** Runs in the page before its own scripts: a record of each camera request, and how a person finds a control. */
function seed() {
  window.__cam = { asked: [], tracks: [] };
  const media = navigator.mediaDevices;
  const real = media?.getUserMedia.bind(media);
  if (real) media.getUserMedia = async (want) => {
    window.__cam.asked.push(JSON.parse(JSON.stringify(want)));
    const stream = await real(want);
    window.__cam.tracks.push(...stream.getTracks());
    return stream;
  };
  const seen = (e) => !!e && e.getClientRects().length > 0;
  window.__ui = {
    dialog: () => document.querySelector('[role="dialog"][aria-labelledby="sk-login-title"]'),
    button: (re) => [...document.querySelectorAll('button')].reverse().find((b) => seen(b) && [b.innerText.trim(), b.getAttribute('aria-label') ?? '', b.title].some((name) => new RegExp(re, 'i').test(name))),
    status: () => { const p = window.__ui.dialog()?.querySelector('[data-bunker-scan] [role="status"]'); return seen(p) ? p.innerText : ''; },
    /** What a screen reader hears of the dialog, beside the line of the scanner. */
    spoken: () => [...(window.__ui.dialog()?.querySelectorAll('[role="status"], [role="alert"]') ?? [])].filter((e) => !e.closest('[data-bunker-scan]')).map((e) => e.textContent.trim()).join(' '),
    live: () => window.__cam.tracks.some((t) => t.readyState === 'live'),
    focusIn: () => document.activeElement !== document.body && !!window.__ui.dialog()?.contains(document.activeElement),
  };
}

const FAKE = ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'];
const camera = (clip) => [...FAKE, `--use-file-for-fake-video-capture=${clip}`];

async function openPhone(name, { ua = IPHONE, args }) {
  const profile = path.join(os.tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'e2e'}-scan-${name}`);
  fs.rmSync(profile, { recursive: true, force: true });
  const browser = await puppeteer.launch({
    executablePath: CHROME,
    headless: 'new',
    args: [
      '--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required',
      '--ignore-certificate-errors', // the relay's certificate is made for this run
      '--host-resolver-rules=MAP signer.test 127.0.0.1 , MAP * ~NOTFOUND , EXCLUDE 127.0.0.1', // this machine and nothing else
      `--user-data-dir=${profile}`, '--no-first-run', '--disable-gpu', ...args,
    ],
  });
  cleanups.push([`close Chrome ${name}`, async () => { await browser.close(); await sleep(300); fs.rmSync(profile, { recursive: true, force: true }); }]);
  const page = await browser.newPage();
  await page.setViewport(PHONE);
  await page.setUserAgent(ua);
  const clock = await pageClock(page);
  await page.evaluateOnNewDocument(seed);
  const heard = [];
  page.on('console', (m) => heard.push(`console ${m.text()}`));
  page.on('pageerror', (e) => heard.push(`error ${e?.stack || e}`));
  page.on('request', (r) => heard.push(`request ${r.url()} ${r.postData() ?? ''}`));
  const out = (lines[name] = []);
  const p = {
    page, browser, heard, clock,
    /** `ms` of the page's time in which something must NOT happen, 10 times as fast, then a moment of real time. */
    async pass(ms) {
      await clock.skip(ms, { rate: 10 });
      await sleep(REST_MS);
    },
    check(cond, m, detail) {
      if (!cond) failures++;
      out.push(`  ${cond ? '✔' : '✖'} ${m}${cond || detail === undefined ? '' : `\n      ${JSON.stringify(detail).slice(0, 700)}`}`);
    },
    js: (fn, ...a) => page.evaluate(fn, ...a),
    /** Wait for something in the page. */
    see: (fn, ms = 5_000, ...a) => until(() => page.evaluate(fn, ...a).catch(() => false), ms),
    status: () => page.evaluate(() => window.__ui.status()),
    says: (re, ms = 8_000) => until(async () => re.test(await p.status()), ms),
    live: () => page.evaluate(() => window.__ui.live()),
    text: () => page.evaluate(() => window.__ui.dialog()?.innerText ?? ''),
    async press(re, ms = 5_000) {
      const el = (await until(async () => (await page.evaluateHandle((r) => window.__ui.button(r), re)).asElement(), ms));
      if (!el) throw new Error(`no button ${re}. The page: ${(await page.evaluate(() => document.body.innerText)).slice(0, 300)}`);
      await el.tap();
    },
    async bunkerScreen(menuShot) {
      await page.goto(APP, { waitUntil: 'load', timeout: 60_000 });
      // React takes a moment to have the page: tap until the menu is there.
      await until(async () => { await p.press('^User Menu$', 20_000); return p.see(() => !!window.__ui.button('Sign in with Nostr'), 1_500); }, 20_000);
      await p.press('Sign in with Nostr');
      await until(() => p.js(() => !!window.__ui.button('Bunker URI')), 10_000);
      if (menuShot) await p.shot(menuShot);
      await p.press('Bunker URI');
      return p.see(() => !!document.querySelector('#sk-bunker-uri'));
    },
    async paste(link) {
      const field = await page.$('#sk-bunker-uri');
      await field.click({ count: 3 });
      await page.keyboard.press('Backspace');
      await field.type(link);
      await p.press('^Connect$');
    },
    /** Tap "Choose a picture" and answer the phone's chooser. */
    async pick(file) {
      const [chooser] = await Promise.all([page.waitForFileChooser({ timeout: 5_000 }), p.press('^choose a picture$')]);
      await chooser.accept([file]);
    },
    signedIn: (account) => until(() => page.evaluate(async () => {
      if (window.__ui.dialog() || localStorage.getItem('nostr_login_type') !== 'nsecbunker') return null;
      const r = await fetch('/api/nostr/auth/me', { cache: 'no-store' });
      const body = r.ok ? await r.json() : null;
      return body?.user?.nostrPubkey ?? body?.nostrPubkey ?? null;
    }).catch(() => null), 30_000, 500).then((pk) => pk === account),
    /** Every place that could keep or send `text`. */
    async leaks(text) {
      const kept = await page.evaluate(() => [location.href, document.title, document.documentElement.outerHTML, JSON.stringify(localStorage), JSON.stringify(sessionStorage), JSON.stringify(history.state)].join('\n'));
      return [...(kept.includes(text) ? ['the page'] : []), ...heard.filter((l) => l.includes(text)).map((l) => l.slice(0, 160))];
    },
    async shot(what) {
      if (!SHOTS) return;
      fs.mkdirSync(SHOTS, { recursive: true });
      const { width } = page.viewport();
      await page.screenshot({ path: path.join(SHOTS, `${what}-${width === 1280 ? 'desktop' : width === 390 ? 'phone' : 'phone-small'}.png`) });
    },
    /** No sideways scroll, and no small target in the dialog. */
    async sizes(what) {
      const { width, height } = page.viewport();
      await sleep(300);
      const box = await page.evaluate(() => {
        const card = window.__ui.dialog();
        const r = card.getBoundingClientRect();
        const v = card.querySelector('video')?.getBoundingClientRect();
        const all = [...card.querySelectorAll('button, input:not([type="file"])')].filter((e) => e.getClientRects().length);
        return {
          page: [document.documentElement.scrollWidth, document.documentElement.clientWidth],
          card: [card.scrollWidth, card.clientWidth],
          video: v ? [Math.round(v.width), Math.round(v.height), v.top >= r.top && v.bottom <= r.bottom] : null,
          small: all.map((e) => { const q = e.getBoundingClientRect(); return [(e.innerText || e.id).trim(), Math.round(q.width), Math.round(q.height)]; }).filter(([, w, h]) => w < 44 || h < 44),
          cut: all.filter((e) => e.tagName === 'BUTTON' && e.scrollWidth > e.clientWidth + 1).map((e) => e.innerText),
        };
      });
      const { page: [wide, client], card, video, small, cut } = box;
      p.check(wide <= client && card[0] <= card[1] && !small.length && !cut.length && (!video || (Math.abs(video[0] - video[1]) <= 2 && video[2])),
        `${what} at ${width}x${height}: no sideways scroll (${wide} / ${client}), targets of 44${video ? ', the whole square picture in view' : ''}`, box);
      await p.shot(what);
    },
  };
  return p;
}

// --- the lanes ---------------------------------------------------------------------
const lanes = {
  async scan() {
    const signer = bunker({ answerAfterMs: 3_000 });
    const p = await openPhone('scan', { args: camera(cameraClip(path.join(SCRATCH, 'good.y4m'), signer.link)) });
    p.check(await p.bunkerScreen('sign-in-menu'), 'the Bunker URI view opens');
    await p.sizes('bunker-view');
    p.check((await p.js(() => window.__cam.asked.length)) === 0, 'no camera before the tap');
    // The listener's own song: a tone from this page.
    await p.js(async () => {
      const n = 8000, b = new Uint8Array(44 + n), v = new DataView(b.buffer);
      const s = (o, x) => [...x].forEach((c, i) => { b[o + i] = c.charCodeAt(0); });
      s(0, 'RIFF'); v.setUint32(4, 36 + n, true); s(8, 'WAVEfmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
      v.setUint32(24, 8000, true); v.setUint32(28, 8000, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true); s(36, 'data'); v.setUint32(40, n, true);
      for (let i = 0; i < n; i++) b[44 + i] = 128 + 60 * Math.sin(i / 3);
      const a = (window.__song = new Audio(URL.createObjectURL(new Blob([b], { type: 'audio/wav' }))));
      a.loop = true; window.__pauses = 0; a.addEventListener('pause', () => { window.__pauses++; });
      await a.play();
    });
    await p.press('^Scan$');
    p.check(await until(() => signer.connects.length, 10_000), 'the camera reads the code, and the signer gets a connect');
    const at = await p.js(() => ({ live: window.__ui.live(), asked: window.__cam.asked, kinds: window.__cam.tracks.map((t) => t.kind), status: window.__ui.status(), spoken: window.__ui.spoken(), connecting: !!window.__ui.button('^Connecting'), song: [window.__song.paused, window.__pauses] }));
    p.check(!at.live, 'the camera is off by then', at);
    p.check(at.asked.length === 1 && at.asked[0].audio === false && at.asked[0].video.facingMode.ideal === 'environment' && at.kinds.join() === 'video', 'one request: the back camera, with no audio track', at);
    p.check(at.connecting && at.status === '' && /^Connecting to your signer/.test(at.spoken), 'the view says that it connects, also to a screen reader', at);
    p.check(at.song.join() === 'false,0', 'the song never stopped', at.song);
    await p.shot('scan-connecting');
    p.check(await p.signedIn(signer.account), 'signed in as the user of the signer');
    // Until the login is signed. After it the page loads again, and the restore says hello to the signer.
    p.check(signer.heard.slice(0, 3).join() === 'connect,get_public_key,sign_event' && signer.connects[0].secret === signer.secret, 'up to there the signer got ONE connect, with the secret of the link', signer.heard);
    const said = p.heard.filter((l) => l.includes(signer.secret));
    p.check(said.length === 0 && !p.page.url().includes(signer.secret), 'the secret is in no console line, no request and no address', said.map((l) => l.slice(0, 120)));

    // The nostr-login package restores a signer of its own at a page load. Here it is still busy with that at the sign-out.
    const own = { pubkey: signer.account, authMethod: 'connect', bunkerUrl: signer.link, signerPubkey: getPublicKey(signer.sk), relays: [`${RELAY}/slow`], sk: Buffer.from(generateSecretKey()).toString('hex') };
    await p.js((row) => localStorage.setItem('__nostrlogin_nip46', JSON.stringify(row)), own);
    slowly = p.clock.hold;
    const slow = until(() => p.heard.some((l) => l.includes('startAuth')), 20_000, 50);
    await p.page.reload({ waitUntil: 'load' });
    p.check(await slow, 'nostr-login restores its own signer', p.heard.filter((l) => l.startsWith('console') && !l.includes('WebSocket')).slice(-14));

    // The sign-out, as a person does it.
    const held = () => p.js((secret) => {
      const rows = { ...localStorage, ...sessionStorage };
      return { link: Object.keys(rows).filter((k) => rows[k].includes(secret)), keys: Object.keys(rows).filter((k) => /nip46_connection|nostr_user|login_type|signer_|nostrlogin|pending_connection/.test(k)) };
    }, signer.secret);
    p.check((await held()).keys.length > 0, 'the browser holds the connection while signed in');
    await until(async () => { await p.press('^User Menu$', 10_000); return p.see(() => !!window.__ui.button('^Logout$'), 1_500); }, 15_000);
    await p.press('^Logout$');
    const left = await until(async () => { const h = await held().catch(() => null); return h && !h.link.length && !h.keys.length && h; }, 3_000);
    p.check(left, 'the sign-out clears the saved signer connection', await held());
    await p.pass(5_000); // Past the end of the restore of nostr-login
    const late = await held();
    p.check(!late.link.length && !late.keys.length, 'nothing puts it back later', late);
    await p.page.reload({ waitUntil: 'load' });
    await p.pass(2_500);
    const after = await held();
    p.check(!after.link.length && !after.keys.length, 'and nothing puts it back, also after a page load', after);

    // Nobody is signed in now, and connections of two accounts stand in every place that can hold one.
    const loadWith = async (minutes) => {
      await p.js((link, account, connectedAt) => {
        const row = (pubkey) => ({ signerUrl: link, token: '', pubkey, proven: true, connectedAt, expiresAt: Date.now() + 5 * 86_400_000 });
        const other = 'f'.repeat(64);
        const put = (key, value) => localStorage.setItem(key, JSON.stringify(value));
        put('nostr_nip46_connection', row(account));
        put('nostr_nip46_connections_by_pubkey', { [account]: [row(account)], [other]: [row(other)] });
        put('__nostrlogin_nip46', { pubkey: account, bunkerUrl: link });
        for (const key of ['__nostrlogin_accounts', '__nostrlogin_recent']) put(key, [{ pubkey: other, bunkerUrl: link }]);
        put('sk_data_saver', 1);
      }, signer.link, signer.account, Date.now() + p.clock.ahead() - minutes * 60_000);
      const stood = (await held()).keys.length;
      await p.page.reload({ waitUntil: 'load' });
      await p.pass(2_500);
      return { stood, stand: (await held()).keys, setting: await p.js(() => localStorage.getItem('sk_data_saver')) };
    };
    const young = await loadWith(1);
    p.check(young.stood === 5 && young.stand.join() === 'nostr_nip46_connection', 'a page load with nobody signed in keeps only the row of a pairing that is a minute old', young);
    const old = await loadWith(60);
    p.check(old.stood === 5 && !old.stand.length && old.setting === '1', 'and clears every saved signer connection that is older, and no setting', old);

    signer.heard.length = 0;
    signer.refuse = true;
    signer.answerAfterMs = 0;
    await p.bunkerScreen();
    await p.press('^Scan$');
    const refused = () => p.see(() => /Invalid or used secret/.test(window.__ui.dialog()?.innerText ?? '') && !!window.__ui.button('^Scan$'), 20_000);
    p.check((await refused()) && /Invalid or used secret/.test(await p.js(() => window.__ui.spoken())), 'a link that the signer refuses shows the error, also to a screen reader', await p.text());
    await p.pass(2_000);
    const scanned = signer.heard.splice(0).join();
    p.check(!(await p.live()), 'the camera is off');
    await p.press('^Connect$');
    await p.see(() => !!window.__ui.button('^Connecting'), 2_000);
    await refused();
    await p.pass(2_000);
    p.check(scanned === signer.heard.join(), 'the signer heard the same as for a paste of that link, and nothing tried again', { scanned, pasted: signer.heard });
    return p;
  },

  async wrong() {
    const signer = bunker();
    const wrongSecret = `wrong${crypto.randomBytes(6).toString('hex')}`;
    const wrong = `nostrconnect://${getPublicKey(generateSecretKey())}?relay=${encodeURIComponent(RELAY)}&secret=${wrongSecret}`;
    const p = await openPhone('wrong', { args: camera(cameraClip(path.join(SCRATCH, 'wrong.y4m'), wrong)) });
    const scanOn = async () => { await p.press('^Scan$'); return (await p.says(/^This is a nostrconnect:\/\/ link\./)) && (await p.live()); };
    const off = async (what) => p.check(await until(async () => !(await p.live()), 3_000), `${what}: the camera is off`);
    await p.bunkerScreen();
    p.check(await scanOn(), 'one line says what the code is, and what to scan', await p.status());
    await sleep(1_000);
    p.check(await p.live(), 'the camera stays on');
    p.check(!(await p.leaks(wrongSecret)).length, 'the code is not kept, shown, logged or sent', await p.leaks(wrongSecret));
    await p.sizes('scan-wrong-code');
    await p.page.setViewport(SMALL);
    await p.sizes('scan-wrong-code');
    await p.page.setViewport(PHONE);
    await sleep(300);
    if (!(await p.live())) await scanOn(); // Puppeteer reloads the page for some viewport changes

    await p.press('^Stop camera$');
    await off('Stop camera');
    p.check(await p.see(() => !!window.__ui.button('^Scan$') && !!window.__ui.button('^Connect$') && window.__ui.status() === '' && window.__ui.focusIn()), 'the field is back with no old line, and the focus is in the dialog');
    await scanOn();
    await p.press('Back$');
    await off('Back');
    await p.press('Bunker URI');
    p.check((await p.see(() => !!window.__ui.button('^Scan$'))) && !(await p.live()), 'the view opens again with the camera off');
    await scanOn();
    await p.js(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.dispatchEvent(new Event('visibilitychange')); });
    await off('the page goes to the background');
    await p.js(() => { delete document.hidden; document.dispatchEvent(new Event('visibilitychange')); });
    p.check((await p.says(/^The camera stopped/)) && !(await p.live()), 'back in front: it stays off until a tap, and one line says so', await p.status());
    await scanOn();
    await p.js(() => window.__cam.tracks.at(-1).dispatchEvent(new Event('ended')));
    p.check((await p.says(/^The camera stopped/)) && !(await p.live()), 'a camera that the phone takes away says so', await p.status());
    await scanOn();
    await p.page.keyboard.press('Escape');
    await off('Escape');
    p.check(await p.see(() => !window.__ui.dialog()), 'Escape closes the dialog');
    await p.bunkerScreen();
    await scanOn();
    await p.press('^(✕|Close)$');
    await off('✕');
    p.check(signer.connects.length === 0, 'no signer heard anything of this');

    await p.bunkerScreen();
    await scanOn();
    await p.pick(picturePng(path.join(SCRATCH, 'wrong.png'), wrong));
    p.check(await p.see(() => !window.__ui.live() && /^This is a nostrconnect/.test(window.__ui.status()) && !!window.__ui.button('^Scan$'), 8_000), 'a picture with a wrong code says so, with the camera off', await p.status());
    const good = picturePng(path.join(SCRATCH, 'good.png'), signer.link);
    await p.js(() => { const real = window.createImageBitmap; window.__fast = () => { window.createImageBitmap = real; }; window.createImageBitmap = async (...a) => { await new Promise((r) => setTimeout(r, 1000)); return real(...a); }; });
    await p.pick(good);
    p.check(await p.says(/^Reading the picture…$/, 900), 'while a picture is read, one line says so', await p.status());
    await p.press('Back$');
    await p.pass(2_500);
    p.check(signer.connects.length === 0, 'Back while a picture is read: no connect after it');
    await p.js(() => window.__fast());
    await p.press('Bunker URI');
    await scanOn();
    await p.pick(good);
    p.check(await p.signedIn(signer.account), 'a picture of the link signs in');
    p.check(signer.heard.slice(0, 3).join() === 'connect,get_public_key,sign_event', 'with one connect', signer.heard);
    return p;
  },

  async refused() {
    const signer = bunker();
    // A camera that exists, and a person who says no: with none in the machine Chrome answers "not
    // found" before it looks at the refusal.
    const p = await openPhone('refused', { ua: ANDROID, args: ['--use-fake-device-for-media-stream'] });
    const cdp = await p.browser.target().createCDPSession();
    await cdp.send('Browser.setPermission', { permission: { name: 'camera' }, setting: 'denied', origin: APP });
    await p.bunkerScreen();
    await p.press('^Scan$');
    p.check(await p.says(/^No camera access\. Allow the camera/), 'one line says what to do', await p.status());
    p.check(await p.see(() => !!window.__ui.button('^Scan$') && !!document.querySelector('#sk-bunker-uri')?.offsetParent), 'the field is there');
    await p.sizes('scan-refused');
    signer.refuse = true;
    await p.paste(signer.link);
    const refusedAlone = () => p.see(() => /Invalid or used secret/.test(window.__ui.dialog()?.innerText ?? '') && !!window.__ui.button('^Connect$') && window.__ui.status() === '', 20_000);
    p.check(await refusedAlone(), 'a pasted link that fails shows its own error, without the old camera line', await p.text());
    await p.press('^Scan$');
    p.check((await p.says(/^No camera access/)) && !/Invalid or used/.test(await p.text()), 'and a new scan clears that error');
    const pasted = signer.heard.splice(0).join();
    await p.pick(picturePng(path.join(SCRATCH, 'refused.png'), signer.link));
    p.check((await until(() => signer.heard.length, 10_000)) && (await refusedAlone()) && signer.heard.join() === pasted, 'a picture chosen from there connects as the paste did', { heard: signer.heard, pasted });
    p.check(await p.js(() => window.__ui.focusIn()), 'the focus is still in the dialog');
    signer.refuse = false;
    await p.press('^Connect$');
    p.check(await p.signedIn(signer.account), 'and Connect signs in with the link of the picture');
    return p;
  },

  async none() {
    const p = await openPhone('none', { ua: ANDROID, args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream=device-count=0'] });
    await p.bunkerScreen();
    await p.press('^Scan$');
    p.check(await p.says(/^No camera found\. Paste the link instead\.$/), 'a phone with no camera: one line says to paste', await p.status());
    const [gone, secret] = [`wss://signer.test:${PORT + 2}`, `gone${crypto.randomBytes(6).toString('hex')}`];
    await p.paste(`bunker://${getPublicKey(generateSecretKey())}?relay=${encodeURIComponent(gone)}&secret=${secret}`);
    p.check(await p.see((relay) => (window.__ui.dialog()?.innerText ?? '').includes(`relay ${relay}.`), 20_000, gone), 'a link whose one relay is away: the error names that relay', await p.text());
    p.check(!(await p.leaks(secret)).filter((l) => l !== 'the page').length && !(await p.text()).includes(secret), 'and no error, console line or request shows the secret of the link');
    const noScan = async (what, menuShot) => p.check((await p.bunkerScreen(menuShot)) && (await p.js(() => !!window.__ui.button('^Connect$') && !window.__ui.button('^Scan$') && !document.querySelector('[data-bunker-scan]') && !/scan/i.test(window.__ui.dialog().innerText))), `${what}: the field and Connect, and no Scan`, await p.text());
    const app = await p.page.evaluateOnNewDocument(() => { window.Capacitor = { isNativePlatform: () => true, getPlatform: () => 'android', Plugins: {} }; });
    await noScan('the Android app');
    await p.page.removeScriptToEvaluateOnNewDocument(app.identifier);
    await p.page.setViewport(DESKTOP);
    await p.page.setUserAgent('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/150.0.0.0 Safari/537.36');
    await noScan('a computer', 'sign-in-menu');
    await p.shot('bunker-view');
    const policy = (await fetch(APP)).headers.get('permissions-policy') ?? '';
    p.check(/(^|, )camera=\(self\)(,|$)/.test(policy) && /microphone=\(\)/.test(policy), 'the header gives the camera to this site only, and the microphone to nobody', policy);
    return p;
  },
};

async function main() {
  const wanted = (process.env.E2E_LANES || Object.keys(lanes).join(',')).split(',');
  if (!wanted.every((name) => lanes[name])) throw new Error(`E2E_LANES: ${Object.keys(lanes).join(', ')}`);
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

  // --- relay and app ---------------------------------------------------------------
  const [key, cert] = [path.join(SCRATCH, 'key.pem'), path.join(SCRATCH, 'cert.pem')];
  const made = run('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1']);
  if (!made.ok) throw new Error(`openssl: ${made.out}`);
  const relay = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) });
  serveRelay(relay);
  await new Promise((resolve, reject) => relay.on('error', reject).listen(PORT + 1, '127.0.0.1', resolve));
  cleanups.push(['stop the relay', () => { relay.close(); relay.closeAllConnections(); }]);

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
  await until(() => fetch(`${APP}/api/version`).then((r) => r.ok, () => false), 30_000);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');

  // Two browsers at a time.
  const todo = Object.keys(lanes).filter((name) => wanted.includes(name));
  await Promise.all([0, 1].map(async () => {
    for (let name; (name = todo.shift()); ) {
      const from = Date.now();
      const p = await lanes[name]().catch((err) => { failures++; (lines[name] ??= []).push(`  ✖ aborted: ${err?.stack || err}`); });
      console.log(`\n${name} (${Math.round((Date.now() - from) / 1000)} s)\n${lines[name].join('\n')}`);
      await p?.browser.close();
    }
  }));
  const said = fs.readFileSync(logFile, 'utf8');
  if ([...signers.values()].some((s) => said.includes(s.secret))) { failures++; console.log('\n✖ the server log holds the secret of a link'); }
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
