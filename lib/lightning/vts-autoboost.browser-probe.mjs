/**
 * Chapter AutoBoost in a real browser, with a fake wallet: plays a real VTS episode across a song
 * segment's end and records every payment the app asks the wallet for. NO payment leaves the
 * machine: `window.webln` is a stub, and every LNURL, BoostBox, log-boost and client-log request is
 * answered in the page. Only the episode audio, the page and its read APIs reach the network.
 *
 *   PROBE_ORIGIN=http://127.0.0.1:5107 node lib/lightning/vts-autoboost.browser-probe.mjs
 *
 * Start the server with its own ADMIN_SECRET (CLAUDE.md, *Boundaries*): .env.local points at the
 * production database, which this probe only reads.
 *
 * Defaults: Homegrown Hits, Episode 160. Segment 2 ("Stoned", 530.8 s + 126.5 s, 99% to the song)
 * pays 5 rows, 4 with a routing key (Alby 696969 ×3, Fountain 906608); segment 3 starts at
 * 656.37 s. The probe jumps to SEEK_TO, which re-enters the VTS from the intro gap (one show-level
 * boost), then plays across 656.37 s (one song boost for segment 2).
 *
 * It checks: every keysend to a node row that has a routing key carries that key as a TLV record;
 * every song row is its own payment, also two rows with the same node and key (Chad, 2026-12-09:
 * never combine split entries); no AutoBoost sends the 2 sat StableKraft fee (Chad, 2026-12-09: the
 * fee goes only with a boost a person sends from a Boost button).
 */
import { createRequire } from 'module';
import { rmSync } from 'fs';
import { findChrome } from '../probe-chrome.mjs';

const require = createRequire(import.meta.url);
const puppeteer = require('puppeteer-core');
const { bech32 } = require('bech32');

// An LNURL invoice must be for exactly the amount asked for, or the app refuses it before the
// wallet sees it (lib/lightning/bolt11-amount.ts). A real-format invoice for `msat`; its data part
// is filler, because the stub wallet never decodes it.
const invoiceFor = (msat, n) =>
  bech32.encode(`lnbc${msat % 1000 === 0 ? `${(msat / 1000) * 10}n` : `${msat * 10}p`}`, Array.from({ length: 300 }, (_, i) => (i * 7 + n) % 32), 2000);

const CHROME = process.env.CHROME_PATH || findChrome();
if (!CHROME) {
  console.error('No Chrome found. Set CHROME_PATH.');
  process.exit(2);
}
const ORIGIN = process.env.PROBE_ORIGIN || 'http://127.0.0.1:5107';
const PAGE = process.env.PROBE_PAGE || '/podcast/homegrown-hits';
const EPISODE = process.env.PROBE_EPISODE || 'Episode 160';
const SEEK_TO = Number(process.env.PROBE_SEEK_TO || 646);
const CROSS_AT = Number(process.env.PROBE_CROSS_AT || 656.37);
// The boosted segment's remote item and chapter title, as triggerChapterAutoBoost asks for them.
// NowPlayingScreen fetches value-splits for the CURRENT segment too, with its own chapter title,
// so only this pair is the answer the boost paid from.
const SONG_ITEM = process.env.PROBE_SONG_ITEM || 'bb46f65d-ce52-4f1c-871b-66fe177278f4';
const SONG_CHAPTER = process.env.PROBE_SONG_CHAPTER || 'Stoned';
const PLATFORM_FEE_ADDRESS = 'lushnessprecious644398@getalby.com';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function seed() {
  localStorage.setItem('user_settings', JSON.stringify({ autoBoostEnabled: true, autoBoostAmount: 100 }));
  localStorage.setItem('bc:config', JSON.stringify({ connectorName: 'Extension', connectorType: 'extension.generic' }));
  window.__pay = { keysend: [], sendPayment: [] };
  // Each boost ends with its log-boost report, so the reports sent so far number the boost a
  // payment belongs to.
  window.__boost = 0;
  const realFetch = window.fetch.bind(window);
  window.fetch = (input, init) => {
    const url = typeof input === 'string' ? input : input?.url || '';
    if (url.includes('/api/lightning/log-boost')) window.__boost++;
    return realFetch(input, init);
  };
  window.webln = {
    enabled: true,
    enable: async () => {},
    isEnabled: async () => true,
    getInfo: async () => ({ node: { alias: 'probe-wallet' }, methods: ['getInfo', 'keysend', 'sendPayment'] }),
    getBalance: async () => ({ balance: 1000000 }),
    keysend: async (args) => { window.__pay.keysend.push({ ...JSON.parse(JSON.stringify(args)), boost: window.__boost }); return { preimage: 'aa'.repeat(32) }; },
    sendPayment: async (pr) => { window.__pay.sendPayment.push(pr); return { preimage: 'bb'.repeat(32) }; },
  };
}

const profile = `${process.env.TMPDIR || '/tmp'}/chrome-${process.env.CLAUDE_CODE_SESSION_ID || 'probe'}-vts-autoboost`;
const browser = await puppeteer.launch({
  executablePath: CHROME,
  headless: 'new',
  userDataDir: profile,
  args: ['--mute-audio', '--disable-features=MacAppCodeSignClone', '--autoplay-policy=no-user-gesture-required'],
});

const stubbed = { resolve: [], invoice: [], boostbox: [], logBoost: [], clientLog: [], blocked: [] };
let failures = 0;
const check = (ok, what) => { console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`); if (!ok) failures++; };

try {
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  await page.evaluateOnNewDocument(seed);
  // The song rows the app was told to pay, to compare with what it sent the wallet.
  const songRows = [];
  page.on('response', async (res) => {
    if (!res.url().includes('/api/lightning/value-splits') || !res.url().includes('itemGuid=')) return;
    try {
      const j = await res.json();
      const u = new URL(res.url());
      console.log('  [value-splits]', u.searchParams.get('itemGuid'), u.searchParams.get('chapterTitle') || '-', Object.keys(j || {}).join(','), (j?.data?.recipients || []).length, 'rows');
      if (u.searchParams.get('itemGuid') === SONG_ITEM && u.searchParams.get('chapterTitle') === SONG_CHAPTER && songRows.length === 0) {
        songRows.push(...(j?.data?.recipients || []));
      }
    } catch {}
  });
  page.on('console', (m) => { const t = m.text(); if (/auto-boost|Auto-boost|platform fee|Keysend|keysend/i.test(t)) console.log('  [page]', t.slice(0, 220)); });

  await page.setRequestInterception(true);
  let n = 0;
  page.on('request', (req) => {
    const url = req.url();
    const json = (body) => req.respond({ status: 200, contentType: 'application/json', body: JSON.stringify(body) });
    let body = {};
    try { body = JSON.parse(req.postData() || '{}'); } catch {}
    if (url.includes('/api/lightning/lnurl/resolve')) {
      stubbed.resolve.push(body.address);
      return json({ tag: 'payRequest', callback: `https://lnurl.invalid/cb/${encodeURIComponent(body.address)}`, minSendable: 1000, maxSendable: 100000000000, commentAllowed: 500, metadata: '[["text/plain","probe"]]' });
    }
    if (url.includes('/api/lightning/lnurl/invoice')) {
      stubbed.invoice.push({ callback: body.callback, amount: body.amount, comment: body.comment });
      return json({ pr: invoiceFor(Number(body.amount), ++n) });
    }
    if (url.includes('/api/lightning/lnurl/verify')) return json({ settled: false });
    if (url.includes('/api/lightning/boostbox')) { stubbed.boostbox.push(body); return json({ desc: `boostbox-desc-${++n}`, url: `https://boostbox.invalid/${n}` }); }
    if (url.includes('/api/lightning/log-boost')) { stubbed.logBoost.push(body); return json({ success: true }); }
    if (url.includes('/api/client-log')) { stubbed.clientLog.push(body); return json({ ok: true }); }
    if (url.includes('api.getalby.com') || url.includes('/.well-known/')) { stubbed.blocked.push(url); return req.respond({ status: 404, body: '' }); }
    return req.continue();
  });

  await page.goto(ORIGIN + PAGE, { waitUntil: 'networkidle2', timeout: 180000 });
  await wait(3000);
  const clicked = await page.evaluate((ep) => {
    const el = [...document.querySelectorAll('p,span,div,h3,h4')].find((e) => e.children.length === 0 && (e.textContent || '').includes(ep));
    if (!el) return false;
    el.click();
    return true;
  }, EPISODE);
  check(clicked, `clicked "${EPISODE}"`);

  const active = async () => page.evaluate(() => {
    const els = [...document.querySelectorAll('audio')];
    const a = els.find((e) => e.src && !e.paused) || els.find((e) => e.src);
    return a ? { id: a.id, t: a.currentTime, paused: a.paused, d: a.duration } : null;
  });
  let st = null;
  for (let i = 0; i < 60; i++) { st = await active(); if (st && !st.paused && st.t > 0) break; await wait(1000); }
  check(!!st && !st.paused, `episode plays (${JSON.stringify(st)})`);

  await page.evaluate((t) => { const a = [...document.querySelectorAll('audio')].find((e) => e.src && !e.paused); a.currentTime = t; }, SEEK_TO);
  for (let i = 0; i < 90; i++) { st = await active(); if (st && st.t > CROSS_AT + 3) break; await wait(1000); }
  check(!!st && st.t > CROSS_AT, `played across ${CROSS_AT} s (now ${st?.t?.toFixed(1)})`);
  await wait(10000);

  const pay = await page.evaluate(() => window.__pay);
  const reports = stubbed.logBoost.filter((r) => r.type === 'auto');
  console.log('\nkeysend calls:');
  for (const k of pay.keysend) console.log(`  boost ${k.boost + 1}`, k.destination?.slice(0, 16), k.amount, Object.keys(k.customRecords || {}).filter((x) => x !== '7629169').join(',') || '-');
  console.log('LNURL invoices:', stubbed.invoice.map((i) => `${decodeURIComponent(i.callback.split('/cb/')[1])} ${i.amount / 1000} sat`).join(' | '));
  console.log('reports:', reports.map((r) => `${r.trackTitle} ${r.status} fee=${r.feeStatus}`).join(' | '));

  check(reports.length >= 1, `chapter AutoBoost reported ${reports.length} boost(s)`);
  const routed = pay.keysend.filter((k) => Object.keys(k.customRecords || {}).some((x) => ['696969', '16180339', '906608', '112111100'].includes(x)));
  check(routed.length > 0, `${routed.length} keysend(s) carry a routing key (696969 / 16180339 / 906608 / 112111100)`);
  // Each song row with a routing key reached the wallet with THAT account: a keysend to its node
  // whose TLV record holds its customValue. A Fountain row with a derivable Lightning Address may
  // go over LNURL instead (lib/lightning/fountain.ts).
  const keyed = songRows.filter((r) => r.customKey && r.customValue && r.type === 'node');
  check(keyed.length > 0, `${keyed.length} keyed song row(s) in the value-splits answer`);
  for (const r of keyed) {
    const sent = pay.keysend.some((k) => k.destination === r.address && k.customRecords?.[r.customKey] === r.customValue);
    const viaLnurl = r.customKey === '906608' && stubbed.invoice.some((i) => /fountain\.fm/.test(decodeURIComponent(i.callback)));
    check(sent || viaLnurl, `${r.name}: ${r.customKey}=${String(r.customValue).slice(0, 8)}… reached the wallet${sent ? '' : ' (LNURL)'}`);
  }
  // Every song row is its own payment: rows that share a node and routing key are NOT combined.
  // The song boost is the last one reported; each keysend carries the number of reports before it.
  const songBoost = reports.length - 1;
  const groups = new Map();
  for (const r of keyed) {
    const key = `${r.address}|${r.customKey}=${r.customValue}`;
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  check([...groups.values()].some((n) => n > 1), `the segment has rows that share a node and key (${[...groups.values()].join('/')})`);
  for (const [key, rows] of groups) {
    const [dest, kv] = key.split('|');
    const [ck, cv] = kv.split('=');
    const sent = pay.keysend.filter((k) => k.boost === songBoost && k.destination === dest && k.customRecords?.[ck] === cv).length;
    if (sent === 0 && ck === '906608') continue; // a Fountain row may go over LNURL
    check(sent === rows, `${ck}=${cv.slice(0, 8)}…: ${rows} row(s), ${sent} payment(s)`);
  }
  const fees = stubbed.invoice.filter((i) => i.callback.includes(encodeURIComponent(PLATFORM_FEE_ADDRESS)));
  check(fees.length === 0, `no AutoBoost sends the 2 sat fee (${fees.length} fee invoice(s))`);
  check(reports.every((r) => r.feeStatus === undefined), 'no AutoBoost report carries a feeStatus');
  console.log(`\n${failures === 0 ? 'ALL PASS' : `${failures} FAILED`}`);
} finally {
  await browser.close();
  rmSync(profile, { recursive: true, force: true });
}
process.exit(failures === 0 ? 0 : 1);
