/**
 * npm run e2e:wavlake-gate
 * The one Wavlake gate (lib/wavlake-gate.ts) in a running server, through the real routes.
 * Everything is on loopback but ONE read of a real Wavlake publisher feed: a throwaway
 * Postgres database, a stub feed server that stands in for Wavlake (it answers 429 with
 * Retry-After for one URL), and `next dev` on 3002 with DATABASE_URL pointed at that database.
 * WAVLAKE_GATE_TEST_HOST puts the stub behind the gate; the gate honours it outside production
 * only. Nothing touches production.
 * Steps: nightly Step 5 reads the publishers oldest first, one at a time and at least 1.5 s
 * apart (the real Wavlake feed and the stub share the gate), stops at the stub's 429 and writes
 * nothing on that row; a publisher on ANOTHER host that answers 503 is recorded and does not stop
 * it; a second run in the cool-off sends nothing; refresh-by-url and POST
 * /api/feeds answer 429 with Retry-After and make no row; the server log names each refusal.
 * Needs: a local Postgres (Homebrew's is started and stopped if none answers; E2E_PGDATA for
 * another data directory), `.env` with a LOOPBACK DATABASE_URL (its user is reused, the
 * database name is swapped), ports 3002, 8766 and 8767 free. Stop any `npm run dev` first: it
 * shares `.next`.
 */
import { spawn, spawnSync } from 'node:child_process';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const SCRATCH = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-wavlake-gate-'));
const DB = 'sk_wavlake_gate_e2e';
const DB_URL = (() => {
  const base = fs.readFileSync(path.join(ROOT, '.env'), 'utf8').match(/^DATABASE_URL="?([^"\n]+)"?/m)[1];
  const u = new URL(base);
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
const APP = 'http://127.0.0.1:3002';
const STUB_HOST = '127.0.0.1:8766';
const STUB = `http://${STUB_HOST}`;
// Not behind the gate: a host that always answers 503 must not stop Step 5 (review of #365).
const OTHER = 'http://127.0.0.1:8767';
const ADMIN = crypto.randomBytes(24).toString('hex');
// One real Wavlake publisher feed (Winstack, public), read once: the gate on the real host.
const REAL_WAVLAKE = process.env.E2E_REAL_WAVLAKE_URL || 'https://wavlake.com/feed/artist/82a5dd44-8338-4764-ac86-2c243e43779e';

const cleanups = [];
let failures = 0;
const ok = (m) => console.log(`  ✔ ${m}`);
const bad = (m) => { failures++; console.log(`  ✖ ${m}`); };
const check = (cond, m) => (cond ? ok(m) : bad(m));
const run = (cmd, args, env = {}) => {
  const r = spawnSync(cmd, args, { env: { ...process.env, ...env }, encoding: 'utf8' });
  return { ok: r.status === 0, out: (r.stdout || '') + (r.stderr || '') };
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const psql = (sql) => run('psql', ['-h', 'localhost', '-U', PGUSER, '-d', DB, '-At', '-c', sql]).out.trim();

const publisherXml = (name) => `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:podcast="https://podcastindex.org/namespace/1.0"><channel>
<title>${name}</title><podcast:medium>publisher</podcast:medium><podcast:guid>${crypto.randomUUID()}</podcast:guid>
<podcast:remoteItem medium="music" feedGuid="${crypto.randomUUID()}" feedUrl="${STUB}/album/${name}-1.xml"/>
</channel></rss>`;

/** Every request the stub got: path and time. */
const hits = [];

async function main() {
  // --- database ---------------------------------------------------------------
  if (!run('pg_isready', ['-h', 'localhost', '-p', '5432']).ok) {
    if (!PGDATA) throw new Error('no Postgres answers on loopback, and no Homebrew data directory was found (set E2E_PGDATA)');
    const s = run('pg_ctl', ['-D', PGDATA, '-l', path.join(SCRATCH, 'pg.log'), '-w', 'start']);
    if (!s.ok) throw new Error(`pg_ctl start: ${s.out}`);
    cleanups.push(['stop Postgres', () => run('pg_ctl', ['-D', PGDATA, '-m', 'fast', 'stop'])]);
  }
  run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB]);
  const created = run('createdb', ['-h', 'localhost', '-U', PGUSER, DB]);
  if (!created.ok) throw new Error(`createdb failed: ${created.out}`);
  cleanups.push(['drop database', () => run('dropdb', ['-h', 'localhost', '-U', PGUSER, '--if-exists', DB])]);
  const pushed = run(path.join(ROOT, 'node_modules/.bin/prisma'), ['db', 'push', '--skip-generate'], { DATABASE_URL: DB_URL });
  if (!pushed.ok) throw new Error(`db push: ${pushed.out}`);

  // Publishers, oldest lastFetched first: another host's 503, the real Wavlake feed, a, b, limit (429), c.
  const pubs = [
    ['pub-other', `${OTHER}/feed/down`, '2026-02-01'],
    ['pub-real', REAL_WAVLAKE, '2026-03-01'],
    ['pub-a', `${STUB}/feed/artist/a`, '2026-04-01'],
    ['pub-b', `${STUB}/feed/artist/b`, '2026-04-02'],
    ['pub-limit', `${STUB}/feed/artist/limit`, '2026-04-03'],
    ['pub-c', `${STUB}/feed/artist/c`, '2026-04-04'],
  ];
  for (const [id, url, at] of pubs) {
    psql(`insert into "Feed" (id, title, "originalUrl", type, status, "lastFetched", "updatedAt") values ('${id}', '${id}', '${url}', 'publisher', 'active', '${at}', now())`);
  }
  psql(`insert into "Feed" (id, title, "originalUrl", type, status, "lastFetched", "updatedAt") values ('alb-1', 'alb-1', '${STUB}/album/one.xml', 'album', 'active', '2026-04-05', now())`);
  check(psql(`select count(*) from "Feed"`) === '7', 'seeded 6 publishers and 1 album');

  // --- the stub that stands in for Wavlake ---------------------------------------
  const server = http.createServer((req, res) => {
    hits.push({ path: req.url, at: Date.now(), ua: req.headers['user-agent'] });
    if (req.url === '/feed/artist/limit') {
      res.writeHead(429, { 'Content-Type': 'text/plain', 'Retry-After': '120' });
      return res.end('Too Many Requests');
    }
    const m = req.url.match(/^\/feed\/artist\/(\w+)$/);
    if (m) {
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      return res.end(publisherXml(m[1]));
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise((r) => server.listen(8766, '127.0.0.1', r));
  cleanups.push(['stop stub server', () => server.close()]);
  const otherHits = [];
  const other = http.createServer((req, res) => {
    otherHits.push(req.url);
    res.writeHead(503, { 'Content-Type': 'text/plain', 'Retry-After': '600' });
    res.end('Service Unavailable');
  });
  await new Promise((r) => other.listen(8767, '127.0.0.1', r));
  cleanups.push(['stop other server', () => other.close()]);

  // --- app ----------------------------------------------------------------------
  // Another dev server on this port would get the test's writes, and it can use the production database.
  if (await fetch(APP).then(() => true, () => false)) throw new Error(`${APP} is in use: stop that server first`);
  const log = fs.openSync(path.join(SCRATCH, 'next.log'), 'w');
  const next = spawn(path.join(ROOT, 'node_modules/.bin/next'), ['dev', '-p', '3002', '-H', '127.0.0.1'], {
    cwd: ROOT,
    detached: true,
    stdio: ['ignore', log, log],
    env: {
      ...process.env,
      DATABASE_URL: DB_URL,
      ADMIN_SECRET: ADMIN,
      NEXT_PUBLIC_NOSTR_RELAYS: 'ws://127.0.0.1:7777',
      // No socket beyond this machine but wavlake.com, for the one real read.
      NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-or-wavlake.cjs')}`,
      FEED_FETCH_ALLOW_LOOPBACK: '1',
      WAVLAKE_GATE_TEST_HOST: STUB_HOST,
    },
  });
  cleanups.push(['stop next dev', () => { try { process.kill(-next.pid, 'SIGTERM'); } catch {} }]);
  for (let i = 0; i < 120; i++) {
    try { const r = await fetch(`${APP}/api/version`); if (r.ok) break; } catch {}
    await sleep(1000);
  }
  if (!fs.readFileSync(path.join(SCRATCH, 'next.log'), 'utf8').includes('loopback-only: on')) throw new Error('the server runs without the network guard');
  ok('the server runs with the network guard');
  const api = async (method, p, body, admin = false) => {
    const r = await fetch(`${APP}${p}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(admin ? { Authorization: `Bearer ${ADMIN}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let json = null; try { json = await r.json(); } catch {}
    return { status: r.status, json, retryAfter: r.headers.get('retry-after') };
  };
  const rowOf = (id) => psql(`select status||'|'||coalesce(to_char("lastFetched",'YYYY-MM-DD'),'-')||'|'||coalesce("lastError",'-') from "Feed" where id='${id}'`);

  console.log('\n1. Nightly Step 5: oldest first, one at a time, 1.5 s apart, stops at the 429');
  const t0 = Date.now();
  let r = await api('POST', '/api/parse-feeds?action=parse-publishers', null, true);
  check(r.status === 200, `parse-publishers → 200 (got ${r.status})`);
  const res1 = r.json?.result ?? {};
  console.log(`    result: ${JSON.stringify(res1)}`);
  check(res1.stoppedFor === 'rate-limited', 'stopped for rate-limited');
  check(res1.parsed === 3, `3 read before the 429: the real Wavlake feed, a, b (got ${res1.parsed})`);
  check(res1.failed === 1 && otherHits.length === 1, `the other host's 503 counted as one failure and the run went on (failed ${res1.failed}, hits ${otherHits.length})`);
  check(/^active\|\d{4}-\d\d-\d\d\|HTTP 503/.test(rowOf('pub-other')) && !rowOf('pub-other').startsWith('active|2026-02-01'), `the other host's 503 is recorded, row visible and moved back: ${rowOf('pub-other')}`);
  check(res1.remaining === 2, `limit and c left for the next night (got ${res1.remaining})`);
  check(/HTTP 429/.test(res1.refusal || ''), `the refusal is named: ${res1.refusal}`);
  const stubPaths = hits.map((h) => h.path);
  check(JSON.stringify(stubPaths) === JSON.stringify(['/feed/artist/a', '/feed/artist/b', '/feed/artist/limit']), `stub got a, b, limit and not c: ${stubPaths.join(', ')}`);
  const gaps = hits.slice(1).map((h, i) => h.at - hits[i].at);
  check(gaps.every((g) => g >= 1450), `stub requests at least 1.5 s apart: ${gaps.join(', ')} ms`);
  check(hits.length > 0 && hits[0].at - t0 >= 1450, `the first stub request waited for the real Wavlake read (${hits[0] ? hits[0].at - t0 : '?'} ms after the call)`);
  check(hits.every((h) => /^StableKraft\/\d+\.\d+ \(\+https:\/\/stablekraft\.app\)$/.test(h.ua)), `the app's User-Agent on every request (${hits[0]?.ua})`);
  check(rowOf('pub-real').startsWith('active|') && !rowOf('pub-real').startsWith('active|2026-03-01'), `real Wavlake publisher read: ${rowOf('pub-real')}`);
  check(rowOf('pub-limit') === 'active|2026-04-03|-', `the refused row is unchanged: ${rowOf('pub-limit')}`);
  check(rowOf('pub-c') === 'active|2026-04-04|-', `the row after it is unchanged: ${rowOf('pub-c')}`);

  console.log('\n2. A second run inside the cool-off sends nothing');
  const before = hits.length;
  r = await api('POST', '/api/parse-feeds?action=parse-publishers', null, true);
  const res2 = r.json?.result ?? {};
  console.log(`    result: ${JSON.stringify(res2)}`);
  check(res2.stoppedFor === 'rate-limited' && res2.parsed === 0, 'stops at once, reads nothing');
  check(hits.length === before && otherHits.length === 1, `no request at all: the run checks the gate first (${hits.length - before}, ${otherHits.length - 1})`);
  check(rowOf('pub-limit') === 'active|2026-04-03|-', `the refused row is still unchanged: ${rowOf('pub-limit')}`);

  console.log('\n3. refresh-by-url (the podping path) answers 429 with Retry-After in the cool-off');
  r = await api('POST', '/api/feeds/refresh-by-url', { url: `${STUB}/album/one.xml` });
  check(r.status === 429, `refresh-by-url → 429 (got ${r.status}: ${JSON.stringify(r.json)})`);
  check(Number(r.retryAfter) >= 60, `Retry-After ${r.retryAfter} s`);
  check(rowOf('alb-1') === 'active|2026-04-05|-', `the album row is unchanged: ${rowOf('alb-1')}`);
  check(hits.length === before, 'no request reached the stub');

  console.log('\n4. POST /api/feeds answers 429 and makes no feed-error row');
  r = await api('POST', '/api/feeds', { originalUrl: `${STUB}/album/new.xml`, type: 'album' });
  check(r.status === 429, `POST /api/feeds → 429 (got ${r.status})`);
  check(psql(`select count(*) from "Feed" where id like 'feed-error-%'`) === '0', 'no feed-error row');
  check(psql(`select count(*) from "Feed"`) === '7', 'no new row at all');

  const nextLog = fs.readFileSync(path.join(SCRATCH, 'next.log'), 'utf8');
  check(/Wavlake gate installed/.test(nextLog), 'server log: gate installed');
  check(/Wavlake answered 429 for http:\/\/127\.0\.0\.1:8766\/feed\/artist\/limit: no Wavlake request for 120 s/.test(nextLog), 'server log: the 429 and its 120 s cool-off');
  check(/Wavlake gate: cooling off .* answered 429 .* nothing sent/.test(nextLog), 'server log: the local 429s');
  const crashes = nextLog.match(/uncaughtException|Unhandled Runtime Error|PrismaClientValidationError/g);
  check(!crashes, `no uncaught errors in the server log${crashes ? ': ' + crashes.join(', ') : ''}`);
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
