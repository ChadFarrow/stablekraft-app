/**
 * npm run e2e:hydration
 *
 * A page is not drawn a second time because a script file came late (React error #418;
 * docs/http-responses.md, "The page sits in a keyed Fragment").
 *
 * The page's data names the script file of app/error.tsx, so React holds the page back until that file is
 * there. When it lands between two steps of React, a few ms, the React in Next 15.5 begins the PARENT of the
 * page again and does not move a host element's place in the HTML back. A normal load shows that about one
 * time in six on the live site (2026-12-26), and never on demand. So here step k of React waits for the
 * file, for k = 1 to STEPS.
 *
 * No database and nothing public: the standalone server of a PRODUCTION build, on loopback:
 *   NEXT_DIST_DIR=.next-build npm run build     (it reads Google Fonts, so not in here)
 * Needs Chrome (CHROME_PATH) and the port E2E_PORT (4060).
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { findChrome } from '../lib/probe-chrome.mjs';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-hydration-'));
const puppeteer = createRequire(path.join(ROOT, 'package.json'))('puppeteer-core');
const PORT = Number(process.env.E2E_PORT || 4060);
const APP = `http://127.0.0.1:${PORT}`;
const DIST = process.env.E2E_DIST || path.join(ROOT, '.next-build');
const PAGES = ['/', '/about', '/downloads', '/library', '/radio', '/settings'];
const STEPS = 16;

const cleanups = [];
let failures = 0;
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
  console.log(`  ${cond ? '✔' : '✖'} ${m}${cond ? '' : `\n      ${JSON.stringify(detail).slice(0, 600)}`}`);
};

/**
 * Runs in the page before its scripts. React's scheduler posts each step through a MessageChannel and ends a
 * step after 5 ms by `performance.now`. Step k waits for the file, and until then the clock stands still, so
 * the steps end at the same places in each run.
 */
function holdStep(k) {
  const Real = window.MessageChannel;
  const now = performance.now.bind(performance);
  let n = 0;
  performance.now = () => 1;
  const there = new Promise((r) => document.addEventListener('load', (e) => {
    if (e.target.src?.includes('/chunks/app/error-')) setTimeout(() => { performance.now = now; r(); }, 30);
  }, true));
  window.MessageChannel = function () {
    const c = new Real();
    const post = c.port2.postMessage.bind(c.port2);
    c.port2.postMessage = (m) => {
      if (++n !== k) return post(m);
      window.__held = true;
      there.then(() => post(m));
    };
    return c;
  };
}

/** One load. k = 0 holds nothing: it fills the cache, so that later only the one file is late. */
async function load(context, at, k) {
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (e) => errors.push(String(e?.message ?? e).slice(0, 90)));
  const cdp = await page.createCDPSession();
  await cdp.send('Network.enable');
  await cdp.send('Network.setBypassServiceWorker', { bypass: true });
  let release = null;
  if (k) {
    await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*/chunks/app/error-*' }] });
    cdp.on('Fetch.requestPaused', ({ requestId }) => { release = () => cdp.send('Fetch.continueRequest', { requestId }); });
    await page.evaluateOnNewDocument(holdStep, k);
  }
  await cdp.send('Page.navigate', { url: APP + at }); // not page.goto: the load ends only after the file
  const held = k > 0 && (await until(() => page.evaluate(() => !!window.__held).catch(() => false), 3_000, 50));
  await until(() => !k || release, 5_000, 50);
  await release?.();
  const live = await until(() => page.evaluate(() => Object.keys(document.querySelector('main') ?? {}).some((x) => x.startsWith('__react'))).catch(() => false), 15_000);
  await sleep(300);
  await page.close();
  return { held: held && !!release, live, errors };
}

async function main() {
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
      ...process.env, NODE_ENV: 'production', PORT: String(PORT), HOSTNAME: '127.0.0.1',
      DATABASE_URL: 'postgresql://nobody@127.0.0.1:9/none', // the server reads none for these pages; their own requests fail, and that is no matter here
      ADMIN_SECRET: crypto.randomBytes(24).toString('hex'), SESSION_SECRET: crypto.randomBytes(48).toString('base64'),
      // No socket beyond this machine: the server of a test posts nothing to a public host.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
    },
  });
  cleanups.push(['stop the server', () => server.kill('SIGTERM')]);
  if (!(await until(() => fetch(`${APP}/api/version`).then((r) => r.ok, () => false), 60_000, 300))) throw new Error(`the server did not start: ${fs.readFileSync(logFile, 'utf8').slice(-1000)}`);
  if (!fs.readFileSync(logFile, 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');
  check(/\/chunks\/app\/error-[^"]+\.js/.test(await (await fetch(`${APP}/about`)).text()), 'the page names the script file of app/error.tsx');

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
  await Promise.all(PAGES.map(async (at) => {
    const context = await browser.createBrowserContext();
    await load(context, at, 0);
    const [free, dead, twice] = [[], [], []];
    for (let k = 1; k <= STEPS; k++) {
      const r = await load(context, at, k);
      if (!r.held) free.push(k);
      if (!r.live) dead.push(k);
      if (r.errors.length) twice.push(`step ${k}: ${r.errors.join(' | ')}`);
    }
    await context.close();
    check(free.length === 0, `${at}: each of ${STEPS} steps waited for the file`, free);
    check(dead.length === 0, `${at}: the page became live each time`, dead);
    check(twice.length === 0, `${at}: and it was drawn once`, twice);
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
