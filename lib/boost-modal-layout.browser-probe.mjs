/**
 * Browser probe: does the boost dialog fit a phone, at every text size?
 *
 * WHY THIS EXISTS AS A COMMITTED FILE: on a Pixel 4 with Android's font size
 * turned up (reported 2026-12-04, two screenshots), the split list of the boost
 * dialog was wider than the dialog. The dialog card is `overflow-y-auto`, which
 * makes it scroll on x as well, so the whole card slid sideways: one screenshot
 * showed the names cut on the right and the amounts off screen, the other the
 * amounts with the names cut on the left, and the Amount and Your Name fields
 * moved with them. The rows themselves carried `min-w-0` and `truncate`, but
 * the column that holds them was a flex item of the payment-method row with the
 * default `min-width: auto`, so it could not be narrower than its widest
 * unbroken line — the full Lightning Address — and nothing below it could
 * truncate. Nothing about it shows at desktop width or at a 1.0 text scale.
 *
 *   npm run dev                                          # the dev server, on :3000
 *   node lib/boost-modal-layout.browser-probe.mjs
 *   PROBE_BASE=http://127.0.0.1:5150 PROBE_SHOTS=/some/dir node lib/boost-modal-layout.browser-probe.mjs
 *
 * It drives the dev-only fixture /sandbox/boost-modal (app/sandbox/boost-modal),
 * which renders the real BoostButton with fixed recipients under `.invalid`. No
 * wallet is ever connected: the fixture opens the wallet picker first, the
 * probe closes it, and that opens the boost dialog. It never presses Send.
 *
 * Two text-scale models, because they are different geometries:
 *  - `root`: a larger root font-size. Every rem grows — text, padding, icon
 *    boxes, `max-w-md`. This is how the other layout probes here scale.
 *  - `text`: every element's computed font-size (and px line-height) times the
 *    factor, inline, with the root left at 16px. Text grows, padding and
 *    icons do not. This is what the report's screenshots show — 12px icons and
 *    16px gutters around text about 1.5 times its size — so it is taken as
 *    what Android's font size did on that phone (read from the screenshots,
 *    not measured on a device). Chrome's own switch for it
 *    (`--blink-settings=accessibilityFontScaleFactor`) changes nothing in a
 *    headless desktop Chrome (measured 2026-12-04), so the probe applies it.
 *
 * Each run measures the boost dialog twice: as it opens, and again with the
 * markup a payment adds (a ✓ or ✗ beside each name, an error line under an
 * address, the red error box in the status part above the buttons) injected in the app's own
 * classes, because the report's screenshots were taken after a boost and no
 * test may pay. Two touch targets are measured too: the close button, at least 44
 * by 44 by hit test, and the fee's info icon, at least 24 by 24 (WCAG 2.5.8).
 *
 * The `fit` runs ask a second question (reported 2026-12-24, an iPhone 11: Send was cut in half at the
 * bottom of the screen): at five screen sizes, with one and with twelve recipients, as the dialog opens,
 * with a long error and after a payment, are the title, the close button, the message and the buttons all
 * inside the visible window, and does the middle part scroll to its end above them? At a text scale of 2
 * the fixed parts may not eat the window: then the whole card scrolls, and the probe scrolls it and checks
 * that the buttons come into view. Phone runs set the Home Screen app's insets, and one run each opens a
 * keyboard (a shorter window) with the Message field in focus.
 *
 * Phone widths use CDP `Emulation.setDeviceMetricsOverride` with `mobile: true`
 * (puppeteer's setViewport with isMobile, plus touch, so `pointer: coarse` holds).
 * That is safe here only because the probe also asserts `innerWidth` equals the
 * emulated width: with mobile emulation Chrome shrink-to-fits the layout
 * viewport as soon as the DOCUMENT overflows, and every rect is then measured
 * against the wrong width. A `mobile: false` pass at 393px cross-checks it.
 *
 * puppeteer-core is not a declared dependency — it resolves transitively through
 * lighthouse. `npm i -D puppeteer-core` if that ever stops being true.
 */
import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { findChrome, sandboxArgs } from './probe-chrome.mjs';

const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3000';
const SHOTS = process.env.PROBE_SHOTS || '';
const EXEC = process.env.CHROME_PATH || findChrome();
if (!EXEC) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}

// The case decides the recipients (see app/sandbox/boost-modal/BoostModalFixture.tsx)
// and the amount typed: seven digits is the widest amount cell a boost is likely to get.
const CASES = [
  { name: 'splits', amount: '321', expand: true },
  { name: 'long', amount: '1000000', expand: true },
  { name: 'single', amount: '1000000', expand: false },
  { name: 'lnaddress', amount: '321', expand: false },
];

const PHONES = [320, 360, 393, 412];
const SCALES = [
  { model: 'root', factor: 1.0 },
  { model: 'root', factor: 1.15 },
  { model: 'root', factor: 1.3 },
  { model: 'root', factor: 2.0 },
  { model: 'text', factor: 1.15 },
  { model: 'text', factor: 1.3 },
  { model: 'text', factor: 1.5 },
  { model: 'text', factor: 2.0 },
];

// PROBE_CASES=splits,long and PROBE_WIDTHS=320,393 narrow the matrix while iterating.
const only = (env, all, key) => (env ? all.filter((x) => env.split(',').includes(String(key(x)))) : all);
const RUNS = [];
for (const c of only(process.env.PROBE_CASES, CASES, (x) => x.name)) {
  for (const w of only(process.env.PROBE_WIDTHS, PHONES, (x) => x)) {
    for (const s of SCALES) RUNS.push({ c, w, h: 780, mobile: true, ...s });
  }
  RUNS.push({ c, w: 393, h: 851, mobile: false, model: 'text', factor: 1.5 });
  RUNS.push({ c, w: 1280, h: 800, mobile: false, model: 'root', factor: 1.0 });
}

// The `fit` runs. PROBE_FIT=0 leaves them out, PROBE_FIT=only runs nothing else.
const SCREENS = [
  { w: 320, h: 568, mobile: true, top: 20, bottom: 0 },
  { w: 375, h: 667, mobile: true, top: 20, bottom: 0 },
  { w: 390, h: 844, mobile: true, top: 47, bottom: 34 },
  { w: 414, h: 896, mobile: true, top: 48, bottom: 34 },
  { w: 1280, h: 800, mobile: false, top: 0, bottom: 0 },
];
const FIT = [];
for (const name of only(process.env.PROBE_CASES, ['report', 'many'], (x) => x)) {
  for (const s of only(process.env.PROBE_WIDTHS, SCREENS, (x) => x.w)) {
    for (const t of [{ model: 'root', factor: 1 }, { model: 'root', factor: 2 }, { model: 'text', factor: 2 }]) {
      FIT.push({ c: { name, amount: '50', expand: name === 'many' }, ...s, ...t, fit: true });
    }
  }
}
if (process.env.PROBE_FIT === 'only') RUNS.length = 0;
if (process.env.PROBE_FIT !== '0') RUNS.push(...FIT);
const PARALLEL = Number(process.env.PROBE_PARALLEL) || 6;
const KEYBOARD = 336;
const MIN_MIDDLE = 140; // min-h of the scrolling part, BoostButton.tsx

// A named profile, so a leftover check can tell this probe's Chrome from Chad's,
// and so it can be deleted after Browser.close.
const PROFILE = join(
  process.env.TMPDIR || tmpdir(),
  `chrome-${process.env.CLAUDE_CODE_SESSION_ID || process.pid}-boost-probe`
);

const browser = await puppeteer.launch({
  executablePath: EXEC,
  headless: 'new',
  userDataDir: PROFILE,
  // --mute-audio on every Chrome an agent starts. No 1.4 GB code-sign copy of
  // Chrome on macOS (measured 2026-11-11); puppeteer merges this list into its own.
  args: ['--mute-audio', '--disable-features=MacAppCodeSignClone', ...sandboxArgs(), '--disable-dev-shm-usage'],
});

if (SHOTS) mkdirSync(SHOTS, { recursive: true });

/**
 * The `text` model. Undoes an earlier pass, then reads every computed size
 * before it writes any, so an element that only inherits its size is not
 * scaled twice. The undo matters after a view change: React keeps some nodes,
 * and a new node under a kept, already-scaled parent would inherit the scaled
 * size and then be scaled again.
 */
async function scaleText(page, rootSelector, factor) {
  await page.evaluate(
    (sel, k) => {
      const root = document.querySelector(sel);
      if (!root) return;
      const els = [root, ...root.querySelectorAll('*')];
      for (const el of els) {
        if (!el.hasAttribute('data-probe-scaled')) continue;
        el.style.fontSize = '';
        el.style.lineHeight = '';
        el.removeAttribute('data-probe-scaled');
      }
      const sizes = els.map((el) => {
        const cs = getComputedStyle(el);
        return [parseFloat(cs.fontSize), cs.lineHeight];
      });
      els.forEach((el, i) => {
        const [fs, lh] = sizes[i];
        el.style.fontSize = `${fs * k}px`;
        if (lh.endsWith('px')) el.style.lineHeight = `${parseFloat(lh) * k}px`;
        el.setAttribute('data-probe-scaled', '');
      });
    },
    rootSelector,
    factor
  );
}

const WALLET = '[role="dialog"][aria-label="Connect a Lightning wallet"]';
const BOOST_CLOSE = 'button[aria-label="Close boost dialog"]';

const BOOST_SCROLL = '[data-boost-scroll]';
const BOOST_STATUS = '[data-boost-status]';

/** Horizontal overflow of one scroll container and what causes it: the dialog's card, or `partSel` inside it. */
function measureDialog(closeSel, partSel) {
  const anchor = document.querySelector(closeSel);
  const dialog = anchor && (anchor.closest('.overflow-y-auto') || anchor.closest('[role="dialog"]'));
  const card = partSel ? dialog?.querySelector(partSel) : dialog;
  if (!card) return { missing: true };
  const r = card.getBoundingClientRect();
  const cs = getComputedStyle(card);
  const padL = r.left + parseFloat(cs.borderLeftWidth);
  const padR = padL + card.clientWidth;
  const contL = padL + parseFloat(cs.paddingLeft);
  const contR = padR - parseFloat(cs.paddingRight);
  const label = (el) => {
    const cls = typeof el.className === 'string' ? el.className.split(/\s+/).slice(0, 4).join('.') : '';
    return `<${el.tagName.toLowerCase()}${cls ? '.' + cls : ''}> "${(el.textContent || '').trim().slice(0, 24)}"`;
  };
  // Outside the padding box: this is what makes the card scroll sideways. It
  // includes invisible boxes on purpose — an `invisible` tooltip still counts
  // toward the scrollable overflow.
  const scrolling = [];
  // Outside the content box: in-flow content that runs into the padding.
  const pastContent = [];
  for (const el of card.querySelectorAll('*')) {
    const b = el.getBoundingClientRect();
    if (b.width === 0 && b.height === 0) continue;
    if (b.left < padL - 0.5 || b.right > padR + 0.5) scrolling.push(label(el));
    else if (b.left < contL - 0.5 || b.right > contR + 0.5) {
      const es = getComputedStyle(el);
      // Not a fault: an absolute box (a tooltip, its arrow), and a box that
      // bleeds into the padding on purpose with a negative margin (the wallet
      // picker's 44px close button, pulled into the corner).
      const bleeds = parseFloat(es.marginLeft) < 0 || parseFloat(es.marginRight) < 0;
      if (es.position !== 'absolute' && !el.closest('.absolute') && !bleeds) pastContent.push(label(el));
    }
  }
  return {
    cardScrollW: card.scrollWidth,
    cardClientW: card.clientWidth,
    scrolling: scrolling.slice(0, 5),
    scrollingCount: scrolling.length,
    pastContent: pastContent.slice(0, 5),
    pastContentCount: pastContent.length,
  };
}

/** The split rows: each amount inside its row, each name with room to read. */
function measureRows(closeSel) {
  const card = document.querySelector(closeSel).closest('.overflow-y-auto');
  const box = [...card.querySelectorAll('div.bg-gray-800')].find((d) => d.firstElementChild?.textContent === 'Boosting');
  // A row is a rounded box whose last child is the amount column.
  const rows = box
    ? [...box.querySelectorAll('div.rounded-lg')].filter((d) => d.lastElementChild?.querySelector('.font-semibold'))
    : [];
  const boxR = box?.getBoundingClientRect();
  const out = rows.map((row) => {
    const rr = row.getBoundingClientRect();
    const amount = row.lastElementChild.getBoundingClientRect();
    const name = row.querySelector('span.text-sm.font-medium');
    const nb = name?.getBoundingClientRect();
    const addr = row.querySelector('.text-xs.text-gray-400, a.text-xs');
    const ab = addr?.getBoundingClientRect();
    return {
      text: (name?.textContent || '').trim().slice(0, 20),
      rowInBox: rr.left >= boxR.left - 0.5 && rr.right <= boxR.right + 0.5,
      amountInRow: amount.left >= rr.left - 0.5 && amount.right <= rr.right + 0.5,
      amountText: row.lastElementChild.firstElementChild?.textContent || '',
      nameW: nb ? Math.round(nb.width) : null,
      // The address and the amount must not overlap, whether they share a line
      // or the amount has wrapped under the name.
      addrClear:
        !ab ||
        ab.right <= amount.left + 0.5 ||
        ab.left >= amount.right - 0.5 ||
        ab.bottom <= amount.top + 0.5 ||
        ab.top >= amount.bottom - 0.5,
    };
  });
  return { boxFound: !!box, rows: out };
}

/** The two small controls whose size this change touched. */
function measureTargets(closeSel) {
  const size = (el) => {
    if (!el) return null;
    const b = el.getBoundingClientRect();
    return { w: Math.round(b.width), h: Math.round(b.height) };
  };
  const card = document.querySelector(closeSel).closest('.overflow-y-auto');
  const info = [...card.querySelectorAll('.group')].find((g) => g.querySelector('svg') && g.textContent.includes('This small fee'));
  // The box is not the tap area: until 2026-12-25 the scrolling part covered the button's lower 8px. So ask
  // at each point which element a tap reaches.
  const close = document.querySelector(closeSel);
  const b = close.getBoundingClientRect();
  const hits = (x, y) => close.contains(document.elementFromPoint(x, y));
  const run = (n, at) => Array.from({ length: Math.floor(n) }, (_, i) => at(i + 0.5)).filter(Boolean).length;
  const tap = {
    w: run(b.width, (d) => hits(b.left + d, b.top + b.height / 2)),
    h: run(b.height, (d) => hits(b.left + b.width / 2, b.top + d)),
  };
  return { close: size(close), info: size(info), tap };
}

/**
 * What a boost adds to the dialog, in the app's own classes (BoostButton.tsx):
 * a status mark in each split row's name line, an error line under the first
 * row's address, and the error box above the buttons. Both texts carry a long
 * unbroken token, as a real LNURL or relay error can.
 */
function injectPaid(closeSel) {
  const card = document.querySelector(closeSel).closest('.overflow-y-auto');
  const token = 'https://example.invalid/.well-known/lnurlp/an-extremely-long-wallet-name-for-layout-tests';
  const box = [...card.querySelectorAll('div.bg-gray-800')].find((d) => d.firstElementChild?.textContent === 'Boosting');
  const rows = box
    ? [...box.querySelectorAll('div.rounded-lg')].filter(
        (d) => d.lastElementChild?.querySelector('.font-semibold') && !d.classList.contains('relative')
      )
    : [];
  rows.forEach((row, i) => {
    const nameLine = row.querySelector('span.text-sm.font-medium')?.parentElement;
    if (!nameLine) return;
    const mark = document.createElement('span');
    mark.className = 'flex items-center gap-1 text-xs flex-shrink-0';
    mark.innerHTML = i === 0 ? '<span class="text-red-400">✗</span>' : '<span class="text-green-400">✓</span>';
    nameLine.appendChild(mark);
    if (i === 0) {
      const err = document.createElement('span');
      err.className = 'text-xs text-red-400 mt-1';
      err.textContent = `LNURL request failed: ${token}`;
      nameLine.parentElement.appendChild(err);
    }
  });
  const errBox = document.createElement('div');
  errBox.className = 'p-3 bg-red-900/50 border border-red-700 rounded-lg text-red-200 text-sm';
  errBox.textContent = `Lightning Address payment failed: ${token}`;
  card.querySelector('[data-boost-status]').appendChild(errBox);
}

/** The fixed part in one state, in the app's own classes: `error`, or `paid` (the longest result line). */
function injectState(state) {
  const status = document.querySelector('[data-boost-status]');
  status.replaceChildren();
  const add = (tag, className, text) => {
    const el = document.createElement(tag);
    el.className = className;
    el.textContent = text;
    status.appendChild(el);
  };
  if (state === 'error') {
    add(
      'div',
      'p-3 bg-red-900/50 border border-red-700 rounded-lg text-red-200 text-sm',
      'Payment failed. ' + 'The wallet answered: no route to the node of this recipient, and the retry failed too. '.repeat(6)
    );
    return;
  }
  add(
    'p',
    'w-full text-sm text-yellow-200 flex items-start gap-2',
    'Boost sent, but 2 recipients were not paid, and 1 payment could not be confirmed and may have been paid. The list above shows which. Check your wallet before you send again.'
  );
  add('p', 'w-full text-xs text-gray-400', 'The 2 sat StableKraft fee was not confirmed.');
  add('div', 'p-3 bg-green-900/50 border border-green-700 rounded-lg text-green-200 text-sm', 'Boost posted to Nostr successfully!');
  const buttons = [...document.querySelectorAll('[data-boost-actions] button')];
  buttons[0].remove(); // the page is thrown away after this: React never renders it again
  buttons[1].textContent = 'Done';
}

/** Where the parts of the boost dialog are, against the window minus the insets. */
function measureFit(insets) {
  const dialog = document.querySelector('[role="dialog"][aria-labelledby="sk-boost-title"]');
  const middle = dialog.querySelector('[data-boost-scroll]');
  const status = dialog.querySelector('[data-boost-status]');
  const top = insets.top;
  const bottom = window.innerHeight - insets.bottom;
  const inView = (el) => {
    const b = el.getBoundingClientRect();
    const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2);
    return b.height > 0 && b.top >= top - 0.5 && b.bottom <= bottom + 0.5 && !!hit && (el === hit || el.contains(hit));
  };
  const buttons = [...dialog.querySelectorAll('[data-boost-actions] button')];
  const read = () => ({
    title: inView(document.getElementById('sk-boost-title')),
    close: inView(dialog.querySelector('button[aria-label="Close boost dialog"]')),
    buttons: buttons.every(inView),
    // The first message counts: a very long one scrolls in its own box.
    status: !status.firstElementChild || (() => {
      const m = status.firstElementChild.getBoundingClientRect();
      const box = status.getBoundingClientRect();
      return m.top >= box.top - 0.5 && box.top >= top - 0.5 && box.bottom <= bottom + 0.5 && box.height >= Math.min(m.height, 40);
    })(),
  });
  const out = {
    titleText: document.getElementById('sk-boost-title').textContent,
    names: buttons.map((b) => b.textContent.trim()),
    cardScrolls: dialog.scrollHeight - dialog.clientHeight > 1,
    middleScrolls: middle.scrollHeight - middle.clientHeight > 1,
    middleH: Math.round(middle.clientHeight),
    over: middle.scrollHeight - middle.clientHeight,
    first: read(),
  };
  // At the end of the scroll the last content is clear of the buttons, and nothing pinned has moved.
  middle.scrollTop = middle.scrollHeight;
  dialog.scrollTop = dialog.scrollHeight;
  const last = [...middle.children].filter((el) => getComputedStyle(el).position !== 'sticky').pop().getBoundingClientRect();
  out.lastClear = last.bottom <= buttons[0].getBoundingClientRect().top && last.bottom <= middle.getBoundingClientRect().bottom + 0.5;
  out.end = read();
  middle.scrollTop = 0;
  dialog.scrollTop = 0;
  return out;
}

const results = [];

// Each worker has its own context, with one page at a time: a second page in the same window makes the
// first a background tab, which Chrome slows down. Its cache keeps the dev server's large scripts.
async function measureRun(run, context) {
  const page = await context.newPage();
  // The pages run side by side, and each must act as the one in front.
  const cdp = await page.createCDPSession();
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true });
  await page.setViewport({
    width: run.w,
    height: run.h,
    deviceScaleFactor: SHOTS ? 2 : 1,
    isMobile: run.mobile,
    hasTouch: run.mobile,
  });
  const tag = `${run.fit ? 'fit ' : ''}${run.c.name} ${run.w}${run.fit ? `x${run.h}` : ''}${run.mobile ? 'm' : 'd'} ${run.model}×${run.factor}`;
  const r = { tag, run };
  try {
    // A fit run is signed in, by the stored user only: no key, so no relay list is read, and `nip05`, so
    // the server's session is not asked for. The Nostr row then has one line. The other runs are signed out.
    await page.evaluateOnNewDocument((fit) => {
      if (!fit) return localStorage.clear();
      localStorage.setItem('nostr_user', JSON.stringify({ id: 'probe', displayName: 'Probe' }));
      localStorage.setItem('nostr_login_type', 'nip05');
    }, !!run.fit);
    await page.goto(`${BASE}/sandbox/boost-modal?case=${run.c.name}`, { waitUntil: 'load', timeout: 90000 });
    if (run.fit) {
      await page.addStyleTag({ content: `:root{--safe-area-inset-top:${run.top}px;--safe-area-inset-bottom:${run.bottom}px} nextjs-portal{display:none}` }); // the dev badge lies over the buttons
    }
    if (run.model === 'root' && run.factor !== 1) {
      // After goto, never evaluateOnNewDocument: navigation replaces the
      // document a style was appended to.
      await page.addStyleTag({ content: `html { font-size: ${16 * run.factor}px !important; }` });
    }

    // 1. The wallet picker, which opens first, in both of its views.
    await page.waitForSelector(WALLET, { timeout: 30000 });
    if (run.model === 'text') await scaleText(page, WALLET, run.factor);
    await new Promise((res) => setTimeout(res, 150));
    r.picker = await page.evaluate(measureDialog, `${WALLET} button[aria-label="Close"]`);
    await page.evaluate((sel) => {
      [...document.querySelectorAll(`${sel} button`)].find((b) => b.textContent.includes('Nostr Wallet Connect'))?.click();
    }, WALLET);
    await page.waitForSelector(`${WALLET} textarea`, { timeout: 10000 });
    if (run.model === 'text') await scaleText(page, WALLET, run.factor);
    await new Promise((res) => setTimeout(res, 150));
    r.nwc = await page.evaluate(measureDialog, `${WALLET} button[aria-label="Close"]`);
    await page.click(`${WALLET} button[aria-label="Close"]`);

    // 2. Closing the picker opens the boost dialog.
    await page.waitForSelector(BOOST_CLOSE, { timeout: 15000 });
    const amountSel = `input[type="number"]`;
    await page.click(amountSel, { clickCount: 3 });
    await page.type(amountSel, run.c.amount);
    if (run.c.expand) {
      await page.evaluate((sel) => {
        const card = document.querySelector(sel).closest('.overflow-y-auto');
        [...card.querySelectorAll('button[type="button"]')].find((b) => b.textContent.includes('recipients'))?.click();
      }, BOOST_CLOSE);
    }
    await new Promise((res) => setTimeout(res, 200));
    await page.evaluate((sel) => {
      document.querySelector(sel).closest('.overflow-y-auto').setAttribute('data-probe-boost', '');
    }, BOOST_CLOSE);
    if (run.model === 'text') await scaleText(page, '[data-probe-boost]', run.factor);
    await new Promise((res) => setTimeout(res, 200));

    if (run.fit) {
      r.targets = await page.evaluate(measureTargets, BOOST_CLOSE);
      r.states = {};
      for (const state of ['open', 'error', 'paid']) {
        if (state !== 'open') {
          await page.evaluate(injectState, state);
          if (run.model === 'text') await scaleText(page, '[data-probe-boost]', run.factor);
          await new Promise((res) => setTimeout(res, 100));
        }
        if (SHOTS) await page.screenshot({ path: join(SHOTS, `fit-${run.c.name}-${run.w}x${run.h}-${run.model}${run.factor}-${state}.png`) });
        r.states[state] = await page.evaluate(measureFit, { top: run.top, bottom: run.bottom });
        if (state === 'open' && run.mobile) {
          // The keyboard: a tap in Message, then a shorter window, then typing.
          await page.evaluate(() => document.querySelector('[data-boost-scroll] textarea').scrollIntoView({ block: 'nearest' }));
          await page.tap('[data-boost-scroll] textarea');
          await page.setViewport({ width: run.w, height: run.h - KEYBOARD, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true });
          await page.keyboard.type('Hello from the probe');
          await new Promise((res) => setTimeout(res, 300));
          r.keyboard = await page.evaluate(() => {
            const field = document.activeElement;
            const f = field.getBoundingClientRect();
            const m = document.querySelector('[data-boost-scroll]').getBoundingClientRect();
            const line = parseFloat(getComputedStyle(field).lineHeight) + parseFloat(getComputedStyle(field).paddingTop);
            const x = f.left + f.width / 2;
            return { tag: field.tagName, innerH: innerHeight, top: f.top, bottom: f.bottom, fits: f.height + 32 <= m.height, middleTop: m.top, middleBottom: m.bottom, hit: document.elementFromPoint(x, f.top + line / 2) === field };
          });
          if (SHOTS) await page.screenshot({ path: join(SHOTS, `fit-${run.c.name}-${run.w}x${run.h}-${run.model}${run.factor}-keyboard.png`) });
          await page.setViewport({ width: run.w, height: run.h, deviceScaleFactor: SHOTS ? 2 : 1, isMobile: true, hasTouch: true });
          await new Promise((res) => setTimeout(res, 100));
        }
      }
      r.middle = await page.evaluate(measureDialog, BOOST_CLOSE, BOOST_SCROLL);
      return r;
    }
    r.boost = await page.evaluate(measureDialog, BOOST_CLOSE);
    r.middle = await page.evaluate(measureDialog, BOOST_CLOSE, BOOST_SCROLL);
    r.rows = await page.evaluate(measureRows, BOOST_CLOSE);
    r.targets = await page.evaluate(measureTargets, BOOST_CLOSE);
    r.page = await page.evaluate(() => ({
      innerW: window.innerWidth,
      docScrollW: document.documentElement.scrollWidth,
      docClientW: document.documentElement.clientWidth,
    }));
    const shot = async (suffix) => {
      if (!SHOTS) return;
      await page.evaluate((sel) => {
        const card = document.querySelector(sel).closest('.overflow-y-auto');
        const box = [...card.querySelectorAll('div.bg-gray-800')].find((d) => d.firstElementChild?.textContent === 'Boosting');
        card.querySelector('[data-boost-scroll]').scrollTop = box ? box.offsetTop - 8 : 0;
      }, BOOST_CLOSE);
      const file = `${run.c.name}-${run.w}${run.mobile ? '' : '-desktop'}-${run.model}${run.factor}${suffix}.png`;
      await page.screenshot({ path: join(SHOTS, file) });
    };
    await shot('');

    // 3. The same dialog after a boost: status marks, a row error, the error box.
    await page.evaluate(injectPaid, BOOST_CLOSE);
    if (run.model === 'text') await scaleText(page, '[data-probe-boost]', run.factor);
    await new Promise((res) => setTimeout(res, 150));
    r.boostPaid = await page.evaluate(measureDialog, BOOST_CLOSE);
    r.middlePaid = await page.evaluate(measureDialog, BOOST_CLOSE, BOOST_SCROLL);
    r.statusPaid = await page.evaluate(measureDialog, BOOST_CLOSE, BOOST_STATUS);
    r.rowsPaid = await page.evaluate(measureRows, BOOST_CLOSE);
    await shot('-paid');
  } catch (err) {
    r.error = String(err && err.message ? err.message : err).slice(0, 200);
  } finally {
    await page.close();
  }
  return r;
}

// Side by side, a few at a time. The first run goes alone: it makes the dev server compile the page once.
const queue = RUNS.map((run, i) => ({ run, i }));
const first = await browser.createBrowserContext();
const firstJob = queue.shift();
if (firstJob) results[firstJob.i] = await measureRun(firstJob.run, first);
await Promise.all(
  Array.from({ length: PARALLEL }, async (_, n) => {
    const context = n === 0 ? first : await browser.createBrowserContext();
    for (let job = queue.shift(); job; job = queue.shift()) results[job.i] = await measureRun(job.run, context);
  })
);

// Browser.close, then wait for the process to exit, then delete the profile.
await browser.close();
rmSync(PROFILE, { recursive: true, force: true });

let failed = 0;
for (const r of results) {
  const fails = [];
  const check = (ok, msg) => {
    if (!ok) fails.push(msg);
  };
  if (r.error) {
    fails.push(`error: ${r.error}`);
  } else if (r.run.fit) {
    check(r.states.open.titleText === (r.run.c.name === 'report' ? 'Sending 50 sats ⚡' : 'Splitting 50 sats to 12 recipients ⚡'), `title "${r.states.open.titleText}"`);
    check(r.middle.cardScrollW <= r.middle.cardClientW, `the middle part scrolls sideways (${r.middle.cardScrollW} > ${r.middle.cardClientW})`);
    for (const [state, f] of Object.entries(r.states)) {
      check(f.names.join() === (state === 'paid' ? 'Done' : 'Cancel,Send 50 sats'), `${state}: buttons "${f.names.join()}"`);
      check(f.middleH >= MIN_MIDDLE, `${state}: the middle part is only ${f.middleH}px high`);
      check(f.lastClear, `${state}: the last content does not scroll clear of the buttons`);
      if (f.cardScrolls) {
        check(r.run.factor > 1, `${state}: the whole card scrolls at normal text size`);
        check(f.end.buttons, `${state}: the buttons do not scroll into view`);
      } else {
        for (const [when, seen] of [['', f.first], [' at the end of the scroll', f.end]]) {
          for (const [part, ok] of Object.entries(seen)) check(ok, `${state}: ${part} not in view${when}`);
        }
      }
    }
    if (r.run.c.name === 'report' && r.run.w === 414 && r.run.factor === 1) {
      check(!r.states.open.middleScrolls, 'open: one recipient does not fit without a scroll');
    }
    if (r.keyboard) {
      const k = r.keyboard;
      check(k.tag === 'TEXTAREA' && k.hit, `keyboard: the text in Message is not in view (${JSON.stringify(k)})`);
      check(!k.fits || (k.top >= k.middleTop - 0.5 && k.bottom <= k.middleBottom + 0.5), `keyboard: a part of the Message field is under the buttons (${JSON.stringify(k)})`);
    }
    r.note = Object.entries(r.states).map(([k, f]) => `${k} ${f.cardScrolls ? 'card scrolls' : `middle ${f.middleH}${f.middleScrolls ? ` +${f.over}` : ''}`}`).join(', ');
  } else {
    check(r.page.innerW === r.run.w, `innerWidth ${r.page.innerW} != emulated ${r.run.w} (shrink-to-fit?)`);
    check(r.page.docScrollW <= r.page.docClientW, `page scrolls sideways (${r.page.docScrollW} > ${r.page.docClientW})`);
    for (const [name, d] of [['picker', r.picker], ['nwc', r.nwc], ['boost', r.boost], ['boost middle', r.middle], ['boost after payment', r.boostPaid], ['boost middle after payment', r.middlePaid], ['boost messages after payment', r.statusPaid]]) {
      if (d.missing) {
        fails.push(`${name}: dialog not found`);
        continue;
      }
      check(d.cardScrollW <= d.cardClientW, `${name} scrolls sideways (${d.cardScrollW} > ${d.cardClientW}): ${d.scrolling.join(' | ')}`);
      check(d.scrollingCount === 0, `${name}: ${d.scrollingCount} boxes past the card edge: ${d.scrolling.join(' | ')}`);
      check(d.pastContentCount === 0, `${name}: ${d.pastContentCount} boxes past the content edge: ${d.pastContent.join(' | ')}`);
    }
    if (r.run.c.expand || r.run.c.name === 'single') {
      check(r.rows.boxFound && r.rows.rows.length > 0, `no split rows found`);
    }
    for (const [when, rows] of [['', r.rows.rows], [' (after payment)', r.rowsPaid.rows]]) {
      for (const row of rows) {
        check(row.rowInBox, `row "${row.text}" wider than the Boosting box${when}`);
        check(row.amountInRow, `amount "${row.amountText}" outside row "${row.text}"${when}`);
        check(row.addrClear, `address under the amount in row "${row.text}"${when}`);
        if (row.nameW !== null) check(row.nameW >= 40, `name "${row.text}" squeezed to ${row.nameW}px${when}`);
      }
    }
  }
  for (const [name, t] of Object.entries(r.targets ?? {})) {
    if (t === null) continue; // no fee row in the Lightning Address case
    const min = name === 'info' ? 24 : 44;
    check(t.w >= min && t.h >= min, `${name} target ${t.w}x${t.h} is under ${min}x${min}`);
  }
  console.log(`${fails.length ? 'FAIL' : 'PASS'} ${r.tag}${r.boost && !r.boost.missing ? `  boost ${r.boost.cardScrollW}/${r.boost.cardClientW}` : ''}${r.note ? `  ${r.note}` : ''}`);
  for (const f of fails) console.log('     ' + f);
  if (fails.length) failed++;
}

console.log(`\n${results.length - failed}/${results.length} runs pass`);
console.log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
process.exit(failed ? 1 : 0);
