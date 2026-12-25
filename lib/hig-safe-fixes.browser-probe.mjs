/**
 * Browser probe: the 12 safe fixes of the Apple HIG audit of 2026-12-10 (S1-S12).
 *
 *   npm run dev -- -p 3001                     # or dev:isolated
 *   PROBE_BASE=http://127.0.0.1:3001 node lib/hig-safe-fixes.browser-probe.mjs
 *   PROBE_BASE=https://stablekraft.app PROBE_LAYOUT_ONLY=1 node lib/hig-safe-fixes.browser-probe.mjs
 *
 * The second form reads production and prints only the block positions that must not move
 * (the player bar and Now Playing), to compare with a local run. It writes nothing: the
 * player bar is seeded in this probe's own throwaway browser profile (IndexedDB resume
 * state), and no sign-in, favourite, boost or payment is made.
 *
 * What it asserts, by measuring (each line names its finding):
 *  - S4/S5 the player bar: prev/next 40x40, play 52x52 with a 28x28 glyph, at 100% and 200%
 *    root font; every bar button has a name; the bar is 89px + the bottom inset at 100%.
 *  - S2 home card heart: the 32px circle is the button (hit test 3px inside its left edge).
 *  - S12/S3/S1 Now Playing: role=dialog, focus inside with no ring on open, the heart button fills its circle,
 *    a 44px tall scrubber (role=slider) whose drag and arrow keys seek (real, muted
 *    playback; SKIP when the audio host cannot be reached), Escape closes.
 *  - S9/S6 the user menu: aria-expanded, Escape closes it and focuses the trigger; the
 *    sign-in sheet is a dialog with focus inside, a 44x44 close, Tab stays inside, Escape
 *    closes it.
 *  - S8 the Boost sheet (the /sandbox/boost-modal fixture; no wallet, Send is blocked):
 *    role=dialog, max-height 100dvh minus the margins and insets, Escape closes it.
 *  - S10 Reduce Motion stops the marquee.
 *  - S11 every `.sk-hit` / `.sk-hit-y` control on six pages (home, an album, its publisher,
 *    a playlist, search, settings): a tap 21px above and below its
 *    centre lands on it, and its own centre is not covered by a neighbour's extension.
 *
 * Phone: CDP `Emulation.setDeviceMetricsOverride` with `mobile: true`, 390x844 and 375x667,
 * insets set as `--safe-area-inset-*` after `goto` (mobile-layout skill). Chrome starts
 * with --mute-audio. puppeteer-core resolves through lighthouse (not a declared dependency).
 */
import { rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { findChrome, sandboxArgs } from './probe-chrome.mjs';

const BASE = process.env.PROBE_BASE || 'http://127.0.0.1:3000';
const LAYOUT_ONLY = process.env.PROBE_LAYOUT_ONLY === '1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let failures = 0;
const results = [];
function check(ok, label, detail = '') {
  if (!ok) failures++;
  results.push(`${ok ? 'PASS' : 'FAIL'} ${label}${detail ? ` — ${detail}` : ''}`);
}
function skip(label, why) {
  results.push(`SKIP ${label} — ${why}`);
}
function info(label, value) {
  results.push(`INFO ${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}`);
}

const profile = join(process.env.TMPDIR || tmpdir(), `chrome-${process.env.CLAUDE_CODE_SESSION_ID || process.pid}-hig`);
const browser = await puppeteer.launch({
  executablePath: (process.env.CHROME_PATH || findChrome()) ?? undefined,
  headless: true,
  userDataDir: profile,
  args: [...sandboxArgs(), '--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required'],
});

async function phone(page, { w = 390, h = 844 } = {}) {
  const cdp = await page.createCDPSession();
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 3, mobile: true });
  await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
  return cdp;
}

async function insets(page, top, bottom, font = 1) {
  await page.addStyleTag({
    content: `:root{--safe-area-inset-top:${top}px;--safe-area-inset-bottom:${bottom}px}${font !== 1 ? `html{font-size:${16 * font}px}` : ''}`,
  });
  await sleep(300);
}

/** Seeds the "resume where you left off" record so the player bar shows, paused. */
async function seedPlayer(page) {
  const res = await page.evaluate(async () => {
    const r = await fetch('/api/albums-fast?limit=3');
    const j = await r.json();
    const a = (j.albums || []).find((x) => x.tracks?.some((t) => t.url)) || j.albums?.[0];
    if (!a) return { ok: false };
    const session = {
      version: 3,
      currentTrackIndex: 0,
      timestamp: Date.now(),
      album: {
        title: a.title, artist: a.artist, coverArt: a.coverArt, id: a.id, feedId: a.feedId,
        tracks: a.tracks.filter((t) => t.url).slice(0, 3).map((t) => ({ id: t.id, title: t.title, url: t.url, artist: a.artist, duration: t.duration, image: t.image })),
      },
    };
    await new Promise((resolve, reject) => {
      const open = indexedDB.open('StableKraftDB');
      open.onupgradeneeded = () => {
        if (!open.result.objectStoreNames.contains('keyValueStore')) open.result.createObjectStore('keyValueStore');
      };
      open.onerror = () => reject(open.error);
      open.onsuccess = () => {
        const db = open.result;
        const tx = db.transaction('keyValueStore', 'readwrite');
        tx.objectStore('keyValueStore').put(session, 'audioPlayerState');
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    });
    return { ok: true, title: a.title };
  });
  await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
  await page.waitForFunction(() => document.documentElement.hasAttribute('data-player'), { timeout: 30000 }).catch(() => {});
  await sleep(800);
  return res;
}

function measureBar() {
  const bar = [...document.querySelectorAll('div')].find(
    (d) => d.style.position === 'fixed' && d.style.zIndex === '50' && d.getBoundingClientRect().height < 300
  );
  if (!bar) return null;
  const vis = [...bar.querySelectorAll('button')].filter((b) => b.getBoundingClientRect().width > 0);
  const box = (el) => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; };
  const prev = vis.find((b) => b.getAttribute('aria-label') === 'Previous track');
  const next = vis.find((b) => b.getAttribute('aria-label') === 'Next track');
  const play = vis.find((b) => /^(Play|Pause|Loading)$/.test(b.getAttribute('aria-label') || ''));
  const r = bar.getBoundingClientRect();
  return {
    top: Math.round(r.top), h: Math.round(r.height),
    unnamed: vis.filter((b) => !(b.getAttribute('aria-label') || b.title || b.textContent.trim())).length,
    prev: prev && box(prev), next: next && box(next), play: play && box(play),
    glyph: play && box(play.querySelector('svg')),
  };
}

try {
  // ---------------------------------------------------------------- S4 / S5: the player bar
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  await phone(page);
  await page.goto(`${BASE}/`, { waitUntil: 'domcontentloaded', timeout: 120000 });
  const seeded = await seedPlayer(page);
  check(seeded.ok, 'seeded the player bar', seeded.title || 'no album with a track url');

  for (const [w, h] of [[390, 844], [375, 667]]) {
    for (const bottom of [0, 34]) {
      await phone(page, { w, h });
      await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
      await page.waitForFunction(() => document.documentElement.hasAttribute('data-player'), { timeout: 30000 }).catch(() => {});
      await insets(page, bottom ? 59 : 0, bottom);
      const m = await page.evaluate(measureBar);
      info(`bar ${w}x${h} inset ${bottom}`, m);
      if (LAYOUT_ONLY) continue;
      check(m && m.h === 89 + bottom, `S4 bar ${w}x${h} inset ${bottom}: height 89+${bottom}`, `got ${m?.h}`);
      check(m && m.prev?.w === 40 && m.prev?.h === 40 && m.next?.w === 40 && m.play?.w === 52 && m.play?.h === 52,
        `S4 bar ${w}x${h} inset ${bottom}: prev/next 40, play 52`, JSON.stringify({ p: m?.prev, n: m?.next, pl: m?.play }));
      check(m && m.unnamed === 0, `S5 bar ${w}x${h}: every button has a name`, `${m?.unnamed} unnamed`);
    }
  }
  if (!LAYOUT_ONLY) {
    await phone(page);
    await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-player'), { timeout: 30000 }).catch(() => {});
    await insets(page, 59, 34, 2);
    const m = await page.evaluate(measureBar);
    info('bar at 200% text', m);
    check(m && m.prev?.w === 40 && m.next?.w === 40 && m.play?.w === 52, 'S4 200% text: prev/next stay 40, play 52', JSON.stringify(m));
    check(m && m.glyph?.w === 28 && m.glyph?.h === 28, 'S4 200% text: the play glyph stays 28x28', JSON.stringify(m?.glyph));
  }

  // ---------------------------------------------------------------- S2: the home card heart
  if (!LAYOUT_ONLY) {
    await phone(page);
    await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
    await page.waitForSelector('.favorite-button', { timeout: 60000 });
    const card = await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.favorite-button')].find((b) => b.parentElement?.className.includes('w-8 h-8'));
      if (!btn) return null;
      btn.scrollIntoView({ block: 'center' });
      return true;
    });
    await sleep(400);
    const hit = card && (await page.evaluate(() => {
      const btn = [...document.querySelectorAll('.favorite-button')].find((b) => b.parentElement?.className.includes('w-8 h-8'));
      const c = btn.parentElement.getBoundingClientRect();
      const b = btn.getBoundingClientRect();
      const at = document.elementFromPoint(c.left + 3, c.top + c.height / 2);
      return { circle: Math.round(c.width), button: [Math.round(b.width), Math.round(b.height)], edgeHitsButton: !!at && btn.contains(at), icon: getComputedStyle(btn.querySelector('svg')).color };
    }));
    check(hit && hit.button[0] === 32 && hit.button[1] === 32 && hit.edgeHitsButton, 'S2 card heart: the 32px circle is the button', JSON.stringify(hit));
    check(hit && hit.icon === 'rgb(156, 163, 175)', 'card heart icon keeps its grey', hit?.icon);
  }

  // ---------------------------------------------------------------- S12 / S3 / S1: Now Playing
  {
    await phone(page);
    await page.reload({ waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
    await page.waitForFunction(() => document.documentElement.hasAttribute('data-player'), { timeout: 30000 }).catch(() => {});
    await insets(page, 59, 34);
    let playing = false;
    if (!LAYOUT_ONLY) {
      // Real, muted playback, so a seek can be read back from the media element.
      await page.evaluate(() => [...document.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === 'Play' && b.getBoundingClientRect().width > 0)?.click());
      playing = await page.waitForFunction(() => [...document.querySelectorAll('audio')].some((a) => a.currentTime > 1 && a.duration > 20), { timeout: 45000 }).then(() => true, () => false);
    }
    await page.evaluate(() => { const img = [...document.querySelectorAll('img')].find((i) => i.style.width === '56px'); img?.parentElement?.click(); });
    await page.waitForSelector('[role="dialog"][aria-label="Now playing"]', { timeout: 10000 }).catch(() => {});
    await sleep(800);
    const np = await page.evaluate(() => {
      const dialog = document.querySelector('[role="dialog"][aria-label="Now playing"]');
      // The fallback finds the same blocks in the markup before this change (PROBE_LAYOUT_ONLY on production).
      const d = dialog || document.querySelector('div.fixed.inset-0.z-50');
      const sl = d?.querySelector('[role="slider"]');
      const line = d?.querySelector('.relative.h-1.rounded-full');
      const box = (el) => { if (!el) return null; const r = el.getBoundingClientRect(); return { top: Math.round(r.top), h: Math.round(r.height), w: Math.round(r.width), left: Math.round(r.left) }; };
      const heart = d?.querySelector('.favorite-button');
      const heartWrap = heart?.parentElement;
      const labels = d?.querySelector('.flex.justify-between.text-sm');
      const transport = d?.querySelector('[aria-label="Previous track"]')?.parentElement;
      return {
        dialog: !!dialog, modal: dialog?.getAttribute('aria-modal'),
        focus: document.activeElement?.getAttribute('aria-label') || document.activeElement?.tagName,
        focusInside: !!dialog && dialog.contains(document.activeElement),
        // Tailwind's outline-none is a 2px solid TRANSPARENT outline, so read the colour too.
        focusRing: (() => { const el = document.activeElement; if (!el) return null; const c = getComputedStyle(el);
          return c.outlineStyle === 'none' || c.outlineWidth === '0px' || /rgba\(.*,\s*0\)|transparent/.test(c.outlineColor) ? 'none' : `${c.outlineStyle} ${c.outlineColor}`; })(),
        slider: box(sl), line: box(line), heart: box(heart),
        labels: box(labels), transport: box(transport), valuetext: sl?.getAttribute('aria-valuetext'),
        heartWrap: heartWrap && { w: heartWrap.clientWidth, h: heartWrap.clientHeight, outer: Math.round(heartWrap.getBoundingClientRect().width) },
      };
    });
    info('now playing blocks', { line: np.line, labels: np.labels, transport: np.transport });
    if (!LAYOUT_ONLY) {
      check(np.dialog && np.modal === 'true', 'S12 Now Playing is a modal dialog');
      check(np.focusInside, 'S12 focus moves into Now Playing', np.focus);
      check(np.focusRing === 'none', 'S12 no focus ring shows when Now Playing opens', np.focusRing);
      check(np.slider?.h === 44 && np.line?.h === 4, 'S1 scrubber: 44px target around the 4px line', JSON.stringify({ s: np.slider, l: np.line }));
      // The circle is 48px with a 2px border, so the button fills the 44px inside it.
      check(np.heart && np.heartWrap && np.heart.w === np.heartWrap.w && np.heart.h === np.heartWrap.h && np.heart.w >= 44,
        'S3 Now Playing heart: the button fills the 48px circle (44px inside its border)', JSON.stringify({ b: np.heart, c: np.heartWrap }));
      if (playing) {
        const read = () => page.evaluate(() => { const a = [...document.querySelectorAll('audio')].find((x) => !x.paused) || [...document.querySelectorAll('audio')].find((x) => x.currentTime > 0); return a ? { t: a.currentTime, d: a.duration } : null; });
        // Drag from 10% to 60% with the mouse (pointer events), then read the media time.
        const y = np.slider.top + np.slider.h / 2 - 14; // 14px above the line, still inside the 44px zone
        await page.mouse.move(np.line.left + np.line.w * 0.1, y);
        await page.mouse.down();
        await page.mouse.move(np.line.left + np.line.w * 0.35, y, { steps: 4 });
        await page.mouse.move(np.line.left + np.line.w * 0.6, y, { steps: 4 });
        await page.mouse.up();
        await sleep(1500);
        const afterDrag = await read();
        check(afterDrag && Math.abs(afterDrag.t / afterDrag.d - 0.6) < 0.05, 'S1 drag seeks to where the finger let go (60%)', JSON.stringify(afterDrag));
        const titleBefore = await page.evaluate(() => document.querySelector('[role="dialog"] h1')?.textContent);
        await page.focus('[role="dialog"] [role="slider"]');
        await page.keyboard.press('ArrowLeft');
        await page.keyboard.press('ArrowLeft');
        await sleep(1200);
        const afterKeys = await read();
        const titleAfter = await page.evaluate(() => document.querySelector('[role="dialog"] h1')?.textContent);
        check(afterKeys && afterDrag && afterDrag.t - afterKeys.t > 7 && afterDrag.t - afterKeys.t < 14, 'S1 two Left keys seek back about 10 s', JSON.stringify({ from: afterDrag?.t, to: afterKeys?.t }));
        check(titleBefore === titleAfter, 'S1 the arrows do not change the track', `${titleBefore} / ${titleAfter}`);
      } else {
        skip('S1 drag and keys seek', 'muted playback did not start (audio host not reachable?)');
      }
      // The user menu on Now Playing is portalled to <body>, outside the sheet's
      // aria-modal: it must be a modal of its own, take focus and keep Tab.
      const npTrigger = '[role="dialog"][aria-label="Now playing"] button[title="User Menu"]';
      if (await page.$(npTrigger)) {
        await page.click(npTrigger);
        await page.waitForSelector('#sk-user-menu', { timeout: 5000 }).catch(() => {});
        await sleep(300);
        const menu = await page.evaluate(() => {
          const m = document.getElementById('sk-user-menu');
          const sheet = document.querySelector('[role="dialog"][aria-label="Now playing"]');
          return {
            modal: m?.getAttribute('role') === 'dialog' && m?.getAttribute('aria-modal') === 'true' && !!m?.getAttribute('aria-label'),
            after: !!m && !!sheet && !!(sheet.compareDocumentPosition(m) & Node.DOCUMENT_POSITION_FOLLOWING),
            focusInside: !!m && m.contains(document.activeElement),
          };
        });
        check(menu.modal && menu.after, 'S9 the menu on Now Playing is a labelled modal above the sheet', JSON.stringify(menu));
        check(menu.focusInside, 'S9 focus moves into the menu on Now Playing');
        let out = 0;
        for (let i = 0; i < 12; i++) {
          await page.keyboard.press('Tab');
          if (!(await page.evaluate(() => !!document.getElementById('sk-user-menu')?.contains(document.activeElement)))) out++;
        }
        check(out === 0, 'S9 Tab stays inside the menu on Now Playing (12 presses)', `${out} outside`);
        await page.keyboard.press('Escape');
        await sleep(400);
        const back = await page.evaluate((t) => ({ menu: !!document.getElementById('sk-user-menu'), sheet: !!document.querySelector('[role="dialog"][aria-label="Now playing"]'), onTrigger: document.activeElement === document.querySelector(t) }), npTrigger);
        check(!back.menu && back.sheet && back.onTrigger, 'S9 Escape closes only the menu and focuses its trigger', JSON.stringify(back));
      } else {
        skip('S9 menu on Now Playing', 'no menu trigger inside the sheet');
      }
      await page.keyboard.press('Escape');
      await sleep(800);
      const closed = await page.evaluate(() => !document.querySelector('[role="dialog"][aria-label="Now playing"]'));
      check(closed, 'S12 Escape closes Now Playing');
      await page.evaluate(() => document.querySelectorAll('audio').forEach((a) => a.pause()));
    }
  }

  if (!LAYOUT_ONLY) {
    // -------------------------------------------------------------- S10: Reduce Motion
    const cdp = await phone(page);
    await cdp.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] });
    await sleep(300);
    const marquee = await page.evaluate(() => [...document.querySelectorAll('.animate-marquee')].map((e) => getComputedStyle(e).animationName));
    check(marquee.length > 0 && marquee.every((n) => n === 'none'), 'S10 Reduce Motion stops the marquee', JSON.stringify(marquee));
    await cdp.send('Emulation.setEmulatedMedia', { features: [] });

    // -------------------------------------------------------------- S9 / S6: menu and sign-in sheet
    await page.evaluate(() => window.scrollTo(0, 0));
    const trigger = 'button[title="User Menu"]';
    await page.click(trigger);
    await sleep(400);
    const expanded = await page.$eval(trigger, (b) => b.getAttribute('aria-expanded'));
    check(expanded === 'true', 'S9 the menu trigger says expanded', expanded);
    await page.keyboard.press('Escape');
    await sleep(400);
    const menuAfter = await page.evaluate((t) => ({ open: !!document.getElementById('sk-user-menu'), focusOnTrigger: document.activeElement === document.querySelector(t) }), trigger);
    check(!menuAfter.open && menuAfter.focusOnTrigger, 'S9 Escape closes the menu and focuses the trigger', JSON.stringify(menuAfter));

    await page.click(trigger);
    await sleep(400);
    await page.evaluate(() => [...document.querySelectorAll('#sk-user-menu button')].find((b) => /Sign in/i.test(b.textContent))?.click());
    await page.waitForSelector('[role="dialog"][aria-labelledby="sk-login-title"]', { timeout: 15000 }).catch(() => {});
    await sleep(600);
    const login = await page.evaluate(() => {
      const d = document.querySelector('[role="dialog"][aria-labelledby="sk-login-title"]');
      const close = d?.querySelector('button[aria-label="Close"]');
      const r = close?.getBoundingClientRect();
      return { dialog: !!d, focusInside: !!d && d.contains(document.activeElement), close: r && [Math.round(r.width), Math.round(r.height)] };
    });
    check(login.dialog, 'S6 the sign-in sheet is a modal dialog');
    check(login.focusInside, 'S6 focus moves into the sheet');
    check(login.close && login.close[0] === 44 && login.close[1] === 44, 'S6 the close button is 44x44', JSON.stringify(login.close));
    let outside = 0;
    for (let i = 0; i < 25; i++) {
      await page.keyboard.press('Tab');
      if (!(await page.evaluate(() => !!document.querySelector('[role="dialog"][aria-labelledby="sk-login-title"]')?.contains(document.activeElement)))) outside++;
    }
    check(outside === 0, 'S6 Tab stays inside the sheet (25 presses)', `${outside} outside`);
    await page.keyboard.press('Escape');
    await sleep(500);
    check(await page.evaluate(() => !document.querySelector('[role="dialog"][aria-labelledby="sk-login-title"]')), 'S6 Escape closes the sheet');
  }
  await ctx.close();

  if (!LAYOUT_ONLY) {
    // -------------------------------------------------------------- S8: the Boost sheet
    const bctx = await browser.createBrowserContext();
    const bp = await bctx.newPage();
    await phone(bp);
    await bp.goto(`${BASE}/sandbox/boost-modal?case=splits`, { waitUntil: 'load', timeout: 120000 });
    const WALLET = '[role="dialog"][aria-label="Connect a Lightning wallet"]';
    const ok = await bp.waitForSelector(WALLET, { timeout: 30000 }).then(() => true, () => false);
    if (ok) {
      await bp.click(`${WALLET} button[aria-label="Close"]`);
      await bp.waitForSelector('button[aria-label="Close boost dialog"]', { timeout: 15000 });
      await sleep(600);
      const boost = await bp.evaluate(() => {
        const d = document.querySelector('[role="dialog"][aria-labelledby="sk-boost-title"]');
        return { dialog: !!d, modal: d?.getAttribute('aria-modal'), maxH: d && getComputedStyle(d).maxHeight, inner: innerHeight, insets: ['top', 'bottom'].reduce((n, e) => n + (parseFloat(getComputedStyle(document.documentElement).getPropertyValue(`--safe-area-inset-${e}`)) || 0), 0), focusInside: !!d && d.contains(document.activeElement) };
      });
      check(boost.dialog && boost.modal === 'true', 'S8 the Boost sheet is a modal dialog');
      check(parseFloat(boost.maxH) > 0 && Math.abs(parseFloat(boost.maxH) - (boost.inner - 32 - boost.insets)) < 1, 'S8 max-height is 100dvh minus the margins and insets', `${boost.maxH} of ${boost.inner}`);
      check(boost.focusInside, 'S8 focus moves into the sheet');
      await bp.keyboard.press('Escape');
      await sleep(500);
      check(await bp.evaluate(() => !document.querySelector('[role="dialog"][aria-labelledby="sk-boost-title"]')), 'S8 Escape closes the Boost sheet');
    } else {
      skip('S8 the Boost sheet', 'the /sandbox/boost-modal fixture did not open (it is dev-only)');
    }
    await bctx.close();

    // -------------------------------------------------------------- S11: hit areas on six pages
    const hctx = await browser.createBrowserContext();
    const hp = await hctx.newPage();
    await phone(hp);
    const albumHref = await (async () => {
      await hp.goto(`${BASE}/`, { waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
      await hp.waitForSelector('a[href^="/album/"]', { timeout: 60000 }).catch(() => {});
      return hp.evaluate(() => document.querySelector('a[href^="/album/"]')?.getAttribute('href'));
    })();
    const publisherHref = albumHref
      ? await (async () => {
          await hp.goto(`${BASE}${albumHref}`, { waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
          await hp.waitForSelector('a[href^="/publisher/"]', { timeout: 30000 }).catch(() => {});
          return hp.evaluate(() => document.querySelector('a[href^="/publisher/"]')?.getAttribute('href'));
        })()
      : null;
    check(!!albumHref, 'S11 found an album page to measure', albumHref || 'none');
    check(!!publisherHref, 'S11 found a publisher page to measure', publisherHref || 'none');
    const pages = ['/', albumHref, publisherHref, '/playlist/hgh', '/search', '/settings'].filter(Boolean);
    for (const path of pages) {
      await hp.goto(`${BASE}${path}`, { waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
      await sleep(1500);
      if (path === albumHref) {
        // Open the first track row's actions, so the kebab and its neighbours are both measured.
        await hp.evaluate(() => document.querySelector('button[aria-label="Show track actions"]')?.click());
        await sleep(400);
      }
      const r = await hp.evaluate(async () => {
        const els = [...document.querySelectorAll('.sk-hit, .sk-hit-y')].filter((e) => {
          const b = e.getBoundingClientRect();
          return b.width > 0 && b.height > 0 && getComputedStyle(e).visibility !== 'hidden';
        });
        const out = [];
        for (const el of els) {
          el.scrollIntoView({ block: 'center' });
          await new Promise((res) => requestAnimationFrame(() => requestAnimationFrame(res)));
          const b = el.getBoundingClientRect();
          const cx = b.left + b.width / 2;
          const cy = b.top + b.height / 2;
          const own = (x, y) => { const at = document.elementFromPoint(x, y); return !!at && (el === at || el.contains(at)); };
          const name = el.getAttribute('aria-label') || el.title || el.textContent.trim().slice(0, 24);
          out.push({ name, size: [Math.round(b.width), Math.round(b.height)], center: own(cx, cy), up: own(cx, cy - 21), down: own(cx, cy + 21) });
        }
        return out;
      });
      const bad = r.filter((x) => !x.center || !x.up || !x.down);
      check(r.length > 0 && bad.length === 0, `S11 ${path}: ${r.length} controls take a tap 21px above and below their centre`, bad.length ? JSON.stringify(bad) : '');
    }
    const roles = await (async () => {
      await hp.goto(`${BASE}/favorites`, { waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
      await hp.waitForSelector('[role="tablist"]', { timeout: 30000 }).catch(() => {});
      return hp.evaluate(() => ({ list: !!document.querySelector('[role="tablist"]'), tabs: document.querySelectorAll('[role="tab"]').length, selected: document.querySelectorAll('[role="tab"][aria-selected="true"]').length }));
    })();
    check(roles.list && roles.tabs >= 5 && roles.selected === 1, 'S11 favorites tabs are a tablist with one selected tab', JSON.stringify(roles));
    await hp.goto(`${BASE}/`, { waitUntil: 'networkidle2', timeout: 120000 }).catch(() => {});
    const pressed = await hp.evaluate(() => [...document.querySelectorAll('button[aria-label="Grid view"], button[aria-label="List view"]')].filter((b) => b.getBoundingClientRect().width > 0).map((b) => b.getAttribute('aria-pressed')));
    check(pressed.length === 2 && pressed.filter((p) => p === 'true').length === 1, 'S11 home Grid/List carry aria-pressed', JSON.stringify(pressed));
    const overflow = await hp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(overflow === 0, 'no sideways scroll on home', `${overflow}px`);
    await hctx.close();
  }
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}

for (const line of results) console.log(line);
console.log(failures ? `\nRESULT: FAIL (${failures})` : '\nRESULT: PASS');
process.exit(failures ? 1 : 0);
