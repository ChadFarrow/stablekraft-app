#!/usr/bin/env tsx
/**
 * The favorites loop through REAL SIGNERS, in a real browser, with nothing
 * real at the other end: a throwaway key, a local relay and a local database.
 *
 *   npm run e2e:signers
 *
 * WHY THIS EXISTS: `e2e:favorites` drives the merge with a raw secret key, and
 * the browser runs before it stood a NIP-07 object in for the signer. Neither
 * touched a real signer, so the parts a real one changes — the extension's
 * permission prompts, NIP-46 round trips through a relay, NIP-44 over either —
 * were exercised by nobody but the user, on their real list. This script runs
 * both real kinds, end to end, and reads every step off the relay and the rows:
 *
 *   - NIP-07: nos2x, the published Chrome Web Store build, loaded into a
 *     headless Chrome. Its key is pasted into its own options page, and its
 *     permission prompts are answered by clicking "authorize forever".
 *   - NIP-46: `nak bunker`, a real remote signer, on the same throwaway key,
 *     signed in through the login modal's "Bunker URI" card.
 *
 * For each signer: favorite an album and one of its tracks, unfavorite the
 * album, reload, wait — then the page, /favorites, the kind 10333 event and the
 * database must agree. Then switch the list to Private (NIP-44) and do it again
 * on a second album, reading the private half by decrypting it with the key.
 *
 * Then a LARGE list (`largeList`): 464 entries, at phone width, through a
 * stand-in for Amber that pairs from a `nostrconnect://` link. The request to
 * sign that list is above the 65,536 bytes that one of the two relays takes.
 *
 * `pairingSecret` holds the rule of a pairing link: only the answer with its secret
 * is a sign-in, once, over one relay or two, and the wallet backup needs that proof.
 * `usedSigner` moves the clock of the page: 7 days without use end a signer, use does not.
 *
 * NOTHING HERE CAN REACH PRODUCTION, and the script checks that rather than
 * assuming it:
 *   - DATABASE_URL is built from `.env` (or E2E_DATABASE_URL) and the script
 *     refuses any host but loopback. It is passed to the server explicitly,
 *     and `@next/env` never overwrites a variable that is already set, so the
 *     Railway URL in `.env.local` is never read. `npm run dev:isolated` runs
 *     on the local COPY of that database (npm run db:copy), not on an empty one.
 *   - Chrome resolves no name but localhost, and the server runs with
 *     scripts/loopback-only.cjs: no test event can reach a public relay.
 *   - The only relays are two local ones. The app sees them through a TLS proxy
 *     (wss://127.0.0.1), because the NIP-46 client accepts only wss://.
 *   - Every browser request to a production host is blocked and counted, and
 *     the count must be zero.
 *
 * Needs: Google Chrome (CHROME_PATH to override), a local Postgres (Homebrew's
 * is started for the run and stopped after if it was not running), `openssl`.
 * nak and nos2x are downloaded ONCE into ~/.cache/stablekraft-e2e, pinned by
 * sha256, and reused after that.
 *
 * Ports: app 3011, relays 7791 and 7793, their TLS proxies 7792 and 7794
 * (E2E_APP_PORT, E2E_RELAY_PORT). E2E_HEADED=1 shows the browser. E2E_ONLY=nip07,
 * nip46, item-first, old-copy, removed-song, two-accounts, pairing or large runs one part.
 * removed-song: a reload right after a song is removed does not add its album. two-accounts:
 * a tab whose account is no longer the browser's reads, changes and publishes no favorite.
 * item-first is PC20-Nostr #59:
 * an item-first tag another app wrote is read with its own feed, matched by the
 * pair, and carried byte for byte with no feed-first twin; then the old-copy
 * phase (vector 35: the second relay, behind and then on a tie, gets the newest
 * event back unchanged). old-copy is the other side of that rule: when the older
 * copy can be the last good list, nothing is sent. On a failure the app, relay and nak logs are
 * kept in $TMPDIR/sk-e2e-signers-logs and the path is printed.
 */

import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import tls from 'node:tls';
import WebSocket from 'ws';
import { PrismaClient } from '@prisma/client';
import { finalizeEvent, generateSecretKey, getPublicKey, type Event } from 'nostr-tools/pure';
import { nip19, nip44 } from 'nostr-tools';
import { SINGLE_LIST_KIND, LIST_ALT, decodePrivateFavorites } from '../lib/nostr/favorites-single-list';
import { findChrome } from '../lib/probe-chrome.mjs';
import { StandInSigner } from './e2e-standin-signer';
import { PAGE_CLOCK, REST_MS, clockDriver, newClock } from './page-clock.mjs';

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const ROOT = process.cwd();
const APP_PORT = Number(process.env.E2E_APP_PORT || 3011);
const RELAY_PORT = Number(process.env.E2E_RELAY_PORT || 7791);
const TLS_PORT = RELAY_PORT + 1;
const APP = `http://localhost:${APP_PORT}`;
const RELAY_WS = `ws://127.0.0.1:${RELAY_PORT}`;
const RELAY_WSS = `wss://127.0.0.1:${TLS_PORT}`;
// A second relay, with no size limit. The first refuses an event above 65,536
// bytes, as strfry does by default and as wss://nos.lol does — and that is the
// first relay this app writes into a pairing link.
const BIG_PORT = RELAY_PORT + 2;
const BIG_TLS_PORT = RELAY_PORT + 3;
const BIG_WS = `ws://127.0.0.1:${BIG_PORT}`;
const BIG_WSS = `wss://127.0.0.1:${BIG_TLS_PORT}`;
const STRFRY_MAX_EVENT = 65536;
const DB_NAME = 'sk_e2e_signers';
const DIST_DIR = '.next-e2e-signers';
const TOOLS = process.env.E2E_TOOLS_DIR || path.join(os.homedir(), '.cache', 'stablekraft-e2e');
const HEADED = process.env.E2E_HEADED === '1';
const ONLY = process.env.E2E_ONLY || '';
const PARTS = ['nip07', 'nip46', 'item-first', 'old-copy', 'removed-song', 'two-accounts', 'pairing', 'large'];
if (ONLY && !PARTS.includes(ONLY)) throw new Error(`E2E_ONLY must be one of ${PARTS.join(', ')}, not ${ONLY}`);
const runs = (part: string) => !ONLY || ONLY === part;

const NAK_VERSION = 'v0.22.3';
const NAK_SHA256: Record<string, string> = {
  'darwin-arm64': '76f3dac8a2967aa756312674d69c0edfff6380ac4328ea5e5c36ba45f1ed3e1f',
  'darwin-amd64': '5a7d3f4cd8d64445bed5379de9a21e4247b46aa1c401daee1c858304d95d104a',
  'linux-amd64': '2eb9a16f86c865275983459b2c705d22d5dfbcf527026a279449cbf204d164fe',
};
// The Chrome Web Store build. When the store moves past this version the
// hash stops matching and the script says so — review the new build, then
// update the pin.
const NOS2X = {
  id: 'kpgefcfmnafjgpblomihpgmejjdanjjp',
  version: '2.5.2',
  sha256: 'a96fa0b233ccc067c8ad0f90a08c0a903b79a09f3f95b5bb442e818c7caa3c05',
};
// CHROME_PATH, else the first Chrome found on macOS or Linux (lib/probe-chrome.mjs).
const CHROME = findChrome() ?? '';

/** Hosts the browser must never reach during the run. */
const PRODUCTION_RE = /(^|\.)stablekraft\.app$|(^|\.)rlwy\.net$|(^|\.)railway\.app$/i;
const PRODUCTION_BLOCK = ['*stablekraft.app*', '*rlwy.net*', '*railway.app*'];

// ---------------------------------------------------------------------------
// Reporting
// ---------------------------------------------------------------------------

let failures = 0;
/** Parts that run side by side: each keeps its lines and prints them at its end. */
const lane = new AsyncLocalStorage<string[]>();
const say = (line: string) => void (lane.getStore()?.push(line) ?? console.log(line));
const ok = (msg: string) => say(`  ✅ ${msg}`);
const bad = (msg: string) => {
  failures++;
  say(`  ❌ ${msg}`);
};
const check = (cond: boolean, msg: string) => (cond ? ok(msg) : bad(msg));
const note = (msg: string) => say(`  ·  ${msg}`);
const section = (msg: string) => say(`\n${msg}`);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class Fatal extends Error {}
const fatal = (msg: string): never => {
  throw new Fatal(msg);
};

// ---------------------------------------------------------------------------
// Processes and cleanup — stop everything this run starts, whatever happens
// ---------------------------------------------------------------------------

const STARTED = Date.now();
const RUN = fs.mkdtempSync(path.join(os.tmpdir(), 'sk-e2e-signers-'));
const children: { name: string; proc: ChildProcess; group: boolean }[] = [];
const cleanups: { name: string; fn: () => Promise<void> | void }[] = [];

function start(
  name: string,
  cmd: string,
  args: string[],
  opts: { env?: Record<string, string>; log: string; group?: boolean },
): ChildProcess {
  const out = fs.openSync(opts.log, 'a');
  const proc = spawn(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...opts.env },
    stdio: ['ignore', out, out],
    detached: !!opts.group,
  });
  fs.closeSync(out);
  children.push({ name, proc, group: !!opts.group });
  return proc;
}

function exited(proc: ChildProcess, ms: number): Promise<boolean> {
  if (proc.exitCode !== null || proc.signalCode !== null) return Promise.resolve(true);
  return new Promise((resolve) => {
    const t = setTimeout(() => resolve(false), ms);
    proc.once('exit', () => {
      clearTimeout(t);
      resolve(true);
    });
  });
}

async function stopChild(c: { name: string; proc: ChildProcess; group: boolean }) {
  const kill = (sig: NodeJS.Signals) => {
    try {
      if (c.group && c.proc.pid) process.kill(-c.proc.pid, sig);
      else c.proc.kill(sig);
    } catch {
      /* already gone */
    }
  };
  if (c.proc.exitCode !== null || c.proc.signalCode !== null) return;
  kill('SIGTERM');
  if (!(await exited(c.proc, 10000))) {
    kill('SIGKILL');
    await exited(c.proc, 5000);
  }
}

let cleanedUp = false;

async function cleanup() {
  if (cleanedUp) return;
  cleanedUp = true;
  const runOne = async (c: (typeof cleanups)[number]) => {
    try {
      await c.fn();
    } catch (err) {
      console.log(`  ⚠️  cleanup "${c.name}" failed: ${(err as Error).message}`);
    }
  };
  // 1. Chrome first, and only through Browser.close: on macOS a signal leaves a
  //    1.4 GB code-sign copy behind.
  for (const c of cleanups.filter((c) => c.name === 'close Chrome')) await runOne(c);
  // 2. Every other process. The dev server must be gone before its database is
  //    dropped (it holds connections) and its build folder deleted (it rewrites it).
  for (const c of [...children].reverse()) await stopChild(c);
  // 3. The rest, newest first: TLS front, Prisma, the database, Postgres, the folders.
  for (const c of [...cleanups].reverse().filter((c) => c.name !== 'close Chrome')) await runOne(c);
  if (failures) {
    const keep = path.join(process.env.TMPDIR || os.tmpdir(), 'sk-e2e-signers-logs');
    fs.rmSync(keep, { recursive: true, force: true });
    fs.mkdirSync(keep, { recursive: true });
    for (const f of fs.readdirSync(RUN).filter((f) => f.endsWith('.log'))) fs.copyFileSync(path.join(RUN, f), path.join(keep, f));
    console.log(`  the logs of this failed run are in ${keep}`);
  }
  fs.rmSync(RUN, { recursive: true, force: true });
}

const tail = (file: string, lines = 30) => {
  try {
    return fs.readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n');
  } catch {
    return '(no log)';
  }
};

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', () => resolve(false));
    srv.listen(port, '127.0.0.1', () => srv.close(() => resolve(true)));
  });
}

async function until<T>(
  fn: () => Promise<T | null | undefined | false> | T | null | undefined | false,
  timeoutMs: number,
  what: string,
  every = 100,
): Promise<T> {
  const end = Date.now() + timeoutMs;
  let lastErr = '';
  for (;;) {
    try {
      const v = await fn();
      if (v) return v as T;
    } catch (err) {
      lastErr = (err as Error).message;
    }
    if (Date.now() > end) return fatal(`timed out after ${timeoutMs / 1000}s waiting for ${what}${lastErr ? ` (${lastErr})` : ''}`);
    await sleep(every);
  }
}

const sha256File = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

function run(cmd: string, args: string[], env: Record<string, string> = {}) {
  const r = spawnSync(cmd, args, {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return {
    ok: r.status === 0,
    out: `${r.stdout || ''}${r.stderr || ''}`.trim(),
    error: r.error,
  };
}

function readEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const m = line.match(/^([A-Z0-9_]+)=\s*"?([^"\n]*)"?\s*$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tools: nak and nos2x, downloaded once and pinned
// ---------------------------------------------------------------------------

async function download(url: string, to: string) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok) fatal(`download failed: HTTP ${res.status} for ${url}`);
  fs.writeFileSync(to, Buffer.from(await res.arrayBuffer()));
}

async function ensureNak(): Promise<string> {
  const arch = process.arch === 'arm64' ? 'arm64' : 'amd64';
  const platform = `${process.platform}-${arch}`;
  const want = NAK_SHA256[platform] ?? fatal(`no pinned nak build for ${platform}`);
  const file = path.join(TOOLS, `nak-${NAK_VERSION}-${platform}`);
  if (!fs.existsSync(file) || sha256File(file) !== want) {
    note(`downloading nak ${NAK_VERSION} (${platform}) once into ${TOOLS}`);
    fs.mkdirSync(TOOLS, { recursive: true });
    await download(`https://github.com/fiatjaf/nak/releases/download/${NAK_VERSION}/nak-${NAK_VERSION}-${platform}`, `${file}.part`);
    const got = sha256File(`${file}.part`);
    if (got !== want) {
      fs.rmSync(`${file}.part`, { force: true });
      fatal(`nak sha256 mismatch: got ${got}, pinned ${want}`);
    }
    fs.renameSync(`${file}.part`, file);
    fs.chmodSync(file, 0o755);
  }
  return file;
}

async function ensureNos2x(): Promise<string> {
  const crx = path.join(TOOLS, `nos2x-${NOS2X.version}.crx`);
  const dir = path.join(TOOLS, `nos2x-${NOS2X.version}`);
  if (!fs.existsSync(crx) || sha256File(crx) !== NOS2X.sha256) {
    note(`downloading nos2x ${NOS2X.version} from the Chrome Web Store once into ${TOOLS}`);
    fs.mkdirSync(TOOLS, { recursive: true });
    await download(
      `https://clients2.google.com/service/update2/crx?response=redirect&prodversion=158.0&acceptformat=crx2,crx3&x=id%3D${NOS2X.id}%26uc`,
      `${crx}.part`,
    );
    const got = sha256File(`${crx}.part`);
    if (got !== NOS2X.sha256) {
      fs.rmSync(`${crx}.part`, { force: true });
      fatal(
        `the nos2x the Web Store serves is not the pinned ${NOS2X.version} build (sha256 ${got}). ` +
          'Review the new version, then update NOS2X in scripts/e2e-signers.ts.',
      );
    }
    fs.renameSync(`${crx}.part`, crx);
    fs.rmSync(dir, { recursive: true, force: true });
  }
  if (!fs.existsSync(path.join(dir, 'manifest.json'))) {
    fs.mkdirSync(dir, { recursive: true });
    // A CRX is a zip behind a header; unzip warns about the header and copes.
    run('unzip', ['-oq', crx, '-d', dir]);
    // Chrome refuses an unpacked extension holding a name that starts with "_"
    // (the store's signature folder). Nothing else is changed.
    fs.rmSync(path.join(dir, '_metadata'), { recursive: true, force: true });
    if (!fs.existsSync(path.join(dir, 'manifest.json'))) fatal(`could not unpack ${crx}`);
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Database — local only, refused otherwise
// ---------------------------------------------------------------------------

const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function localDatabaseUrl(): string {
  const base = process.env.E2E_DATABASE_URL || readEnvFile(path.join(ROOT, '.env')).DATABASE_URL;
  if (!base) fatal('no DATABASE_URL in .env and no E2E_DATABASE_URL — point one at a LOCAL Postgres');
  const u = new URL(base);
  if (!LOOPBACK.has(u.hostname)) fatal(`refusing a database on ${u.hostname}: this test writes rows, so it runs on loopback only`);
  u.pathname = `/${DB_NAME}`;
  return u.toString();
}

function pgArgs(url: string) {
  const u = new URL(url);
  const args = ['-h', u.hostname, '-p', u.port || '5432'];
  if (u.username) args.push('-U', decodeURIComponent(u.username));
  return {
    args,
    env: u.password ? { PGPASSWORD: decodeURIComponent(u.password) } : {},
  };
}

async function setUpDatabase(url: string) {
  const { args, env } = pgArgs(url);
  if (!run('pg_isready', args, env).ok) {
    const dataDir =
      process.env.E2E_PGDATA ||
      ['/opt/homebrew/var/postgresql@14', '/opt/homebrew/var/postgresql@16', '/usr/local/var/postgresql@14'].find((d) =>
        fs.existsSync(path.join(d, 'PG_VERSION')),
      );
    if (!dataDir) fatal('no Postgres answers on loopback, and no Homebrew data directory was found (set E2E_PGDATA)');
    note(`starting Postgres from ${dataDir} for this run`);
    const started = run('pg_ctl', ['-D', dataDir, '-l', path.join(RUN, 'postgres.log'), '-w', 'start']);
    if (!started.ok) fatal(`pg_ctl start failed: ${started.out}`);
    cleanups.push({
      name: 'stop Postgres',
      fn: () => void run('pg_ctl', ['-D', dataDir, '-m', 'fast', 'stop']),
    });
  }
  run('dropdb', [...args, '--if-exists', DB_NAME], env);
  const created = run('createdb', [...args, DB_NAME], env);
  if (!created.ok) fatal(`createdb failed: ${created.out}`);
  cleanups.push({
    name: 'drop the test database',
    fn: () => {
      const dropped = run('dropdb', [...args, '--if-exists', DB_NAME], env);
      if (!dropped.ok) throw new Error(dropped.out);
    },
  });
  // `migrate deploy` cannot build an empty database from this repo's history;
  // `db push` builds it from the schema.
  const pushed = run(path.join(ROOT, 'node_modules', '.bin', 'prisma'), ['db', 'push', '--skip-generate'], { DATABASE_URL: url });
  if (!pushed.ok) fatal(`prisma db push failed: ${pushed.out}`);
}

type Album = {
  id: string;
  guid: string;
  title: string;
  tracks: { id: string; guid: string; title: string; audioUrl: string }[];
};

function makeAlbum(letter: string, titles: string[]): Album {
  const id = `sk-e2e-album-${letter.toLowerCase()}`;
  return {
    id,
    guid: crypto.randomUUID(),
    title: `SK E2E Album ${letter}`,
    tracks: titles.map((title, i) => {
      const guid = crypto.randomUUID();
      return {
        id: `${id}-t${i + 1}`,
        guid,
        title,
        audioUrl: `https://example.invalid/${guid}.mp3`,
      };
    }),
  };
}

async function seedCatalog(prisma: PrismaClient, albums: Album[]) {
  for (const a of albums) {
    await prisma.feed.create({
      data: {
        id: a.id,
        guid: a.guid,
        title: a.title,
        artist: 'SK E2E Artist',
        originalUrl: `https://example.invalid/${a.id}.xml`,
        type: 'album',
        medium: 'music',
        status: 'active',
        updatedAt: new Date(),
      },
    });
    for (const [i, t] of a.tracks.entries()) {
      await prisma.track.create({
        data: {
          id: t.id,
          guid: t.guid,
          title: t.title,
          audioUrl: t.audioUrl,
          feedId: a.id,
          trackOrder: i + 1,
          duration: 180,
          updatedAt: new Date(),
        },
      });
    }
  }
}

// ---------------------------------------------------------------------------
// Relay: the repo's local relay, plus a TLS front for the NIP-46 client
// ---------------------------------------------------------------------------

function startTlsProxy(listenPort: number, upstreamPort: number): Promise<void> {
  const key = path.join(RUN, `relay-${listenPort}.key`);
  const cert = path.join(RUN, `relay-${listenPort}.crt`);
  const made = run('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-keyout',
    key,
    '-out',
    cert,
    '-days',
    '1',
    '-subj',
    '/CN=127.0.0.1',
  ]);
  if (!made.ok) fatal(`openssl could not make a certificate: ${made.out}`);
  const sockets = new Set<net.Socket>();
  const server = tls.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (client) => {
    const upstream = net.connect(upstreamPort, '127.0.0.1');
    sockets.add(client);
    sockets.add(upstream);
    client.pipe(upstream).pipe(client);
    const drop = () => {
      client.destroy();
      upstream.destroy();
      sockets.delete(client);
      sockets.delete(upstream);
    };
    client.on('error', drop).on('close', drop);
    upstream.on('error', drop).on('close', drop);
  });
  cleanups.push({
    name: 'stop the TLS proxy',
    fn: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(listenPort, '127.0.0.1', () => resolve());
  });
}

/** (Re)start both relays. They keep nothing, so a restart is also an empty relay. */
let relayProcs: ChildProcess[] = [];
function startRelays(env: Record<string, string> = {}) {
  const script = path.join(ROOT, 'scripts', 'local-relay.mjs');
  relayProcs = [
    start('local relay', 'node', [script], {
      env: { PORT: String(RELAY_PORT), MAX_EVENT_BYTES: String(STRFRY_MAX_EVENT), ...env },
      log: path.join(RUN, 'relay.log'),
    }),
    start('local relay without a limit', 'node', [script], { env: { PORT: String(BIG_PORT), ...env }, log: path.join(RUN, 'relay-big.log') }),
  ];
}
async function stopRelays() {
  for (const proc of relayProcs) {
    proc.kill('SIGTERM');
    if (!(await exited(proc, 5000))) proc.kill('SIGKILL');
  }
}
const relaysUp = () =>
  Promise.all(
    [RELAY_WS, BIG_WS].map((url) => until(() => relayRequest({ kinds: [0], limit: 1 }, url).then(() => true), 15000, `the local relay ${url}`)),
  );

function relayRequest(filter: Record<string, unknown>, relay = RELAY_WS): Promise<Event[]> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(relay);
    const events: Event[] = [];
    const t = setTimeout(() => {
      ws.close();
      reject(new Error('no EOSE from the local relay within 5s'));
    }, 5000);
    ws.on('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
    ws.on('open', () => ws.send(JSON.stringify(['REQ', 'e2e', filter])));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg[0] === 'EVENT') events.push(msg[2]);
      if (msg[0] === 'EOSE') {
        clearTimeout(t);
        ws.close();
        resolve(events);
      }
    });
  });
}

function relayPublish(event: Event, relay = RELAY_WS): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(relay);
    const t = setTimeout(() => {
      ws.close();
      reject(new Error('no OK from the local relay within 5s'));
    }, 5000);
    ws.on('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
    ws.on('open', () => ws.send(JSON.stringify(['EVENT', event])));
    ws.on('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg[0] !== 'OK') return;
      clearTimeout(t);
      ws.close();
      msg[2] ? resolve() : reject(new Error(`relay refused: ${msg[3]}`));
    });
  });
}

// ---------------------------------------------------------------------------
// The list, as this test reads it
// ---------------------------------------------------------------------------

type ListView = {
  event: Event;
  /** `i` tags in the public tags. */
  pub: string[][];
  /** `i` tags in the decrypted private half; null when content would not decrypt. */
  priv: string[][] | null;
  privTags: string[][] | null;
  visibility: string | null;
};

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const has = (list: string[][] | null, tag: string[]) => !!list?.some((t) => same(t, tag));
const feedTag = (guid: string) => ['i', `podcast:guid:${guid}`];
const itemTag = (feedGuid: string, itemGuid: string) => ['i', `podcast:guid:${feedGuid}`, `podcast:item:guid:${itemGuid}`];
/** The ITEM-FIRST form (PC20-Nostr #59): item, NIP-73 URL hint or '', feed. This app reads it and never writes it. */
const itemFirstTag = (itemGuid: string, feedGuid: string, hint = '') => [
  'i',
  `podcast:item:guid:${itemGuid}`,
  hint,
  `podcast:guid:${feedGuid}`,
];
/** Every `i` tag that names this item, in any form. */
const tagsNaming = (list: string[][] | null, itemGuid: string) =>
  (list ?? []).filter((t) => t.includes(`podcast:item:guid:${itemGuid}`));
const entriesFor = (list: string[][] | null, itemGuid: string) =>
  (list ?? []).filter((t) => t[t.length - 1] === `podcast:item:guid:${itemGuid}`);

/** The medium in force at `tag`, under the running-medium rule. */
function mediumOf(tags: string[][], tag: string[]): string | null {
  let medium: string | null = null;
  for (const t of tags) {
    if (t[0] === 'medium') medium = t[1];
    if (same(t, tag)) return medium;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Chrome over a CDP pipe — `--load-extension` is gone from branded Chrome, and
// `Extensions.loadUnpacked` answers only on a pipe
// ---------------------------------------------------------------------------

type CdpMessage = {
  id?: number;
  method?: string;
  params?: any;
  result?: any;
  error?: { message: string };
  sessionId?: string;
};

class Browser {
  private nextId = 0;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();
  private handlers: ((m: CdpMessage) => void)[] = [];
  private constructor(
    private proc: ChildProcess,
    readonly profile: string,
  ) {
    let buf = '';
    (proc.stdio[4] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => {
      buf += chunk.toString();
      let i;
      while ((i = buf.indexOf('\0')) >= 0) {
        const m: CdpMessage = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        if (m.id && this.pending.has(m.id)) {
          const p = this.pending.get(m.id)!;
          this.pending.delete(m.id);
          if (m.error) p.reject(new Error(`${p.method}: ${m.error.message}`));
          else p.resolve(m.result);
        } else for (const h of this.handlers) h(m);
      }
    });
  }

  static async launch(suffix = 'signers'): Promise<Browser> {
    const id = process.env.CLAUDE_CODE_SESSION_ID ? `${process.env.CLAUDE_CODE_SESSION_ID}-${suffix}` : `e2e-${suffix}-${process.pid}`;
    const profile = path.join(process.env.TMPDIR || os.tmpdir(), `chrome-${id}`);
    const args = [
      ...(HEADED ? [] : ['--headless=new']),
      '--remote-debugging-pipe',
      '--enable-unsafe-extension-debugging',
      // Without it, each start on macOS clones the app bundle into $TMPDIR (1.4 GB).
      '--disable-features=MacAppCodeSignClone',
      `--user-data-dir=${profile}`,
      // The relay's TLS front has a certificate made for this run.
      '--ignore-certificate-errors',
      '--no-first-run',
      '--no-default-browser-check',
      '--mute-audio',
      '--window-size=1280,900',
      // This machine and nothing else: no test event may reach a public relay.
      '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE localhost , EXCLUDE 127.0.0.1',
      'about:blank',
    ];
    const proc = spawn(CHROME, args, {
      stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
    });
    children.push({ name: 'Chrome', proc, group: false });
    const browser = new Browser(proc, profile);
    cleanups.push({ name: 'close Chrome', fn: () => browser.close() });
    await until(() => browser.send('Browser.getVersion'), 20000, 'Chrome to answer on the pipe');
    return browser;
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<any> {
    const id = ++this.nextId;
    const msg: CdpMessage & { method: string; params: unknown } = {
      id,
      method,
      params,
    };
    if (sessionId) msg.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      (this.proc.stdio[3] as NodeJS.WritableStream).write(JSON.stringify(msg) + '\0');
    });
  }

  on(fn: (m: CdpMessage) => void) {
    this.handlers.push(fn);
  }

  /** Browser.close (which also removes any app-bundle clone), wait, then delete the profile. */
  async close() {
    if (this.proc.exitCode === null && this.proc.signalCode === null) {
      await Promise.race([this.send('Browser.close').catch(() => {}), sleep(5000)]);
      if (!(await exited(this.proc, 15000))) {
        this.proc.kill('SIGKILL');
        await exited(this.proc, 5000);
      }
    }
    fs.rmSync(this.profile, { recursive: true, force: true });
  }
}

/** Page-side helpers: find controls the way a person reads them. */
const PAGE_HELPERS = `(() => {
  const vis = (el) => !!(el && (el.offsetParent || (el.getClientRects && el.getClientRects().length)));
  const label = (el) => (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\\s+/g, ' ').trim();
  const all = (sel) => [...document.querySelectorAll(sel || 'button,a,[role=button],[role=radio],[role=tab]')].filter(vis);
  window.__sk = {
    label,
    labels: (sel) => all(sel).map(label).filter(Boolean).slice(0, 80),
    find: (src, flags, sel) => { const re = new RegExp(src, flags || ''); return all(sel).find((e) => re.test(label(e))) || null; },
    click: (src, flags, sel) => { const e = window.__sk.find(src, flags, sel); if (!e) return false; e.click(); return true; },
    text: () => (document.body ? document.body.innerText : ''),
    // Each visible heart, with the track title it belongs to, or 'album'.
    hearts: (titles) => all('button')
      .filter((b) => /^(Add to|Remove from) favorites$/.test(b.getAttribute('aria-label') || ''))
      .map((b) => {
        let n = b, owner = 'album';
        while (n && n !== document.body) {
          const t = n.textContent || '';
          const hits = titles.filter((x) => t.includes(x));
          if (hits.length === 1) { owner = hits[0]; break; }
          if (hits.length > 1) break;
          n = n.parentElement;
        }
        return { owner, on: (b.getAttribute('aria-label') || '').startsWith('Remove'), el: b };
      }),
  };
})();`;

type Page = Awaited<ReturnType<typeof openPage>>;
const productionHits: string[] = [];

/** The tabs of one browser context share a clock (scripts/page-clock.mjs). */
const pageClocks = new Map<string, ReturnType<typeof newClock>>();

async function openPage(browser: Browser, browserContextId?: string) {
  const { targetId } = await browser.send('Target.createTarget', {
    url: 'about:blank',
    ...(browserContextId ? { browserContextId } : {}),
  });
  const { sessionId } = await browser.send('Target.attachToTarget', {
    targetId,
    flatten: true,
  });
  const s = (method: string, params?: Record<string, unknown>) => browser.send(method, params, sessionId);
  const consoleLines: string[] = [];
  browser.on((m) => {
    if (m.sessionId !== sessionId) return;
    if (m.method === 'Network.requestWillBeSent') {
      try {
        if (PRODUCTION_RE.test(new URL(m.params.request.url).hostname)) productionHits.push(m.params.request.url);
      } catch {
        /* data: and the like */
      }
    }
    if (m.method === 'Runtime.consoleAPICalled') {
      const text = (m.params.args || []).map((a: any) => a.value ?? a.description ?? '').join(' ');
      const wanted = m.params.type === 'error' || m.params.type === 'warning' || /favorites|Favorites|NIP-46/.test(text);
      if (!wanted) return;
      consoleLines.push(`${((Date.now() - STARTED) / 1000).toFixed(1)}s ${m.params.type}: ${text}`.slice(0, 300));
      if (consoleLines.length > 60) consoleLines.shift();
    }
  });
  await s('Page.enable');
  await s('Runtime.enable');
  await s('Network.enable');
  await s('Network.setBlockedURLs', { urls: PRODUCTION_BLOCK }).catch(() =>
    s('Network.setBlockedURLs', {
      urlPatterns: PRODUCTION_BLOCK.map((urlPattern) => ({
        urlPattern,
        block: true,
      })),
    }).catch(() => note('this Chrome refuses Network.setBlockedURLs; production requests are still counted')),
  );
  await s('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_CLOCK });
  await s('Page.addScriptToEvaluateOnNewDocument', { source: PAGE_HELPERS });

  const evaluate = async <T = any>(expression: string): Promise<T> => {
    const r = await s('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value as T;
  };
  const waitFor = <T = any>(expression: string, timeoutMs: number, what: string) =>
    until<T>(() => evaluate<T>(expression), timeoutMs, what);
  const goto = async (url: string) => {
    await s('Page.navigate', { url });
    await waitFor(
      `document.readyState === 'complete' && !!window.__sk && location.href.startsWith(${JSON.stringify(url.split('?')[0])})`,
      180000,
      `${url} to load`,
    );
  };
  const context = `${browser.profile} ${browserContextId ?? ''}`;
  const store = pageClocks.get(context) ?? newClock();
  pageClocks.set(context, store);
  const clock = clockDriver({
    send: async (method: string, params: Record<string, unknown>) => ({ result: await s(method, params) }),
    js: (code: string) => evaluate(code).catch(() => undefined),
    store,
  });
  return {
    clock,
    /** `ms` of the page's time, 10 times as fast, then a moment of real time: what is on its way must arrive. */
    pass: async (ms: number) => {
      await clock.skip(ms, { rate: 10 });
      await sleep(REST_MS);
    },
    send: s,
    targetId,
    sessionId,
    s,
    evaluate,
    waitFor,
    goto,
    consoleLines,
    close: () => browser.send('Target.closeTarget', { targetId }),
  };
}

// ---------------------------------------------------------------------------
// nos2x: key set through its own options page; prompts answered as a person would
// ---------------------------------------------------------------------------

async function setUpNos2x(browser: Browser, dir: string, nsec: string): Promise<{ extId: string; prompts: string[] }> {
  const { id: extId } = await browser.send('Extensions.loadUnpacked', {
    path: dir,
  });
  const options = await openPage(browser);
  await options.goto(`chrome-extension://${extId}/options.html`);
  await options.waitFor(`!!document.querySelector('input')`, 20000, 'the nos2x options page');
  await options.evaluate(`document.querySelector('input').focus()`);
  await options.s('Input.insertText', { text: nsec });
  await options.waitFor(
    `[...document.querySelectorAll('button')].some((b) => b.textContent.trim() === 'save' && !b.disabled)`,
    10000,
    'the nos2x save button',
  );
  await options.evaluate(`[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === 'save').click()`);
  const stored = await options.waitFor<string>(
    `chrome.storage.local.get('private_key').then((r) => r.private_key || '')`,
    10000,
    'nos2x to store the key',
  );
  await options.close();

  const prompts: string[] = [];
  const seen = new Set<string>();
  const answer = async (targetId: string, url: string) => {
    if (seen.has(targetId)) return;
    seen.add(targetId);
    const type = new URL(url).searchParams.get('type') || '?';
    const { sessionId } = await browser.send('Target.attachToTarget', {
      targetId,
      flatten: true,
    });
    // "authorize forever" for a key or crypto request; for a signature nos2x
    // offers "authorize kind N forever" instead, scoped to that event kind.
    for (let i = 0; i < 60; i++) {
      const r = await browser
        .send(
          'Runtime.evaluate',
          {
            expression: `(() => { const b = [...document.querySelectorAll('button')].find((b) => /^authorize (kind \\d+ )?forever$/.test(b.textContent.trim())); if (!b) return null; const label = b.textContent.trim(); b.click(); return label; })()`,
            returnByValue: true,
          },
          sessionId,
        )
        .catch(() => null);
      const label: string | null = r?.result?.value ?? null;
      if (label) {
        const kind = label.match(/kind (\d+)/)?.[1];
        prompts.push(kind ? `${type} (kind ${kind})` : type);
        return;
      }
      await sleep(250);
    }
    bad(`a nos2x prompt (${type}) showed no "authorize … forever" button`);
  };
  browser.on((m) => {
    if (m.method !== 'Target.targetCreated' && m.method !== 'Target.targetInfoChanged') return;
    const t = m.params.targetInfo;
    if (t.type === 'page' && t.url.startsWith(`chrome-extension://${extId}/prompt.html`)) void answer(t.targetId, t.url);
  });
  await browser.send('Target.setDiscoverTargets', { discover: true });
  if (!stored) fatal('nos2x did not store the key');
  return { extId, prompts };
}

// ---------------------------------------------------------------------------
// The scenario
// ---------------------------------------------------------------------------

type Ctx = {
  prisma: PrismaClient;
  sk: Uint8Array;
  pk: string;
  convo: Uint8Array;
  albums: [Album, Album];
  foreign: string[][];
  /** What to print when the list does not arrive: the page console, the signer's log. */
  diag?: () => Promise<string>;
  /** Heart taps whose own publish reached the relay, per signer. */
  taps: { total: number; lost: string[] };
};

async function readList(ctx: Ctx): Promise<ListView | null> {
  const events = await relayRequest({
    kinds: [SINGLE_LIST_KIND],
    authors: [ctx.pk],
  });
  const event = events.sort((a, b) => b.created_at - a.created_at)[0];
  if (!event) return null;
  let privTags: string[][] | null = [];
  if (event.content) {
    try {
      privTags = decodePrivateFavorites(nip44.decrypt(event.content, ctx.convo));
    } catch {
      privTags = null;
    }
  }
  return {
    event,
    pub: event.tags.filter((t) => t[0] === 'i'),
    privTags,
    priv: privTags ? privTags.filter((t) => t[0] === 'i') : null,
    visibility: event.tags.find((t) => t[0] === 'visibility')?.[1] ?? null,
  };
}

/** The list once it satisfies `pred`, or null after `timeoutMs`. Reports nothing. */
async function pollList(ctx: Ctx, pred: (v: ListView) => boolean, timeoutMs: number): Promise<ListView | null> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = await readList(ctx).catch(() => null);
    if (v && pred(v)) return v;
    if (Date.now() > end) return null;
    await sleep(200);
  }
}

async function waitList(ctx: Ctx, pred: (v: ListView) => boolean, what: string, timeoutMs = 60000): Promise<ListView> {
  const end = Date.now() + timeoutMs;
  let last: ListView | null = null;
  for (;;) {
    last = await readList(ctx).catch(() => last);
    if (last && pred(last)) return last;
    if (Date.now() > end) {
      bad(`the list never showed ${what} within ${timeoutMs / 1000}s`);
      if (last) note(`last event ${last.event.id.slice(0, 12)}…: public ${JSON.stringify(last.pub)} private ${JSON.stringify(last.priv)}`);
      if (ctx.diag) say((await ctx.diag()).replace(/^/gm, '     | '));
      return last ?? fatal('no list event at all on the local relay');
    }
    await sleep(200);
  }
}

async function rows(ctx: Ctx) {
  const user = await ctx.prisma.user.findUnique({
    where: { nostrPubkey: ctx.pk },
  });
  if (!user)
    return {
      user: null as null | { id: string },
      albums: [] as string[],
      tracks: [] as string[],
    };
  const albums = await ctx.prisma.favoriteAlbum.findMany({
    where: { userId: user.id },
    select: { feedId: true },
  });
  const tracks = await ctx.prisma.favoriteTrack.findMany({
    where: { userId: user.id },
    select: { trackId: true },
  });
  return {
    user,
    albums: albums.map((r) => r.feedId),
    tracks: tracks.map((r) => r.trackId),
  };
}

const isAlbum = (a: Album) => (id: string) => id === a.id || id === a.guid;
const isTrack = (t: Album['tracks'][number]) => (id: string) => id === t.id || id === t.guid || id === t.audioUrl;

async function checkRows(ctx: Ctx, want: { albums: Album[]; tracks: Album['tracks'][number][] }, label: string) {
  const r = await rows(ctx);
  const albumsOk = r.albums.length === want.albums.length && want.albums.every((a) => r.albums.some(isAlbum(a)));
  const tracksOk = r.tracks.length === want.tracks.length && want.tracks.every((t) => r.tracks.some(isTrack(t)));
  check(
    !!r.user && albumsOk && tracksOk,
    `database ${label}: ${r.albums.length} album favorite(s), ${r.tracks.length} track favorite(s)` +
      (albumsOk && tracksOk ? '' : ` — expected ${want.albums.length} and ${want.tracks.length}`),
  );
}

function checkForeign(ctx: Ctx, v: ListView, half: 'public' | 'private') {
  const list = half === 'public' ? v.pub : v.priv;
  const missing = ctx.foreign.filter((t) => !has(list, t));
  check(
    missing.length === 0,
    `the other app's ${ctx.foreign.length} entries are still on the list (${half} half)${missing.length ? ` — missing ${JSON.stringify(missing)}` : ''}`,
  );
  if (half === 'public') {
    const m = mediumOf(v.event.tags, ctx.foreign[0]);
    check(m === 'podcast', `the other app's feed is still under medium "podcast" (${m})`);
  }
}

async function heartsOf(p: Page, album: Album) {
  const titles = JSON.stringify(album.tracks.map((t) => t.title));
  return p.evaluate<{ owner: string; on: boolean }[]>(`__sk.hearts(${titles}).map(({ owner, on }) => ({ owner, on }))`);
}

async function tapHeart(p: Page, album: Album, owner: string) {
  const titles = JSON.stringify(album.tracks.map((t) => t.title));
  const r = await p.evaluate<string>(
    `(() => { const h = __sk.hearts(${titles}).filter((x) => x.owner === ${JSON.stringify(owner)}); if (h.length !== 1) return 'found ' + h.length; h[0].el.click(); return 'ok'; })()`,
  );
  if (r !== 'ok')
    fatal(`the ${owner === 'album' ? 'album' : `"${owner}"`} heart: ${r} (hearts: ${JSON.stringify(await heartsOf(p, album))})`);
}

async function waitHeart(p: Page, album: Album, owner: string, on: boolean, timeoutMs = 20000) {
  const titles = JSON.stringify(album.tracks.map((t) => t.title));
  return until(
    () => p.evaluate<boolean>(`__sk.hearts(${titles}).some((x) => x.owner === ${JSON.stringify(owner)} && x.on === ${on})`),
    timeoutMs,
    `the ${owner === 'album' ? 'album' : `"${owner}"`} heart to turn ${on ? 'on' : 'off'}`,
  );
}

async function openAlbum(p: Page, album: Album) {
  await p.goto(`${APP}/album/${album.id}`);
  await p.waitFor(
    `__sk.text().includes(${JSON.stringify(album.title)}) && __sk.hearts(${JSON.stringify(album.tracks.map((t) => t.title))}).length >= ${album.tracks.length + 1}`,
    180000,
    `the album page of ${album.title}`,
  );
  // The hearts render before the session is read; a tap before then is a guest favorite.
  await p.waitFor(`!!__sk.find('^User Menu$')`, 60000, 'the User Menu');
  await p.pass(1500);
}

/** The album-and-one-track cycle, read off the page, the relay and the rows. */
/**
 * After a heart tap: the list as the tap's own publish leaves it.
 *
 * A tap that does not publish within 30s is counted (the signer's summary
 * fails on it) and the page is reloaded, because every page load syncs the
 * list — so the #257 checks still run on what the merge produces. Under NIP-46
 * that is the path a real user is on today: the client's own per-method rate
 * limit THROWS when the per-item kind 30001 publish and the list publish ask
 * for a signature within ~500ms of each other, which one tap does.
 */
async function afterTap(ctx: Ctx, p: Page, album: Album, pred: (v: ListView) => boolean, what: string): Promise<ListView> {
  ctx.taps.total++;
  const quick = await pollList(ctx, pred, 30000);
  if (quick) {
    await p.pass(1000); // the published record is written after the relay's answer, and the next tap needs it
    return quick;
  }
  ctx.taps.lost.push(what);
  note(`the heart tap did not publish ${what} within 30s`);
  if (ctx.diag) say((await ctx.diag()).replace(/^/gm, '     | '));
  for (let i = 1; i <= 3; i++) {
    note(`reload ${i} of 3, which syncs the list on load`);
    await openAlbum(p, album);
    const v = await pollList(ctx, pred, 30000);
    if (v) return v;
  }
  return waitList(ctx, pred, what, 5000);
}

async function albumCycle(ctx: Ctx, p: Page, album: Album, half: 'public' | 'private', keptTracks: Album['tracks'][number][]) {
  const track = album.tracks[0];
  const list = (v: ListView) => (half === 'public' ? v.pub : v.priv);
  const other = (v: ListView) => (half === 'public' ? v.priv : v.pub);

  await openAlbum(p, album);
  const before = await heartsOf(p, album);
  check(before.filter((h) => h.on).length === 0, `${album.title}: every heart starts empty (${before.length} hearts)`);

  await tapHeart(p, album, 'album');
  await waitHeart(p, album, 'album', true);
  await tapHeart(p, album, track.title);
  await waitHeart(p, album, track.title, true);
  let v = await afterTap(
    ctx,
    p,
    album,
    (x) => has(list(x), feedTag(album.guid)) && has(list(x), itemTag(album.guid, track.guid)),
    `the album and "${track.title}" in the ${half} half`,
  );
  check(has(list(v), feedTag(album.guid)), `favorited: the album's feed entry is on the list (${half} half)`);
  check(has(list(v), itemTag(album.guid, track.guid)), `favorited: "${track.title}" is on the list and names the album's feed`);
  if (half === 'public') check(mediumOf(v.event.tags, feedTag(album.guid)) === 'music', 'favorited: the album sits under medium "music"');
  check((other(v) ?? []).length === 0, `favorited: nothing is in the ${half === 'public' ? 'private' : 'public'} half`);
  checkForeign(ctx, v, half);
  await checkRows(ctx, { albums: [album], tracks: [...keptTracks, track] }, 'after the two hearts');

  // The case #257 exists for: give up the album, keep its track.
  await tapHeart(p, album, 'album');
  await waitHeart(p, album, 'album', false);
  v = await afterTap(
    ctx,
    p,
    album,
    (x) => !has(list(x), feedTag(album.guid)) && has(list(x), itemTag(album.guid, track.guid)),
    `the album's feed entry gone with "${track.title}" kept`,
  );
  check(!has(list(v), feedTag(album.guid)), "unfavorited: the album's feed entry is GONE from the event");
  const entries = entriesFor(list(v), track.guid);
  check(
    entries.length === 1 && same(entries[0], itemTag(album.guid, track.guid)),
    `unfavorited: "${track.title}" is still there, once, and still names the album's feed (${JSON.stringify(entries)})`,
  );
  for (const kept of keptTracks) {
    const e = entriesFor(list(v), kept.guid);
    check(e.length === 1 && e[0].length === 3, `unfavorited: the earlier track "${kept.title}" is unchanged (${JSON.stringify(e)})`);
  }
  check((other(v) ?? []).length === 0, `unfavorited: nothing is in the ${half === 'public' ? 'private' : 'public'} half`);
  checkForeign(ctx, v, half);
  await checkRows(ctx, { albums: [], tracks: [...keptTracks, track] }, 'after the album heart went off');

  // Reload and wait: the reconcile must not bring the album back, and an
  // unchanged list must not be published again.
  const id = v.event.id;
  await openAlbum(p, album);
  await p.pass(12000);
  const after = await heartsOf(p, album);
  check(
    after.some((h) => h.owner === 'album' && !h.on) &&
      after.some((h) => h.owner === track.title && h.on) &&
      after.filter((h) => h.on).length === 1,
    `after a reload: the album heart is empty and only "${track.title}" is filled`,
  );
  const v2 = await readList(ctx);
  check(
    v2?.event.id === id,
    `after a reload: no republish (event ${id.slice(0, 12)}… ${v2?.event.id === id ? 'unchanged' : `became ${v2?.event.id.slice(0, 12)}…`})`,
  );
  await checkRows(ctx, { albums: [], tracks: [...keptTracks, track] }, 'after the reload');

  // /favorites: the album is not listed, the tracks are.
  await p.goto(`${APP}/favorites`);
  await p.waitFor(`!!__sk.find('^Tracks')`, 120000, 'the /favorites tabs');
  await p.pass(3000);
  const albumsTab = await p.evaluate<string>('__sk.text()');
  check(!albumsTab.includes(album.title), `/favorites: ${album.title} is not under Albums`);
  const want = [...keptTracks, track].map((t) => t.title);
  let clicks = 0;
  const tracksTab = await until(
    async () => {
      // The dev server can reload the page after its first compile, which opens the first tab again.
      const open = `document.querySelector('[role="tab"][aria-selected="true"]')?.innerText || ''`;
      if (!(await p.evaluate<string>(open)).startsWith('Tracks') && ++clicks) await p.evaluate(`__sk.click('^Tracks')`);
      const text = await p.evaluate<string>('__sk.text()');
      return want.every((t) => text.includes(t)) ? text : null;
    },
    30000,
    `/favorites to list ${JSON.stringify(want)}`,
  ).catch((err) => {
    bad((err as Error).message);
    return '';
  });
  if (clicks > 1) note(`the Tracks tab was opened ${clicks} times`);
  if (tracksTab) ok(`/favorites: Tracks lists ${want.map((t) => `"${t}"`).join(' and ')}`);
  return v2 ?? v;
}

async function switchToPrivate(ctx: Ctx, p: Page, keptTracks: Album['tracks'][number][]) {
  await p.goto(`${APP}/settings`);
  await p.waitFor(`!!__sk.find('^Private$', '', '[role=radio],button')`, 120000, 'the Private choice in Settings');
  await p.pass(1500);
  await p.evaluate(`__sk.click('^Private$', '', '[role=radio],button')`);
  const v = await waitList(
    ctx,
    (x) => x.visibility === 'private' && x.pub.length === 0 && !!x.priv && x.priv.length > 0,
    'the whole list moved into the private half',
    120000,
  );
  check(v.visibility === 'private', 'Private: the event states visibility "private"');
  check(v.pub.length === 0, `Private: no \`i\` tag is left in the public tags (${v.pub.length})`);
  check(!!v.event.content && v.priv !== null, `Private: content is ${v.event.content.length} bytes of NIP-44 that decrypts with the key`);
  checkForeign(ctx, v, 'private');
  for (const t of keptTracks) {
    const e = entriesFor(v.priv, t.guid);
    check(e.length === 1 && e[0].length === 3, `Private: "${t.title}" moved into the private half with its feed (${JSON.stringify(e)})`);
  }
  check(!/podcast:item:guid|podcast:guid/.test(JSON.stringify(v.event.tags)), 'Private: no guid at all is left readable in the tags');
}

/** Opens the dialog and asks for the sign-in; does not wait for it. */
async function startSignIn(p: Page, how: 'extension' | 'bunker', bunkerUri?: string) {
  await p.goto(`${APP}/`);
  await p.waitFor(`!!__sk.find('^User Menu$')`, 180000, 'the User Menu');
  await p.pass(1500);
  await p.evaluate(`__sk.click('^User Menu$')`);
  await p.waitFor(`!!__sk.find('Sign in with Nostr', 'i')`, 15000, '"Sign in with Nostr"');
  await p.evaluate(`__sk.click('Sign in with Nostr', 'i')`);
  if (how === 'extension') {
    await p.waitFor(`!!__sk.find('Browser Extension')`, 15000, 'the Browser Extension card');
    await p.evaluate(`__sk.click('Browser Extension')`);
  } else {
    await p.waitFor(`!!__sk.find('Bunker URI')`, 15000, 'the Bunker URI card');
    await p.evaluate(`__sk.click('Bunker URI')`);
    await p.waitFor(
      `!!document.querySelector('textarea[placeholder^="bunker://"],input[placeholder^="bunker://"]')`,
      15000,
      'the bunker URI field',
    );
    await p.evaluate(`document.querySelector('textarea[placeholder^="bunker://"],input[placeholder^="bunker://"]').focus()`);
    await p.s('Input.insertText', { text: bunkerUri });
    await sleep(300);
    const clicked = await p.evaluate<boolean>(`__sk.click('^Connect', 'i')`);
    if (!clicked) fatal(`no Connect button beside the bunker field (buttons: ${JSON.stringify(await p.evaluate('__sk.labels()'))})`);
  }
}

async function signIn(p: Page, how: 'extension' | 'bunker', ctx: Ctx, bunkerUri?: string) {
  await startSignIn(p, how, bunkerUri);
  const me = await until(
    () =>
      p.evaluate<string | null>(
        `fetch('/api/nostr/auth/me', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).then((j) => j && (j.user?.nostrPubkey || j.nostrPubkey) || null).catch(() => null)`,
      ),
    120000,
    'the server session after sign-in',
  );
  check(me === ctx.pk, `signed in through the real modal; the server session is the throwaway key (${me?.slice(0, 12)}…)`);
}

async function runSigner(ctx: Ctx, name: string, p: Page, how: 'extension' | 'bunker', bunkerUri?: string) {
  // On a failure: the page's favorites lines, this device's published record (what the merge
  // believes WE put on the list), and the signer's own log.
  ctx.diag = async () => {
    const record = await p
      .evaluate<string>(`localStorage.getItem('sk_single_list_published:${ctx.pk}') || '(none)'`)
      .catch((err) => `(unreadable: ${(err as Error).message})`);
    const claims = ctx.albums.map((a) => `${a.title} ${record.includes(a.guid) ? 'CLAIMED' : 'not claimed'}`).join(', ');
    return (
      `page console (favorites lines, last 25):\n${p.consoleLines.slice(-25).join('\n')}\n` +
      `published record: ${claims}\n${record.slice(0, 700)}` +
      (how === 'bunker' ? `\nnak log (last lines):\n${tail(path.join(RUN, 'nak.log'), 15)}` : '')
    );
  };
  section(`${name}: sign in`);
  await signIn(p, how, ctx, bunkerUri);
  if (how === 'bunker') {
    // The NIP-46 app keys are encrypted at rest (lib/nostr/nip46-app-keys.ts). Decrypt the
    // record in the page, then look for each private key BY VALUE in every localStorage and
    // sessionStorage entry, so a copy under any name (ours, nostr-login's) is found.
    const atRest = await p.evaluate<{ marker: string | null; keys: number; found: string[]; error?: string }>(`(async () => {
      try {
        const db = await new Promise((ok, no) => { const r = indexedDB.open('stablekraft-secure'); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        const get = (id) => new Promise((ok, no) => { const r = db.transaction('kv').objectStore('kv').get(id); r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
        const wrap = await get('wrap-key');
        const rec = await get('secret:nip46-app-keys');
        db.close();
        if (!wrap || !rec) return { marker: localStorage.getItem('sk_nip46_keys_encrypted'), keys: 0, found: [], error: 'no encrypted record' };
        const plain = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: rec.iv }, wrap, rec.ct)));
        const secrets = [plain.current, ...(plain.history || [])].filter(Boolean).map((k) => k.privateKey);
        const found = [];
        for (const [label, s] of [['localStorage', localStorage], ['sessionStorage', sessionStorage]]) {
          for (let i = 0; i < s.length; i++) {
            const k = s.key(i);
            const v = s.getItem(k) || '';
            if (secrets.some((x) => v.includes(x))) found.push(label + ':' + k);
          }
        }
        return { marker: localStorage.getItem('sk_nip46_keys_encrypted'), keys: secrets.length, found };
      } catch (err) {
        return { marker: null, keys: 0, found: [], error: String(err) };
      }
    })()`);
    check(
      atRest.marker === '1' && atRest.keys > 0 && atRest.found.length === 0 && !atRest.error,
      `the app key is encrypted at rest: ${atRest.keys} key(s) in the record, found in plain storage: ${atRest.found.join(', ') || 'nowhere'}${atRest.error ? ` (${atRest.error})` : ''}`,
    );
  }
  const start = await readList(ctx);
  check(!!start && ctx.foreign.every((t) => has(start.pub, t)), "the other app's list is there after sign-in");
  if (how === 'extension') {
    // Every publish below replaces a list that is newer than this machine's clock.
    await seedList(ctx, Math.floor(Date.now() / 1000) + 600);
    note('the list now has a time 10 minutes ahead, as from a device with a fast clock');
  }

  section(`${name}: public — favorite ${ctx.albums[0].title} and a track, then unfavorite the album`);
  await albumCycle(ctx, p, ctx.albums[0], 'public', []);

  section(`${name}: switch to Private (NIP-44)`);
  await switchToPrivate(ctx, p, [ctx.albums[0].tracks[0]]);

  section(`${name}: private — the same cycle on ${ctx.albums[1].title}`);
  await albumCycle(ctx, p, ctx.albums[1], 'private', [ctx.albums[0].tracks[0]]);

  section(`${name}: heart taps`);
  const { total, lost } = ctx.taps;
  check(
    lost.length === 0,
    `${total - lost.length} of ${total} heart taps published the list by themselves` +
      (lost.length ? ` — the page had to be reloaded for: ${lost.join('; ')}` : ''),
  );
  ctx.taps = { total: 0, lost: [] };
}

/** Back to the starting line: no favorite rows, and the other app's list as the newest event. */
async function reset(ctx: Ctx) {
  const user = await ctx.prisma.user.findUnique({
    where: { nostrPubkey: ctx.pk },
  });
  if (user) {
    await ctx.prisma.favoriteAlbum.deleteMany({ where: { userId: user.id } });
    await ctx.prisma.favoriteTrack.deleteMany({ where: { userId: user.id } });
  }
  const current = await readList(ctx);
  await seedList(ctx, Math.max(Math.floor(Date.now() / 1000), (current?.event.created_at ?? 0) + 1));
}

async function seedList(ctx: Ctx, createdAt: number, musicRun: string[][] = []) {
  const event = finalizeEvent(
    {
      kind: SINGLE_LIST_KIND,
      created_at: createdAt,
      content: '',
      tags: [
        ['alt', LIST_ALT],
        ['medium', 'podcast'],
        ...ctx.foreign,
        ...(musicRun.length ? [['medium', 'music'], ...musicRun] : []),
        ['k', 'podcast:guid'],
        ...(musicRun.length ? [['k', 'podcast:item:guid']] : []),
      ],
    },
    ctx.sk,
  );
  await relayPublish(event);
  return event;
}

/**
 * Another app's list holds item-first tags (PC20-Nostr #59). This app must read
 * each one as an item OF THE FEED IT NAMES, match a local track by that pair and
 * never by the item guid alone, and carry every tag byte for byte — never
 * rewritten feed-first, never given a feed-first twin. What it adds itself it
 * still writes feed-first. Before this, the tag was an orphan: matched by item
 * guid alone, and republished beside a feed-first copy of the same pair.
 */
async function itemFirstPhase(ctx: Ctx, browser: Browser, bunkerUri: string) {
  const [A, B] = ctx.albums;
  const held = A.tracks[1]; // a local track of A, named under A
  const wrong = B.tracks[1]; // a local track of B, named under A: the pair matches no row here
  const fresh = A.tracks[2]; // favorited on this page, so this app writes it
  const unknown = crypto.randomUUID(); // no row anywhere: carried, never resolved
  const HINT = `https://example.invalid/ep/${wrong.guid}?t=1`;
  const theirs = [itemFirstTag(held.guid, A.guid), itemFirstTag(wrong.guid, A.guid, HINT), itemFirstTag(unknown, A.guid)];

  section('Item-first (PC20-Nostr #59): another app wrote three item-first tags');
  const user = await ctx.prisma.user.findUnique({ where: { nostrPubkey: ctx.pk } });
  if (user) {
    await ctx.prisma.favoriteAlbum.deleteMany({ where: { userId: user.id } });
    await ctx.prisma.favoriteTrack.deleteMany({ where: { userId: user.id } });
  }
  const current = await readList(ctx);
  const seeded = await seedList(
    ctx,
    Math.max(Math.floor(Date.now() / 1000), (current?.event.created_at ?? 0) + 1),
    theirs,
  );
  note(`seeded: ${theirs.map((t) => JSON.stringify(t).slice(0, 60) + '…').join(' ')}`);

  // A fresh context: no stored mode, no published record from the runs above.
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const p = await openPage(browser, browserContextId);
  ctx.diag = async () => `page console (favorites lines, last 25):\n${p.consoleLines.slice(-25).join('\n')}`;
  await signIn(p, 'bunker', ctx, bunkerUri);

  // The reconcile runs on load and writes rows from the pairs it can match.
  await until(
    () => rows(ctx).then((r) => (r.tracks.some(isTrack(held)) ? true : null)),
    90000,
    'the reconcile to favorite the item-first track',
  );
  await p.pass(5000); // let the whole reconcile land before reading what it did NOT add
  await checkRows(ctx, { albums: [], tracks: [held] }, 'after the reconcile (the item-first track matched by its pair, the wrong-feed one not)');
  const r1 = await rows(ctx);
  check(!r1.tracks.some(isTrack(wrong)), `"${wrong.title}" of ${B.title}, named under ${A.title}, was NOT favorited by its item guid alone`);

  const carried = (v: ListView, when: string) => {
    for (const t of theirs) check(has(v.pub, t), `${when}: ${t[1].slice(0, 30)}… is carried byte for byte (hint ${t[2] ? 'kept' : "''"})`);
    for (const g of [held.guid, wrong.guid, unknown]) {
      const n = tagsNaming(v.pub, g);
      check(n.length === 1, `${when}: one tag names ${g.slice(0, 8)}…, no feed-first twin (${n.length})`);
    }
    check(!has(v.pub, feedTag(A.guid)), `${when}: no feed entry for ${A.title} was invented`);
    check(v.event.tags.some((t) => t[0] === 'k' && t[1] === 'podcast:item:guid'), `${when}: the list still declares k podcast:item:guid`);
  };

  // The page's own push. The seeded list is not banded (the podcast run holds a
  // feed above an artist), so this writer republishes it once.
  const pushed = await waitList(ctx, (v) => v.event.created_at > seeded.created_at, 'the push after the reconcile', 60000);
  check(pushed.event.created_at > seeded.created_at, `the push is dated after the copy it read (${pushed.event.created_at} > ${seeded.created_at})`);
  carried(pushed, 'after the push');
  checkForeign(ctx, pushed, 'public');

  section('Item-first: the pages after the sync, at phone and desktop width');
  for (const [name, width, height, mobile] of [['phone', 390, 844, true], ['desktop', 1280, 800, false]] as const) {
    await p.s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    const over = () => p.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    await p.goto(`${APP}/favorites?tab=tracks`);
    const shown = await p.waitFor(`__sk.text().includes(${JSON.stringify(held.title)})`, 30000, 'the synced track').then(() => true, () => false);
    check(shown && !(await p.evaluate<boolean>(`__sk.text().includes(${JSON.stringify(wrong.title)})`)), `${name}: Favorites lists "${held.title}" and not "${wrong.title}"`);
    check((await over()) <= 0, `${name}: Favorites has no overflow`);
    await picture(p, `favorites-${name}`);
    await p.goto(`${APP}/album/${A.id}`);
    await p.waitFor(`__sk.hearts([]).length > 0 && __sk.text().includes(${JSON.stringify(held.title)})`, 60000, 'the album page');
    await p.pass(3000);
    const hearts = await heartsOf(p, A);
    // The phone layout draws the album's heart alone; the track hearts are in a menu.
    const right = hearts.every((h) => h.on === (h.owner === held.title)) && hearts.some((h) => h.owner === (mobile ? 'album' : held.title));
    check(right, `${name}: ${mobile ? 'the album heart is empty: a song was saved, not the album' : `only "${held.title}" has a full heart on the album page (${hearts.length} drawn)`}`);
    check((await over()) <= 0, `${name}: the album page has no overflow`);
    await picture(p, `album-${name}`);
  }
  await p.s('Emulation.clearDeviceMetricsOverride');

  section('Item-first: favorite a new track of the same album here');
  await openAlbum(p, A);
  await waitHeart(p, A, held.title, true, 30000);
  ok(`the page shows "${held.title}" as favorited`);
  await tapHeart(p, A, fresh.title);
  await waitHeart(p, A, fresh.title, true);
  const v = await afterTap(ctx, p, A, (x) => has(x.pub, itemTag(A.guid, fresh.guid)), `"${fresh.title}" feed-first`);
  check(has(v.pub, itemTag(A.guid, fresh.guid)), `"${fresh.title}" is written feed-first, the form this app originates`);
  check(tagsNaming(v.pub, fresh.guid).length === 1, `"${fresh.title}" is named once`);
  carried(v, 'after the heart tap');
  await checkRows(ctx, { albums: [], tracks: [held, fresh] }, 'after the heart tap');

  section('Item-first: a reload republishes nothing');
  const before = v.event.id;
  await openAlbum(p, A);
  await p.pass(15000);
  const after = await readList(ctx);
  check(after?.event.id === before, `the list is the same event after a reload and 15s (${after?.event.id.slice(0, 12)}…)`);
  return p;
}

/**
 * The old-copy rule (PC20-Nostr vector 35). One relay holds an OLDER copy of the
 * list, then one a copy with the same `created_at` and a HIGHER `id`, while the main
 * relay holds the newest. A page load reads both, and must send the newest event
 * to the one that is behind EXACTLY AS READ: the same `id`, `sig`,
 * `created_at`, tags and `content`, with no signer call and no new publish.
 */
async function resendPhase(ctx: Ctx, p: Page, nakLog: string) {
  const [A] = ctx.albums;
  section('Old copy (PC20-Nostr vector 35): a relay that is behind gets the newest event back, unchanged');
  const current = (await readList(ctx)) ?? fatal('no list on the main relay');
  const at = Math.max(Math.floor(Date.now() / 1000), current.event.created_at + 1);
  // The same list, newer: the page reads it, finds nothing to change, and so
  // publishes nothing — anything that lands on the other relays is the resend.
  const newest = finalizeEvent(
    { kind: SINGLE_LIST_KIND, created_at: at, content: current.event.content, tags: current.event.tags },
    ctx.sk,
  );
  await relayPublish(newest, RELAY_WS);
  const held = async (url: string) =>
    (await relayRequest({ kinds: [SINGLE_LIST_KIND], authors: [ctx.pk] }, url))[0] ?? null;
  const staleBefore = await held(BIG_WS);
  check(!!staleBefore && staleBefore.created_at < newest.created_at, `the second relay holds an older copy (${staleBefore?.created_at} < ${newest.created_at})`);
  const signs = () => (tail(nakLog, 5000).match(/sign_event/g) ?? []).length;
  const signsBefore = signs();

  // Load the page, and expect `want` on the second relay exactly as it was signed.
  const loadAndExpect = async (want: Event, name: string) => {
    const loadedAt = (Date.now() - STARTED) / 1000;
    await openAlbum(p, A);
    await until(() => held(BIG_WS).then((e) => (e?.id === want.id ? true : null)), 60000, `the relay that was ${name} to hold the newest event`);
    const e = (await held(BIG_WS))!;
    check(
      e.sig === want.sig && e.created_at === want.created_at &&
        JSON.stringify(e.tags) === JSON.stringify(want.tags) && e.content === want.content,
      `the relay that was ${name} now holds the newest event byte for byte (same id, sig, created_at, tags, content)`,
    );
    await p.pass(5000);
    const main = await readList(ctx);
    check(main?.event.id === want.id, `no new publish: the main relay still holds ${want.id.slice(0, 8)}… (${main?.event.id.slice(0, 8)}…)`);
    check(signs() === signsBefore, `the signer was not asked: nak sign_event count ${signsBefore} -> ${signs()}`);
    const sent = p.consoleLines.filter((l) => l.includes('sent the newest list') && parseFloat(l) >= loadedAt);
    check(sent.length >= 1, `the page logged the resend (${sent.length} line(s))`);
  };
  await loadAndExpect(newest, 'behind');

  section('Old copy: the second relay on a tie, with a higher id');
  const sameSecond = (extra: string[][]) =>
    finalizeEvent(
      { kind: SINGLE_LIST_KIND, created_at: at + 1, content: current.event.content, tags: [...current.event.tags, ...extra] },
      ctx.sk,
    );
  const winner = sameSecond([]);
  let tie: Event;
  do {
    tie = sameSecond([['i', `podcast:guid:${crypto.randomUUID()}`]]);
  } while (tie.id <= winner.id);
  await relayPublish(winner, RELAY_WS);
  await relayPublish(tie, BIG_WS);
  check((await held(BIG_WS))?.id === tie.id, `the second relay holds the same created_at with a higher id (${tie.id.slice(0, 8)}… > ${winner.id.slice(0, 8)}…)`);
  await loadAndExpect(winner, 'on a tie');

  section('Old copy: every relay current, so a reload sends nothing');
  const reloadAt = (Date.now() - STARTED) / 1000;
  await openAlbum(p, A);
  await p.pass(10000);
  const again = p.consoleLines.filter((l) => l.includes('sent the newest list') && parseFloat(l) >= reloadAt);
  check(again.length === 0, `no resend once every relay holds the newest event (${again.length} line(s))`);
  check((await readList(ctx))?.event.id === winner.id, 'and still no new publish');
}

/**
 * The old-copy rule in doubt: an older copy can be the last good one of a list that
 * was wiped, and the send destroys it. The first two cases are Reed Bender's, from
 * the review of ReedBTC/onlyboosts#5. The main relay always holds the newest list
 * and the second one the older copy; three relays at once are in the unit tests.
 */
async function oldCopyDoubts(ctx: Ctx, browser: Browser) {
  section('Old copy in doubt: sign in');
  await reset(ctx); // a favorite that an earlier part left in the database would be published here
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const p = await openPage(browser, browserContextId);
  ctx.diag = undefined;
  // The Amber card needs a phone.
  await p.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await p.s('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36',
  });
  const signer = new StandInSigner(ctx.sk);
  cleanups.push({ name: 'stop the stand-in signer', fn: () => signer.close() });

  // Podcasts of another app: this app holds none of them, so only the read can miss them.
  const feeds = Array.from({ length: 81 }, () => feedTag(crypto.randomUUID()));
  const K = ['k', 'podcast:guid'];
  const publicList = (n: number) => ({ tags: [['alt', LIST_ALT], ['medium', 'podcast'], ...feeds.slice(0, n), K], content: '' });
  const privateList = (n: number) => ({
    tags: [['alt', LIST_ALT], ['visibility', 'private']],
    content: nip44.encrypt(JSON.stringify([['medium', 'podcast'], ...feeds.slice(0, n)]), ctx.convo),
  });
  type List = ReturnType<typeof publicList>;
  let at = Math.max(Math.floor(Date.now() / 1000), (await newestList(ctx.pk))?.created_at ?? 0);
  const sign = (list: List) => finalizeEvent({ kind: SINGLE_LIST_KIND, created_at: ++at, ...list }, ctx.sk);
  const held = async (url: string) => (await relayRequest({ kinds: [SINGLE_LIST_KIND], authors: [ctx.pk] }, url))[0] ?? null;
  const put = async (older: List, newest: List) => {
    const events = { older: sign(older), newest: sign(newest) };
    await relayPublish(events.older, BIG_WS);
    await relayPublish(events.newest, RELAY_WS);
    return events;
  };
  const setMode = (mode: 'public' | 'private') => p.evaluate(`localStorage.setItem('sk_favorites_privacy:${ctx.pk}', '${mode}')`);
  /** Load a page and wait for its sync to end. Returns what the page said about older copies. */
  const load = async (ends = 'favorites sync:', silent = false) => {
    const since = (Date.now() - STARTED) / 1000;
    const lines = (text: string) => p.consoleLines.filter((l) => l.includes(text) && parseFloat(l) >= since);
    await p.goto(`${APP}/favorites`);
    // The app waits for a silent relay until its own limit.
    if (silent) await p.clock.skipUntil(() => lines(ends).length > 0, 40000, { rate: 10 });
    await until(() => lines(ends).length > 0, 40000, `the page to say "${ends}"`).catch((e) => {
      say(p.consoleLines.slice(-30).join('\n').replace(/^/gm, '     | '));
      throw e;
    });
    await p.pass(3000);
    return lines('older copy').join('\n');
  };
  /** `sent`: the second relay has the newest list. Else it has its own copy still. Nothing is published or signed. */
  const expect = async (events: { older: Event; newest: Event }, sent: boolean, what: string) => {
    const [main, second] = await Promise.all([held(RELAY_WS), held(BIG_WS)]);
    check(second?.id === (sent ? events.newest.id : events.older.id), `${what}: the relay with the older copy ${sent ? 'got the newest list' : 'keeps it'}`);
    if (main?.id !== events.newest.id) bad(`${what}: the main relay has another list, so the page published one`);
  };

  const first = sign(publicList(5));
  await Promise.all([relayPublish(first, RELAY_WS), relayPublish(first, BIG_WS)]);
  await p.goto(`${APP}/`);
  await openMenu(p);
  await p.waitFor(`!!__sk.find('Sign in with Nostr', 'i')`, 15000, '"Sign in with Nostr"');
  await p.evaluate(`__sk.click('Sign in with Nostr', 'i')`);
  await amberSignIn(p, signer, ctx.pk);
  await load();
  const signs = signer.heard.filter((m) => m === 'sign_event').length;

  section('Old copy in doubt: no doubt, so it is sent');
  let events = await put(publicList(5), publicList(6));
  await load();
  await expect(events, true, 'one entry added');

  section('Old copy in doubt: Reed 1, twenty favorites on a relay that is silent at first, and a wipe to one');
  events = await put(publicList(20), publicList(1));
  relayProcs[1].kill('SIGSTOP');
  await load(undefined, true).finally(() => relayProcs[1].kill('SIGCONT'));
  await expect(events, false, 'the first load, that relay silent');
  await p.evaluate(`localStorage.removeItem('sk_relay_unreachable')`); // held back for 5 minutes otherwise
  check((await load()).includes('19 of the 20 entries'), 'the second load compared the two, and says what is missing');
  await expect(events, false, 'the second load, every relay answering');

  section('Old copy in doubt: half of the list removed');
  events = await put(publicList(40), publicList(20));
  check((await load()).includes('20 of the 40 entries'), 'the page says what is missing');
  await expect(events, false, 'half removed');

  section('Old copy in doubt: another account signs in while the page reads');
  events = await put(publicList(40), publicList(41));
  const { identifier } = await p.s('Page.addScriptToEvaluateOnNewDocument', {
    source: `{ const send = WebSocket.prototype.send; WebSocket.prototype.send = function (data) {
      if (String(data).startsWith('["REQ"') && String(data).includes('${SINGLE_LIST_KIND}') && !window.__was) {
        window.__was = localStorage.getItem('nostr_user');
        localStorage.setItem('nostr_user', JSON.stringify({ ...JSON.parse(window.__was), nostrPubkey: '${getPublicKey(LARGE_SK)}' }));
      }
      return send.call(this, data);
    }; }`,
  });
  await load();
  await expect(events, false, 'the account changed in the middle of the read');
  await p.s('Page.removeScriptToEvaluateOnNewDocument', { identifier });
  await p.evaluate(`localStorage.setItem('nostr_user', window.__was)`);
  await load();
  await expect(events, true, 'the first account again');

  section('Old copy in doubt: Reed 2, encrypted: 81 favorites, and a newer list of 3');
  events = await put(privateList(81), privateList(3));
  await setMode('private');
  for (const which of ['first', 'second']) {
    check((await load()).includes('another encrypted half'), `the ${which} load says that it cannot compare them`);
    await expect(events, false, `the ${which} load`);
  }

  section('Old copy in doubt: a signer that does not open the encrypted list');
  // A public list that went private: the older copy is one that everybody can read.
  events = { older: sign(publicList(5)), newest: sign(privateList(6)) };
  // The second relay holds the 81 of before, which is older than both.
  await relayPublish(events.older, BIG_WS);
  await relayPublish(events.newest, RELAY_WS);
  signer.mood = 'no-decrypt';
  await load('could not decrypt');
  await expect(events, false, 'the list did not open');
  signer.mood = 'answer';
  await load();
  await expect(events, true, 'the list opened');

  section('Old copy in doubt: another copy arrives while the signer opens the list');
  const [older, arrives] = [sign(publicList(5)), sign(publicList(40))];
  events = { older: arrives, newest: sign(privateList(6)) };
  await relayPublish(older, BIG_WS);
  await relayPublish(events.newest, RELAY_WS);
  signer.answerAfterMs = 3000;
  const opens = () => signer.heard.filter((m) => m === 'nip44_decrypt').length;
  const before = opens();
  const loaded = load();
  await until(() => opens() > before, 40000, 'the page to ask the signer');
  await relayPublish(arrives, BIG_WS);
  await loaded;
  signer.answerAfterMs = 0;
  await expect(events, false, 'a copy that nobody compared');

  check(signer.heard.filter((m) => m === 'sign_event').length === signs, 'no signature was asked for in all of this');
  await p.close();
}

// ---------------------------------------------------------------------------
// A reload right after a removal, and two tabs with two accounts
// ---------------------------------------------------------------------------

const ANDROID = 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36';

/** Sign in with a stand-in for Amber. Its card needs a phone; after that the page has the desktop layout, with a heart per song. */
async function amberAccount(p: Page, sk: Uint8Array) {
  const signer = new StandInSigner(sk);
  cleanups.push({ name: 'stop a stand-in signer', fn: () => signer.close() });
  await p.s('Emulation.setUserAgentOverride', { userAgent: ANDROID });
  await p.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await amberSignIn(p, signer, getPublicKey(sk), { link: await freshAmberLink(p) });
  await p.s('Emulation.clearDeviceMetricsOverride');
  return signer;
}

/** The page as it stands, at phone and desktop width. */
async function bothWidths(p: Page, name: string, look: () => Promise<boolean>, what: string) {
  for (const [kind, width, height, mobile] of [['phone', 390, 844, true], ['desktop', 1280, 800, false]] as const) {
    await p.s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await sleep(500);
    const over = await p.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
    check((await look()) && over <= 0, `${kind}: ${what}, no overflow`);
    await picture(p, `${name}-${kind}`);
  }
  await p.s('Emulation.clearDeviceMetricsOverride');
}

async function removedSong(ctx: Ctx, browser: Browser) {
  const [A] = ctx.albums;
  const song = A.tracks[0];
  section('A removed song: favorite one song of an album, and not the album');
  await reset(ctx);
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const p = await openPage(browser, browserContextId);
  ctx.diag = async () => p.consoleLines.slice(-25).join('\n');
  await amberAccount(p, ctx.sk);
  await openAlbum(p, A);
  await tapHeart(p, A, song.title);
  await waitList(ctx, (v) => has(v.pub, itemTag(A.guid, song.guid)), `"${song.title}"`);
  await checkRows(ctx, { albums: [], tracks: [song] }, 'with the song');
  await p.pass(2000); // the published record is written after the relay's answer

  section('A removed song: remove it, and reload before the list goes out');
  await tapHeart(p, A, song.title);
  await until(() => rows(ctx).then((r) => (r.tracks.length === 0 ? true : null)), 20000, 'the row to go', 20);
  await p.s('Page.reload');
  check(has((await readList(ctx))?.pub ?? null, itemTag(A.guid, song.guid)), 'the list still names the song when the page loads again');
  const v = await waitList(ctx, (x) => !has(x.pub, itemTag(A.guid, song.guid)), 'the removal');
  await p.pass(4000);
  check(!has((await readList(ctx))!.pub, feedTag(A.guid)), `the list does not name ${A.title}`);
  checkForeign(ctx, v, 'public');
  await checkRows(ctx, { albums: [], tracks: [] }, 'after the reload');

  await p.goto(`${APP}/favorites`);
  await p.pass(4000);
  await bothWidths(p, 'removed-favorites', () => p.evaluate<boolean>(`!__sk.text().includes(${JSON.stringify(A.title)})`), `Favorites does not show ${A.title}`);
  await openAlbum(p, A);
  await bothWidths(p, 'removed-album', async () => (await heartsOf(p, A)).every((h) => !h.on), 'every heart of the album page is empty');
  await p.close();
}

/** For a tab that the browser froze: it learns of no sign-out and no sign-in in another tab (lib/auth/browser-account.ts), or it loads again. */
const FROZEN_TAB = `(() => { const get = Storage.prototype.getItem;
  Storage.prototype.getItem = function (key) { return key === 'sk_last_account' || key === 'sk_last_sign_out' ? null : get.call(this, key); }; })();`;

async function twoAccounts(ctx: Ctx, browser: Browser) {
  const [A, B] = ctx.albums;
  const [song, later] = A.tracks;
  const two: Ctx = { ...ctx, sk: LARGE_SK, pk: getPublicKey(LARGE_SK), convo: nip44.getConversationKey(LARGE_SK, getPublicKey(LARGE_SK)) };

  section('Two accounts: the first one signs in and favorites an album');
  await reset(ctx);
  await reset(two);
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const first = await openPage(browser, browserContextId);
  ctx.diag = async () => first.consoleLines.slice(-25).join('\n');
  // The request for the favorites of this account waits while `__hold` is set. And `next dev`
  // may not reload this tab when the other one opens a new page: the tab must stay as it is.
  await first.s('Page.addScriptToEvaluateOnNewDocument', {
    source: `${FROZEN_TAB} (() => { window.WebSocket = new Proxy(window.WebSocket, { construct: (Real, args) => String(args[0]).includes('webpack-hmr')
      ? Object.assign(new EventTarget(), { readyState: 0, send() {}, close() {} }) : new Real(...args) });
      const real = window.fetch; window.__waiting = 0; window.fetch = async (...args) => {
      if (window.__hold && String(args[0]).includes('/api/favorites/sync-items')) { window.__waiting++; while (window.__hold) await new Promise((go) => setTimeout(go, 50)); }
      return real(...args);
    }; })()`,
  });
  const signer = await amberAccount(first, ctx.sk);
  const signs = () => signer.heard.filter((m) => m === 'sign_event').length;
  await first.goto(`${APP}/favorites`); // compiled now, so the later visit is no new build
  await openAlbum(first, A);
  await tapHeart(first, A, 'album');
  await waitList(ctx, (v) => has(v.pub, feedTag(A.guid)), A.title);
  await first.pass(2000);

  section('Two accounts: the other tab signs out between a heart tap and its sync');
  const second = await openPage(browser, browserContextId);
  await second.goto(`${APP}/settings`);
  await second.waitFor(`!!__sk.find('^Logout$')`, 60000, 'the Logout button');
  await second.pass(4000); // its own page load syncs too
  const settled = (await readList(ctx))!;
  await first.s('Page.bringToFront');
  await first.evaluate(`window.__hold = true`);
  await tapHeart(first, A, song.title);
  await first.waitFor(`window.__waiting > 0`, 20000, 'the sync of the tap');
  await second.evaluate(`__sk.click('^Logout$')`);
  await until(
    () => second.evaluate<number>(`fetch('/api/nostr/auth/session', { cache: 'no-store' }).then((r) => r.status)`).then((s) => s === 401),
    20000,
    'the session to end',
  );
  await first.evaluate(`window.__hold = false`);
  await first.pass(6000);
  check((await readList(ctx))?.event.id === settled.event.id, `the first tab published nothing: ${A.title} is still on the list`);
  await checkRows(ctx, { albums: [A], tracks: [song] }, 'of the first account: nothing is lost');

  section('Two accounts: the second one signs in in the other tab');
  await second.s('Page.bringToFront');
  await amberAccount(second, two.sk);
  await openAlbum(second, B);
  await tapHeart(second, B, 'album');
  await waitList(two, (v) => has(v.pub, feedTag(B.guid)), B.title);
  await second.pass(3000);
  const before = { one: (await readList(ctx))!.event.id, two: (await readList(two))!.event.id, signs: signs() };
  const unchanged = async (what: string) => {
    await first.pass(6000);
    const now = { one: await readList(ctx), two: await readList(two) };
    check(now.one?.event.id === before.one, `${what}: the list of the first account is the same event`);
    check(now.two?.event.id === before.two, `${what}: the list of the second account is the same event`);
    check(signs() === before.signs, `${what}: the first signer was asked to sign nothing`);
    await checkRows(ctx, { albums: [A], tracks: [song] }, `${what}, first account`);
    await checkRows(two, { albums: [B], tracks: [] }, `${what}, second account`);
  };

  section('Two accounts: a heart tap in the first tab, which still shows the first account');
  await first.s('Page.bringToFront');
  await tapHeart(first, A, later.title);
  const said = await first.waitFor(`__sk.text().includes('Another account is signed in')`, 15000, 'the message').then(() => true, () => false);
  check(said, 'the page says that another account is signed in, and to reload');
  check((await heartsOf(first, A)).some((h) => h.owner === later.title && !h.on), 'the heart is empty again');
  await unchanged('after the tap');

  section('Two accounts: the first tab syncs again (Retry on Favorites)');
  await first.evaluate(`window.next.router.push('/favorites')`);
  await first.waitFor(`location.pathname === '/favorites'`, 60000, 'Favorites');
  const notice = `__sk.text().includes("couldn't load or save your favorites for the sync")`;
  const shown = await first.waitFor(notice, 20000, 'the notice').then(() => true, () => false);
  await bothWidths(first, 'stale-tab', () => first.evaluate<boolean>(`${notice} && !__sk.text().includes(${JSON.stringify(B.title)})`), 'the page says that the sync stopped, and shows no favorite of the second account');
  if (shown) await first.evaluate(`__sk.click('^Retry$')`);
  await unchanged('after Retry');

  section('Two accounts: a reload brings the first tab to the second account');
  await first.goto(`${APP}/favorites?tab=albums`);
  const mine = `__sk.text().includes(${JSON.stringify(B.title)}) && !__sk.text().includes(${JSON.stringify(A.title)})`;
  await first.waitFor(mine, 60000, B.title).catch(() => {});
  await bothWidths(first, 'after-reload', () => first.evaluate<boolean>(mine), `Favorites shows ${B.title} and not ${A.title}`);
  await unchanged('after the reload');
  await second.close();
  await first.close();
}

// ---------------------------------------------------------------------------
// A list whose signing request no longer fits a strfry relay
// ---------------------------------------------------------------------------

const LARGE_SK = generateSecretKey();

/**
 * The size and the shape that broke on 2026-12-19: 234 feed entries and 230
 * items, 40.5 KB as an event. The event itself fits every relay. The request to
 * sign it does not: NIP-44 pads a plaintext above 40,960 bytes to 49,152, base64
 * adds a third, and the kind 24133 event is 66 KB.
 */
function largeForeignList(): string[][] {
  const feeds = Array.from({ length: 234 }, () => crypto.randomUUID());
  const items = Array.from({ length: 230 }, (_, i) => itemTag(feeds[i % 158], crypto.randomUUID()));
  return [...feeds.map(feedTag), ...items];
}

async function newestList(pk: string): Promise<Event | null> {
  const found = await Promise.all([RELAY_WS, BIG_WS].map((r) => relayRequest({ kinds: [SINGLE_LIST_KIND], authors: [pk] }, r).catch(() => [])));
  return found.flat().sort((a, b) => b.created_at - a.created_at)[0] ?? null;
}

async function amberLink(p: Page): Promise<string> {
  await p.waitFor(`!!__sk.find('^Amber')`, 15000, 'the Amber card');
  await p.evaluate(`__sk.click('^Amber')`);
  return p.waitFor<string>(
    `[...document.querySelectorAll('input[readonly]')].map((i) => i.value).find((v) => v.startsWith('nostrconnect://')) || ''`,
    30000,
    'the pairing link for Amber',
  ).catch(async (e) => {
    const dialog = await p.evaluate<string>(`document.querySelector('[role="dialog"]')?.innerText ?? 'no dialog'`);
    say([dialog, ...p.consoleLines.slice(-20)].join('\n').replace(/^/gm, '     | '));
    throw e;
  });
}

async function freshAmberLink(p: Page): Promise<string> {
  await p.goto(`${APP}/`);
  await p.waitFor(`!!__sk.find('^User Menu$')`, 180000, 'the User Menu');
  await p.pass(1500);
  await p.evaluate(`__sk.click('^User Menu$')`);
  await p.waitFor(`!!__sk.find('Sign in with Nostr', 'i')`, 15000, '"Sign in with Nostr"');
  await p.evaluate(`__sk.click('Sign in with Nostr', 'i')`);
  return amberLink(p);
}

const SIGN_IN_AGAIN = 'Please sign in again with your signer app.';
const SIGN_IN_KEYS = ['nostr_user', 'nostr_login_type', 'nostr_nip46_connection', 'nostr_nip46_connections_by_pubkey', 'nostr_signer_proved_account'];

/** Make the saved sign-in of this page look like one from before 2026-12-19: nothing says that it was proved. */
async function makeOld(p: Page) {
  await p.evaluate(`(() => {
    localStorage.removeItem('nostr_signer_proved_account');
    for (const k of ['nostr_nip46_connection', 'nostr_nip46_connections_by_pubkey']) {
      const v = localStorage.getItem(k);
      if (v) localStorage.setItem(k, v.replaceAll(',"proven":true', ''));
    }
  })()`);
}

/** Load the app with an old sign-in, and see it end with one line, here and on the server. */
async function signInEnds(p: Page, what: string, limitMs = 60000) {
  await p.goto(`${APP}/`);
  const said = await p.waitFor(`document.body.innerText.includes(${JSON.stringify(SIGN_IN_AGAIN)})`, limitMs, 'the line').then(() => true, () => false);
  check(said, `${what} ends at the next page load, and says "${SIGN_IN_AGAIN}"`);
  const left = await p.evaluate<string[]>(`${JSON.stringify(SIGN_IN_KEYS)}.filter((k) => localStorage.getItem(k) && localStorage.getItem(k) !== '{}')`);
  const session = await p.evaluate<number>(`fetch('/api/nostr/auth/session', { cache: 'no-store' }).then((r) => r.status)`);
  check(left.length === 0 && session === 401, `nothing of it is left: saved keys ${left.join(', ') || 'none'}, the server session answers ${session}`);
}

/** One picture in $E2E_SCREENS. Nothing without it. */
async function picture(p: Page, name: string) {
  if (!process.env.E2E_SCREENS) return;
  const { data } = await p.s('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(path.join(process.env.E2E_SCREENS, `${name}.png`), Buffer.from(data, 'base64'));
}

/** Desktop and phone pictures in $E2E_SCREENS. Nothing without it. */
async function screenshots(p: Page, name: string) {
  if (!process.env.E2E_SCREENS) return;
  for (const [kind, width, height, mobile] of [['desktop', 1280, 800, false], ['phone', 390, 844, true]] as const) {
    await p.s('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: mobile ? 3 : 1, mobile });
    await sleep(400);
    await picture(p, `${name}-${kind}`);
  }
}

const DAY = 24 * 60 * 60 * 1000;
const clocks = new WeakMap<Page, string>();
/**
 * From the next page load on, the clock of this page is `days` ahead. The signer and the server keep
 * the real time, and the server refuses a login from the future: put the clock back before a sign-in.
 */
async function moveClock(p: Page, days: number) {
  const before = clocks.get(p);
  if (before) await p.s('Page.removeScriptToEvaluateOnNewDocument', { identifier: before });
  const { identifier } = await p.s('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      window.__skAhead = ${days * DAY};
      const real = Date, now = () => real.now() + window.__skAhead;
      window.Date = new Proxy(real, {
        construct: (T, args) => (args.length ? new T(...args) : new T(now())),
        apply: () => new real(now()).toString(),
        get: (T, key) => (key === 'now' ? now : Reflect.get(T, key)),
      });
    })()`,
  });
  clocks.set(p, identifier);
}
/**
 * The real time again, also in the page that is open. The end of each saved signer moves back too:
 * one that has ended must not start to live again.
 */
async function clockBack(p: Page) {
  await moveClock(p, 0);
  await p.evaluate(`(() => {
    const back = (row) => ({ ...row, expiresAt: row.expiresAt - window.__skAhead });
    const change = (key, how) => {
      const saved = JSON.parse(localStorage.getItem(key) || 'null');
      if (saved) localStorage.setItem(key, JSON.stringify(how(saved)));
    };
    change('nostr_nip46_connection', back);
    change('nostr_nip46_connections_by_pubkey', (all) => Object.fromEntries(Object.entries(all).map(([k, rows]) => [k, rows.map(back)])));
    window.__skAhead = 0;
  })()`);
}

const ENDED = 'Your signer is no longer connected. A connection ends after 7 days without use.';
const RESTORE = 'Restore from Nostr';

/** Load the app again, open the wallet picker, and look for `text` in it. */
async function walletPicker(p: Page, what: string, text: string) {
  await p.goto(`${APP}/`);
  await openMenu(p);
  await p.waitFor(`!!__sk.find('Connect Lightning Wallet', 'i')`, 15000, '"Connect Lightning Wallet"');
  await p.evaluate(`__sk.click('Connect Lightning Wallet', 'i')`);
  const shown = await p
    .waitFor(`(document.querySelector('[aria-label="Connect a Lightning wallet"]')?.innerText || '').includes(${JSON.stringify(text)})`, 60000, text)
    .then(() => true, () => false);
  check(shown, what);
}

async function openMenu(p: Page) {
  await p.waitFor(`!!__sk.find('^User Menu$')`, 60000, 'the User Menu');
  await p.pass(1500);
  await p.evaluate(`__sk.click('^User Menu$')`);
}

async function amberSignIn(p: Page, signer: StandInSigner, pk: string, on: { link?: string; relays?: string[] } = {}): Promise<string[]> {
  const relays = await signer.pair(on.link ?? (await amberLink(p)), { relays: on.relays });
  await p.waitFor(`localStorage.getItem('nostr_login_type') === 'nip46' && !document.querySelector('input[readonly]')`, 60000, 'the sign-in to finish');
  const me = await until(
    () =>
      p.evaluate<string | null>(
        `fetch('/api/nostr/auth/me', { cache: 'no-store' }).then((r) => r.ok ? r.json() : null).then((j) => j && (j.user?.nostrPubkey || j.nostrPubkey) || null).catch(() => null)`,
      ),
    60000,
    'the server session after the pairing',
  );
  check(me === pk, `signed in over a nostrconnect:// link on ${relays.length} relay(s): ${relays.join(', ')}`);
  return relays;
}

async function largeList(album: Album) {
  section('A large list through a remote signer, at phone width');
  const pk = getPublicKey(LARGE_SK);
  const theirs = largeForeignList();
  const seed = finalizeEvent(
    {
      kind: SINGLE_LIST_KIND,
      created_at: Math.floor(Date.now() / 1000) - 600,
      content: '',
      tags: [['alt', LIST_ALT], ['visibility', 'public'], ['medium', 'music'], ...theirs, ['k', 'podcast:guid'], ['k', 'podcast:item:guid']],
    },
    LARGE_SK,
  );
  await Promise.all([relayPublish(seed, RELAY_WS), relayPublish(seed, BIG_WS)]);
  const bytes = Buffer.byteLength(JSON.stringify(seed));
  check(bytes < STRFRY_MAX_EVENT, `seeded ${theirs.length} entries of another app: the list event is ${bytes} bytes, and the small relay takes it`);

  const browser = await Browser.launch('large');
  const p = await openPage(browser);
  await p.s('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await p.s('Emulation.setUserAgentOverride', {
    userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Mobile Safari/537.36',
  });
  const signer = new StandInSigner(LARGE_SK);
  cleanups.push({ name: 'stop the stand-in signer', fn: () => signer.close() });
  const entriesOf = (e: Event | null) => (e ? e.tags.filter((t) => t[0] === 'i') : []);
  const keepsTheirs = (e: Event | null) => theirs.every((t) => has(entriesOf(e), t));
  const listWith = (tag: string[], ms: number) =>
    until(async () => { const e = await newestList(pk); return has(entriesOf(e), tag) ? e : null; }, ms, 'the list').catch(() => null);
  const diag = () => say(p.consoleLines.slice(-14).join('\n').replace(/^/gm, '     | '));

  await p.goto(`${APP}/`);
  await p.waitFor(`!!__sk.find('^User Menu$')`, 180000, 'the User Menu');
  await p.pass(1500);
  await p.evaluate(`__sk.click('^User Menu$')`);
  await p.waitFor(`!!__sk.find('Sign in with Nostr', 'i')`, 15000, '"Sign in with Nostr"');
  await p.evaluate(`__sk.click('Sign in with Nostr', 'i')`);
  await amberSignIn(p, signer, pk);

  // The phone layout draws the album's heart alone; the track hearts are in a menu.
  const openOnPhone = async () => {
    await p.goto(`${APP}/album/${album.id}`);
    await p.waitFor(`__sk.hearts([]).length > 0 && __sk.text().includes(${JSON.stringify(album.title)})`, 60000, 'the album page at phone width');
    await p.waitFor(`!!__sk.find('^User Menu$')`, 30000, 'the User Menu');
    await p.pass(1500);
  };
  const tapAlbum = async (on: boolean) => {
    await p.evaluate(`__sk.hearts([])[0].el.click()`);
    await p.waitFor(`__sk.hearts([])[0].on === ${on}`, 20000, `the album heart to turn ${on ? 'on' : 'off'}`);
  };
  await openOnPhone();
  await tapAlbum(true);
  const saved = await p.evaluate<string[]>(`JSON.parse(localStorage.getItem('nostr_nip46_connection')).relays ?? []`);
  check(saved.join() === [RELAY_WSS, BIG_WSS].join(), `after the sign-in and two page loads the saved pairing still names both relays (${saved.length})`);
  const published = await listWith(feedTag(album.guid), 45000);
  check(!!published, 'a heart tap reaches the shared list');
  check(keepsTheirs(published ?? (await newestList(pk))), `all ${theirs.length} entries of the other app are still on the list`);
  const refused = tail(path.join(RUN, 'relay.log'), 200).match(/refused kind 24133: .*/g) ?? [];
  check(refused.length > 0, `the small relay refused the signing request: ${refused[0] ?? 'it refused nothing'}`);
  check(
    signer.refusedReplies.some((r) => /too large/.test(r)),
    'and the answer of the signer, so the other relay carried both',
  );
  if (!published) diag();

  await tapAlbum(false);
  const without = await until(async () => { const e = await newestList(pk); return has(entriesOf(e), feedTag(album.guid)) ? null : e; }, 45000, 'the removal').catch(() => null);
  check(!!without && keepsTheirs(without), 'an unfavorite takes that one entry off, and no other');

  // What a pairing from before the fix looks like: one relay, the small one.
  const setRelays = (relays: string[] | undefined) =>
    p.evaluate(`(() => {
      const relays = ${JSON.stringify(relays) ?? 'undefined'};
      const one = JSON.parse(localStorage.getItem('nostr_nip46_connection'));
      localStorage.setItem('nostr_nip46_connection', JSON.stringify({ ...one, relays }));
      const all = JSON.parse(localStorage.getItem('nostr_nip46_connections_by_pubkey'));
      for (const k of Object.keys(all)) all[k] = all[k].map((c) => ({ ...c, relays }));
      localStorage.setItem('nostr_nip46_connections_by_pubkey', JSON.stringify(all));
    })()`);
  const said = (text: string, ms: number) =>
    until(async () => p.consoleLines.some((l) => l.includes(text)), ms, text).then(() => true).catch(() => false);
  const before = await newestList(pk);
  await setRelays(undefined);
  await signer.listenOn([RELAY_WSS]);
  await openOnPhone();
  const tapped = Date.now();
  await tapAlbum(true);
  const named = await said('The request is too large for the relay your signer uses', 60000);
  check(named, `a pairing on the small relay alone says that the request is too large (after ${Math.round((Date.now() - tapped) / 1000)}s)`);
  check((await newestList(pk))?.id === before?.id, 'and the list on the relays is untouched');
  if (!named) diag();

  // /favorites names the reason, and its button must be able to fix it.
  const noticeText = `(document.querySelector('[role="status"].text-yellow-200')?.innerText ?? '')`;
  const openFavorites = async () => {
    await p.goto(`${APP}/favorites`);
    await p.waitFor(`!!__sk.find('^User Menu$')`, 60000, 'the User Menu');
  };
  const noticeSays = async (text: string, name: string) => {
    const shown = await p.waitFor(`${noticeText}.includes(${JSON.stringify(text)})`, 60000, name).then(() => true).catch(() => false);
    const seen = await p.evaluate<string>(noticeText);
    check(shown, `${name}: "${seen.replace(/\s+/g, ' ')}"`);
    const box = await p.evaluate<{ over: number; h: number; w: number }>(`(() => {
      const b = document.querySelector('[role="status"].text-yellow-200 button')?.getBoundingClientRect();
      const d = document.documentElement;
      return { over: d.scrollWidth - d.clientWidth, h: b?.height ?? 0, w: b?.width ?? 0 };
    })()`);
    check(box.over <= 0 && box.h >= 24 && box.w >= 24, `${name}: no overflow at phone width, the button is ${Math.round(box.w)} by ${Math.round(box.h)} px`);
    if (!shown) diag();
  };
  // This account has no display name, so NostrContext reads its profile again (auth/me, about 3 s) and the
  // answer loads /favorites anew. A dialog that the notice opened before that answer is gone after it.
  const pressNotice = async () => {
    await p.waitFor(`performance.getEntriesByType('resource').some((e) => e.name.includes('/api/nostr/auth/me'))`, 30000, 'the second profile read');
    await p.pass(1500);
    await p.waitFor(`${noticeText} !== ''`, 30000, 'the notice');
    await p.evaluate(`document.querySelector('[role="status"].text-yellow-200 button').click()`);
  };
  const noticeGone = (name: string) =>
    p.waitFor(`${noticeText} === ''`, 60000, name).then(() => true).catch(() => false).then((gone) => check(gone, name));
  const shot = (name: string) => screenshots(p, name);

  await openFavorites();
  await noticeSays('too large for the connection to your signer', 'the notice for a small relay');
  await shot('favorites-too-large');
  // A dialog closed without a sign-in must not finish its pairing later.
  await pressNotice();
  const abandoned = await amberLink(p);
  await p.evaluate(`document.querySelector('[role="dialog"] [aria-label="Close"]').click()`);
  await p.waitFor(`!document.querySelector('input[readonly]')`, 10000, 'the sign-in dialog to close');
  await p.pass(1000);
  await signer.pair(abandoned);
  await p.pass(3000);
  check(
    await p.evaluate<boolean>(`!JSON.parse(localStorage.getItem('nostr_nip46_connection') || 'null')`),
    'a pairing that the user closed is not finished by a late answer of the signer',
  );
  await pressNotice();
  await amberSignIn(p, signer, pk);
  const repaired = await listWith(feedTag(album.guid), 60000);
  check(!!repaired && keepsTheirs(repaired), '"Sign in again" pairs over both relays, and the favorite that waited is published with every other entry');
  if (!repaired) diag();
  await openFavorites();
  await p.pass(4000);
  await noticeGone('the notice is gone after the new pairing');

  // 8 days without use: there is no signer to retry with, so the notice opens the sign-in.
  await moveClock(p, 8);
  await openOnPhone();
  await tapAlbum(false);
  await openFavorites();
  await noticeSays(ENDED, 'the notice for a signer that was not used for 8 days');
  await shot('favorites-signer-ended');
  await clockBack(p);
  await pressNotice();
  await amberSignIn(p, signer, pk);
  const again = await until(async () => { const e = await newestList(pk); return has(entriesOf(e), feedTag(album.guid)) ? null : e; }, 60000, 'the removal').catch(() => null);
  check(!!again && keepsTheirs(again), '"Sign in again" connects the signer, and the change that waited is published with every other entry');
  await openOnPhone();
  await tapAlbum(true);
  check(!!(await listWith(feedTag(album.guid), 45000)), 'and the next heart tap is published');

  // A publish replaces the list, so an answer that is not the list that was asked for must go nowhere.
  const whole = await newestList(pk);
  signer.mood = 'half-the-list';
  await openOnPhone();
  await tapAlbum(false);
  const stopped = await said('The signer answered with a different event', 60000);
  check(stopped, 'a signer that answers with half of the list is not believed');
  check((await newestList(pk))?.id === whole?.id, 'and the list on the relays is untouched');
  if (!stopped) diag();
  signer.mood = 'reject';
  await openFavorites();
  await noticeSays("Your signer didn't sign the favorites list", 'the notice for a signer that says no');
  await shot('favorites-signer');
  signer.mood = 'answer';
  await pressNotice();
  const removed = await until(async () => { const e = await newestList(pk); return has(entriesOf(e), feedTag(album.guid)) ? null : e; }, 45000, 'the removal').catch(() => null);
  check(!!removed && keepsTheirs(removed), 'Retry publishes the change that waited, with every other entry');
  await noticeGone('and the notice is gone');

  // Relays that answer and take everything but the list. A restart also empties them.
  const restart = async (env: Record<string, string>) => {
    await stopRelays();
    startRelays(env);
    await relaysUp();
    await signer.listenOn([RELAY_WSS, BIG_WSS]);
  };
  await restart({ REFUSE_KINDS: String(SINGLE_LIST_KIND) });
  await openOnPhone();
  await tapAlbum(true);
  await said('every relay refused the event', 45000);
  await openFavorites();
  await noticeSays('none of them accepted your favorites list', 'the notice for relays that refuse the list');
  await shot('favorites-refused');
  await stopRelays();
  await pressNotice();
  await noticeSays("Couldn't reach the relays", 'the notice for relays that are away');
  await shot('favorites-relays');
  await restart({});
  await Promise.all([relayPublish(removed ?? seed, RELAY_WS), relayPublish(removed ?? seed, BIG_WS)]);
  await pressNotice();
  const back = await listWith(feedTag(album.guid), 60000);
  check(!!back && keepsTheirs(back), 'Retry after the relays are back publishes the favorite, with every other entry');
  await noticeGone('and the notice is gone again');
  if (!back) diag();
  await browser.close();
}

// ---------------------------------------------------------------------------
// Who may finish a pairing
// ---------------------------------------------------------------------------

/**
 * The pairing link carries a secret, and the signer that returns it is the
 * signer (NIP-46). Anything else leaves the link open and changes nothing.
 */
async function pairingSecret(ctx: Ctx, nak: string) {
  section('A pairing link takes the answer with its secret, and no other');
  const browser = await Browser.launch('pairing');
  const other = new StandInSigner(generateSecretKey());
  cleanups.push({ name: 'stop the other signer', fn: () => other.close() });

  // Each case has its own browser context and its own signer, so they run side by side.
  const pairs = async (name: string, relays?: string[]) => {
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    const p = await openPage(browser, browserContextId);
    const sk = generateSecretKey();
    const signer = new StandInSigner(sk);
    cleanups.push({ name: 'stop the stand-in signer', fn: () => signer.close() });
    // With one relay there is a second tab. The dialog looks every 2 s for the row of its pairing; here it waits for `__look`.
    const second = relays && (await openPage(browser, browserContextId));
    if (second) {
      await second.goto(`${APP}/settings`);
      await p.s('Page.addScriptToEvaluateOnNewDocument', {
        source: `{ const real = window.setInterval; window.setInterval = (f, ms, ...rest) => real(ms === 2000 ? () => window.__look && f() : f, ms, ...rest); }`,
      });
    }
    const link = await freshAmberLink(p);
    if (!relays) {
      const state = `['nostr_nip46_connection', 'nostr_user', 'nostr_login_type', 'nostr_pending_nwc_backup_offer'].filter((k) => localStorage.getItem(k))`;
      const notASignIn = async (what: string) => {
        await p.pass(3000);
        const set = await p.evaluate<string[]>(state);
        check(set.length === 0 && other.heard.length === 0, `${what} is not a sign-in${set.length ? `: it set ${set.join(', ')}` : ''}`);
      };
      const key = other.signerPubkey;
      for (const content of [JSON.stringify({ id: 'x', result: key }), key]) {
        await relayPublish(finalizeEvent({ kind: 24133, created_at: Math.floor(Date.now() / 1000), tags: [], content }, generateSecretKey()), RELAY_WS);
        await notASignIn(`an event of ${content.length} characters that is not sealed for this app`);
      }
      for (const answer of ['ack', 'f'.repeat(32), key]) {
        await other.pair(link, { answer });
        await notASignIn(`an answer of ${answer.length} characters that is not the secret`);
      }
      const hint = await p.evaluate<string>(`document.querySelector('[role="status"].text-yellow-200')?.innerText || ''`);
      check(/not with the code of this link/.test(hint), 'the dialog says that a signer answered without the code of the link');
      await screenshots(p, 'signer-answered-without-code');
      const over = await p.evaluate<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`);
      check(over <= 0, 'no overflow at phone width');
    }
    const LIST = `localStorage.getItem('nostr_nip46_connections_by_pubkey')`;
    const loadsMeanwhile = async (tab: Page) => {
      await tab.waitFor(`!!${LIST}`, 60000, 'the row of the pairing');
      await tab.goto(`${APP}/`);
      const cleared = await tab.waitFor(`!${LIST} && !localStorage.getItem('nostr_user')`, 30000, 'the clean-up').then(() => true, () => false);
      check(cleared && (await tab.evaluate<boolean>(`!!localStorage.getItem('nostr_nip46_connection')`)), 'a page load in another tab, with nobody signed in yet, clears the saved list and leaves the row of the pairing');
      await p.evaluate(`window.__look = true`);
    };
    await Promise.all([amberSignIn(p, signer, getPublicKey(sk), { link, relays }), second && loadsMeanwhile(second)]);
    if (second) {
      check((await second.evaluate<string>(`${LIST} || ''`)).includes(getPublicKey(sk)), 'and that sign-in finishes, and is saved');
      await second.close();
    }
    note(`paired over ${name}`);
    const saved = () => p.evaluate<{ signerAppPubkey?: string; proven?: boolean; pubkey?: string }>(`JSON.parse(localStorage.getItem('nostr_nip46_connection'))`);
    const isSaved = async (when: string) => {
      const c = await saved();
      check(c.signerAppPubkey === signer.signerPubkey && c.pubkey === getPublicKey(sk) && c.proven === true, `${when}: the saved signer is the one that returned the secret`);
    };
    await isSaved('after the pairing');
    if (!relays) {
      // The secret is good once: a second signer with the same link changes nothing.
      const requests = other.heard.length;
      await other.pair(link);
      await p.pass(3000);
      check(other.heard.length === requests, 'the secret is accepted one time: a second signer gets no request');
      await isSaved('after the second answer');

      await walletPicker(p, 'after a reload the signer is connected again, and the wallet backup is there', RESTORE);
      await isSaved('after the reload');

      const account = getPublicKey(sk);
      const user = await ctx.prisma.user.findUniqueOrThrow({ where: { nostrPubkey: account } });
      const track = await ctx.prisma.track.findFirstOrThrow({ where: { guid: ctx.albums[0].tracks[0].guid } });
      await ctx.prisma.favoriteTrack.create({ data: { userId: user.id, trackId: track.id } });
      const favorites = () => p.evaluate<string>(`fetch('/api/favorites/tracks', { cache: 'no-store' }).then((r) => r.text())`);
      check((await favorites()).includes(track.title), 'the account has a favorite');
      const settings = () => p.evaluate<Record<string, string>>(`Object.fromEntries(Object.entries(localStorage).filter(([k]) => !${JSON.stringify(SIGN_IN_KEYS)}.includes(k)))`);
      await p.evaluate(`localStorage.setItem('sk_data_saver', '1')`);
      const before = await settings();
      await makeOld(p);
      const savedOne = `localStorage.getItem('nostr_user') && localStorage.getItem('nostr_nip46_connection') ? 'kept' : 'gone'`;
      await p.send('Network.enable');
      await p.send('Network.setBlockedURLs', { urls: ['*/api/nostr/auth/logout'] });
      await p.goto(`${APP}/`);
      await p.pass(5000);
      check((await p.evaluate<string>(savedOne)) === 'kept', 'with the server out of reach the old sign-in is left whole for the next load');
      await p.send('Network.setBlockedURLs', { urls: [] });
      await signInEnds(p, 'a sign-in from before the proof was recorded');
      await screenshots(p, 'old-sign-in-ended');
      const after = await settings();
      const lost = Object.keys(before).filter((k) => after[k] === undefined);
      check(lost.length === 0, `no other saved value of this browser is gone (${Object.keys(before).length} kept${lost.length ? `, lost: ${lost.join(', ')}` : ''})`);
      check((await ctx.prisma.favoriteTrack.count({ where: { userId: user.id } })) === 1, 'the favorite is still in the account');
      await amberSignIn(p, signer, account, { link: await freshAmberLink(p) });
      check((await favorites()).includes(track.title), 'and it is there again after the new sign-in');
      await p.goto(`${APP}/`);
      await p.pass(5000);
      check((await p.evaluate<string>(`localStorage.getItem('nostr_signer_proved_account') || ''`)) === account, 'the new sign-in stays');
    }
    await p.close();
  };
  await Promise.all([pairs('two relays'), pairs('one relay', [RELAY_WSS]), bunkerOtherKey(browser), bunkerAccount(browser), usedSigner(browser), usedSigner(browser, nak)]);
  await browser.close();
}

/** A bunker:// link names the key of its signer, and only that key answers. */
async function bunkerOtherKey(browser: Browser) {
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const p = await openPage(browser, browserContextId);
  const bunker = new StandInSigner(generateSecretKey());
  cleanups.push({ name: 'stop the bunker signer', fn: () => bunker.close() });
  bunker.answerSk = generateSecretKey();
  await bunker.listenOn([RELAY_WSS]);
  await startSignIn(p, 'bunker', `bunker://${bunker.signerPubkey}?relay=${encodeURIComponent(RELAY_WSS)}&secret=${'a1'.repeat(16)}`);
  const said = await p.waitFor(`document.body.innerText.includes('answered with another key')`, 20000, 'the message').then(() => true, () => false);
  check(said, 'a bunker signer that answers with another key than its link gets a clear message at once');
  check(bunker.heard.join() === 'connect', `and no request after the first (${bunker.heard.join()})`);
  check(!(await p.evaluate(`localStorage.getItem('nostr_user') || localStorage.getItem('nostr_nip46_connection')`)), 'and no sign-in is saved');
  await screenshots(p, 'bunker-other-key');
  await p.close();
}

/** A restored sign-in keeps its account. The signer must name that one, also after "Reconnect signer". */
async function bunkerAccount(browser: Browser) {
  const { browserContextId: again } = await browser.send('Target.createBrowserContext');
  const q = await openPage(browser, again);
  const accountSk = generateSecretKey();
  const holder = new StandInSigner(accountSk);
  cleanups.push({ name: 'stop the account signer', fn: () => holder.close() });
  await holder.listenOn([RELAY_WSS]);
  const link = `bunker://${holder.signerPubkey}?relay=${encodeURIComponent(RELAY_WSS)}&secret=${'b2'.repeat(16)}`;
  await startSignIn(q, 'bunker', link);
  await q.waitFor(`localStorage.getItem('nostr_login_type') === 'nsecbunker'`, 60000, 'the bunker sign-in to finish');
  const RECONNECT = '^Rebuild the NIP-46 signer connection'; // Its title, which the helper reads before its text
  const reconnect = async (text: string) => {
    await q.goto(`${APP}/settings`);
    await q.waitFor(`!!__sk.find('${RECONNECT}')`, 60000, '"Reconnect signer"');
    await q.pass(3000);
    await q.evaluate(`__sk.click('${RECONNECT}')`);
    return q.waitFor(`document.body.innerText.includes(${JSON.stringify(text)})`, 40000, text).then(() => true, () => false);
  };
  check(await reconnect('Signer reconnected'), 'a bunker sign-in reconnects from the settings page');
  await walletPicker(q, 'and it has its wallet backup', RESTORE);
  holder.userSk = generateSecretKey();
  check(await reconnect('now uses another account'), 'a signer that now holds another account gets a clear message');
  holder.userSk = accountSk;
  check(await reconnect('Signer reconnected'), 'with the account of the sign-in it connects again');

  const proved = () => q.evaluate<boolean>(`(localStorage.getItem('nostr_nip46_connection') || '').includes('"proven":true') && !!localStorage.getItem('nostr_user')`);
  await makeOld(q);
  await q.goto(`${APP}/`);
  check(await q.waitFor(`(localStorage.getItem('nostr_nip46_connection') || '').includes('"proven":true')`, 40000, 'the proof').then(proved, () => false), 'an old bunker sign-in whose signer answers proves itself at the page load, and stays');

  // Two tabs. This one asks the signer for the proof, and somebody else signs in in the other tab before the answer.
  // The profile that the other tab asks for at its page load comes last of all: it may not write its account back.
  const other = await openPage(browser, again);
  await other.s('Page.addScriptToEvaluateOnNewDocument', {
    source: `(() => {
      const real = window.fetch, held = (window.__held = []);
      window.fetch = async (...args) => {
        const answer = await real(...args);
        if (String(args[0]).includes('/api/nostr/auth/me')) await new Promise((go) => held.push(go));
        return answer;
      };
    })()`,
  });
  await other.goto(`${APP}/settings`);
  await other.waitFor(`!!__sk.find('^Logout$')`, 60000, 'the Logout button');
  await other.waitFor(`window.__held.length > 0`, 60000, 'the profile of the other tab');
  await other.pass(3000); // Its own renewal
  const frozen = await q.s('Page.addScriptToEvaluateOnNewDocument', { source: FROZEN_TAB });
  await makeOld(q);
  const before = await q.evaluate<Record<string, string>>(`({ ...localStorage })`);
  holder.answerAfterMs = 6000;
  holder.wait = q.clock.hold;
  const asked = holder.heard.length;
  await q.s('Page.bringToFront'); // Chrome slows the timers of a hidden tab
  await q.goto(`${APP}/`);
  await until(() => holder.heard.length > asked, 40000, 'the question to the signer', 100);
  await other.evaluate(`__sk.click('^Logout$')`);
  await other.waitFor(`!localStorage.getItem('nostr_user')`, 20000, 'the log out');
  const somebody = getPublicKey(generateSecretKey());
  const theirs = Object.fromEntries(SIGN_IN_KEYS.filter((k) => before[k]).map((k) => [k, before[k].replaceAll(getPublicKey(accountSk), somebody)]));
  await other.evaluate(`Object.entries(${JSON.stringify(theirs)}).forEach(([k, v]) => localStorage.setItem(k, v))`);
  await other.evaluate(`window.__held.forEach((go) => go())`);
  await q.pass(holder.answerAfterMs * 2 + 3000); // `connect`, then the account
  const kept = await q.evaluate<Record<string, string>>(`({ ...localStorage })`);
  const quiet = !(await q.evaluate<string>(`document.body.innerText`)).includes(SIGN_IN_AGAIN);
  const changed = Object.keys(theirs).filter((k) => kept[k] !== theirs[k]);
  check(!!theirs.nostr_user && !changed.length && quiet, `a late proof of an old sign-in, and a late profile, leave the sign-in that was made meanwhile as it is (changed: ${changed.join(', ') || 'nothing'}${quiet ? '' : '; it asks to sign in again'})`);
  await other.close();
  await q.s('Page.removeScriptToEvaluateOnNewDocument', { identifier: frozen.identifier });
  holder.answerAfterMs = 0;
  await q.evaluate(`localStorage.clear()`);
  await startSignIn(q, 'bunker', link);
  await q.waitFor(`localStorage.getItem('nostr_login_type') === 'nsecbunker'`, 60000, 'a new bunker sign-in to finish');
  await q.waitFor(`!!localStorage.getItem('nostr_signer_proved_account')`, 60000, 'its proof');

  await makeOld(q);
  holder.close();
  await signInEnds(q, 'an old bunker sign-in whose signer does not answer', 90000);
  await holder.listenOn([RELAY_WSS]);
  await q.evaluate(`localStorage.clear()`);
  await startSignIn(q, 'bunker', link);
  await q.waitFor(`localStorage.getItem('nostr_login_type') === 'nsecbunker'`, 60000, 'the second bunker sign-in to finish');
  await q.waitFor(`!!localStorage.getItem('nostr_signer_proved_account')`, 60000, 'the proof of the new sign-in');
  await makeOld(q);
  holder.userSk = generateSecretKey();
  await signInEnds(q, 'an old bunker sign-in whose signer holds another account', 90000);
  await q.close();
}

/** A signer stays for 7 days after its last answer, not after the pairing: the stand-in for Amber, or a real `nak bunker`. */
async function usedSigner(browser: Browser, nak?: string) {
  const { browserContextId } = await browser.send('Target.createBrowserContext');
  const p = await openPage(browser, browserContextId);
  const sk = generateSecretKey();
  const amber = new StandInSigner(sk);
  cleanups.push({ name: 'stop the stand-in signer', fn: () => amber.close() });
  const name = nak ? 'nak bunker' : 'Amber';
  if (nak) {
    const secret = crypto.randomBytes(16).toString('hex');
    const log = path.join(RUN, 'nak-used.log');
    start('nak bunker', nak, ['bunker', '-s', secret, RELAY_WS], { env: { NOSTR_SECRET_KEY: Buffer.from(sk).toString('hex') }, log });
    await until(() => tail(log, 50).includes('bunker://'), 20000, 'nak to print its bunker URI');
    await startSignIn(p, 'bunker', `bunker://${getPublicKey(sk)}?relay=${encodeURIComponent(RELAY_WSS)}&secret=${secret}`);
    await p.waitFor(`localStorage.getItem('nostr_login_type') === 'nsecbunker'`, 60000, 'the bunker sign-in to finish');
  } else {
    await amberSignIn(p, amber, getPublicKey(sk), { link: await freshAmberLink(p) });
  }
  const saved = () => p.evaluate<{ current: number | null; list: number[]; user: boolean }>(`(() => {
    const read = (k) => JSON.parse(localStorage.getItem(k) || 'null');
    return {
      current: read('nostr_nip46_connection')?.expiresAt ?? null,
      list: (read('nostr_nip46_connections_by_pubkey')?.['${getPublicKey(sk)}'] ?? []).map((c) => c.expiresAt),
      user: !!read('nostr_user'),
    };
  })()`);
  const load = async (day: number) => {
    await moveClock(p, day);
    await p.goto(`${APP}/`);
  };
  /** Saved until `day` + 7, in both places. Only a page load on that day can write that time. */
  const until7 = (day: number) => async () => {
    const { current, list } = await saved();
    const end = STARTED + (day + 7) * DAY;
    return current !== null && current > end && list.length === 1 && list[0] === current;
  };
  // In a tab behind another one, where Chrome lets a timer fire once a second. Which tab is in front is else a
  // matter of the machine: a restore that waited in 50 short timers was green on Linux and red on a Mac.
  const front = await openPage(browser, browserContextId);
  await front.s('Page.bringToFront');
  await p.waitFor(`document.visibilityState === 'hidden'`, 10000, 'the tab to be in the background');
  for (const day of [6, 12]) {
    await load(day);
    const renewed = await until(until7(day), 25000, 'the new time').catch(() => false);
    check(!!renewed, `${name}: a page load on day ${day} keeps the signer until day ${day + 7}, also in a background tab`);
  }
  await front.close();
  if (!nak) {
    // Two tabs. The signer wakes up slowly, and the user signs out in the other tab before it answers.
    const other = await openPage(browser, browserContextId);
    await moveClock(other, 12);
    const { current: earlier } = await saved();
    await other.goto(`${APP}/settings`);
    await other.waitFor(`!!__sk.find('^Logout$')`, 60000, 'the Logout button');
    // Its own page load renews first, so that the time below can change only through the late answer.
    await until(async () => ((await saved()).current ?? 0) > (earlier ?? 0), 40000, 'the renewal of the other tab', 100);
    const before = await saved();
    const answerAfterMs = 6000;
    amber.answerAfterMs = answerAfterMs;
    amber.wait = p.clock.hold;
    const asked = amber.heard.length;
    await p.s('Page.bringToFront'); // Chrome slows the timers of a hidden tab
    const frozen = await p.s('Page.addScriptToEvaluateOnNewDocument', { source: FROZEN_TAB });
    await load(13);
    await until(() => amber.heard.length > asked, 40000, 'the question to the signer', 100);
    await other.evaluate(`__sk.click('^Logout$')`);
    await p.pass(answerAfterMs + 3000);
    await other.close();
    await p.s('Page.removeScriptToEvaluateOnNewDocument', { identifier: frozen.identifier });
    const after = await saved();
    check(before.list.length > 0 && !after.user && after.current === null && after.list.length === 0, 'Amber: a sign-out in another tab clears the saved connection, and it stays a sign-out when the answer comes after it');
    amber.answerAfterMs = 0;
    await clockBack(p);
    await amberSignIn(p, amber, getPublicKey(sk), { link: await freshAmberLink(p) });
  }
  // 8 days after the last use. The sign-in is there and its signer is not: the app must say what to do, and that must work.
  await moveClock(p, nak ? 20 : 8);
  await p.goto(`${APP}/settings`);
  const RECONNECT = '^Rebuild the NIP-46 signer connection';
  await p.waitFor(`!!__sk.find('${RECONNECT}')`, 60000, '"Reconnect signer"');
  await p.pass(3000);
  await p.evaluate(`__sk.click('${RECONNECT}')`);
  const message = `document.body.innerText.includes(${JSON.stringify(`${ENDED} Log out, then sign in with your signer again. A log-out also disconnects your wallet`)})`;
  const said = await p.waitFor(message, 40000, 'the message').then(() => true, () => false);
  // How long it stays, in the page's own time: a skip takes real time too, and five parts share this machine.
  await p.evaluate(`(() => { const from = Date.now(); const look = setInterval(() => { if (${message}) return; clearInterval(look); window.__stayed = Date.now() - from; }, 100); })()`);
  check(said && (await saved()).current === null, `${name}: after 8 days without use the signer is gone, and "Reconnect signer" says what to do`);
  await screenshots(p, `signer-ended-${nak ? 'bunker' : 'amber'}`);
  await p.pass(15_000);
  const stayed = await p.waitFor(`window.__stayed`, 20000, 'the end of the message').then(() => p.evaluate<number>(`window.__stayed`), () => 0);
  check(stayed > 10_000, `${name}: and it stays long enough to read it, ${Math.round(stayed / 1000)} s`);
  if (!nak) {
    await p.evaluate(`__sk.click('^Logout$')`);
    await p.waitFor(`!localStorage.getItem('nostr_user')`, 20000, 'the log out');
    await clockBack(p);
    await amberSignIn(p, amber, getPublicKey(sk), { link: await freshAmberLink(p) });
    check((await saved()).current !== null, 'Amber: a log out and a new sign-in connect the signer again');
  }
  await p.close();
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

async function main() {
  if (!fs.existsSync(path.join(ROOT, 'scripts', 'e2e-signers.ts'))) fatal('run this from the repo root: npm run e2e:signers');
  if (!fs.existsSync(path.join(ROOT, 'node_modules', '.bin', 'next'))) fatal('node_modules is missing — run `npm ci` first');
  if (!CHROME || !fs.existsSync(CHROME)) fatal(`no Chrome found${CHROME ? ` at ${CHROME}` : ''} (set CHROME_PATH)`);
  for (const port of [APP_PORT, RELAY_PORT, TLS_PORT, BIG_PORT, BIG_TLS_PORT]) if (!(await portFree(port))) fatal(`port ${port} is in use`);

  const tsconfig = fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8');
  cleanups.push({
    name: 'restore tsconfig.json and remove the build folder',
    fn: () => {
      // `next dev` adds its dist folder's types to tsconfig.json; put it back.
      if (fs.readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8') !== tsconfig)
        fs.writeFileSync(path.join(ROOT, 'tsconfig.json'), tsconfig);
      fs.rmSync(path.join(ROOT, DIST_DIR), { recursive: true, force: true });
    },
  });

  section('Setup');
  const [nak, nos2xDir] = [await ensureNak(), await ensureNos2x()];
  ok(`nak ${NAK_VERSION} and nos2x ${NOS2X.version}, both matching their pinned sha256`);

  const sk = generateSecretKey();
  const pk = getPublicKey(sk);
  note(`throwaway key ${nip19.npubEncode(pk).slice(0, 20)}…`);

  const dbUrl = localDatabaseUrl();
  await setUpDatabase(dbUrl);
  const prisma = new PrismaClient({ datasourceUrl: dbUrl });
  cleanups.push({ name: 'disconnect Prisma', fn: () => prisma.$disconnect() });
  const albums: [Album, Album] = [
    makeAlbum('A', ['Aurora Line', 'Amber Coast', 'Atlas Road']),
    makeAlbum('B', ['Birch Hollow', 'Basalt Rain', 'Bell Tower']),
  ];
  await seedCatalog(prisma, albums);
  ok(`local database ${new URL(dbUrl).host}/${DB_NAME}: two albums of three tracks`);

  startRelays();
  await relaysUp();
  await startTlsProxy(TLS_PORT, RELAY_PORT);
  await startTlsProxy(BIG_TLS_PORT, BIG_PORT);
  ok(`two local relays: ${RELAY_WSS} refuses an event above ${STRFRY_MAX_EVENT} bytes, ${BIG_WSS} does not`);

  // One account for each part that runs beside another one: a list is one event per key.
  const account = (sk: Uint8Array): Ctx => ({
    taps: { total: 0, lost: [] },
    prisma,
    sk,
    pk: getPublicKey(sk),
    convo: nip44.getConversationKey(sk, getPublicKey(sk)),
    albums,
    // Another app's entries: a podcast feed, and a kind this app does not model.
    foreign: [
      ['i', `podcast:guid:${crypto.randomUUID()}`],
      ['i', `podcast:publisher:guid:${crypto.randomUUID()}`],
    ],
  });
  const ctx = account(sk);
  const [forNak, forDoubts, forSong, forTabs] = Array.from({ length: 4 }, () => account(generateSecretKey()));
  const accounts = [ctx, forNak, forDoubts, forSong, forTabs];
  const appLog = path.join(RUN, 'app.log');
  const appEnv = {
    DATABASE_URL: dbUrl,
    NEXT_DIST_DIR: DIST_DIR,
    NEXT_PUBLIC_NOSTR_RELAYS: `${RELAY_WSS},${BIG_WSS}`,
    NEXT_PUBLIC_SHARED_FAVORITES_PUBKEYS: [...accounts.map((a) => a.pk), getPublicKey(LARGE_SK)].join(),
    SESSION_SECRET: crypto.randomBytes(32).toString('hex'),
    ADMIN_SECRET: crypto.randomBytes(24).toString('hex'),
    // Server routes reach the same relay through the TLS front.
    NODE_TLS_REJECT_UNAUTHORIZED: '0',
    NEXT_TELEMETRY_DISABLED: '1',
    NODE_OPTIONS: `--require ${path.join(ROOT, 'scripts', 'loopback-only.cjs')}`,
  };
  // `next dev`, not a build: the parts read `console.log` lines of the app, and a build removes them.
  const startApp = async () => {
    const next = path.join(ROOT, 'node_modules', '.bin', 'next');
    const logged = fs.existsSync(appLog) ? fs.readFileSync(appLog, 'utf8').length : 0;
    start('next dev', next, ['dev', '-p', String(APP_PORT)], { env: appEnv, log: appLog, group: true });
    await until(() => fetch(`${APP}/api/version`).then((r) => r.ok), 180000, `the app on ${APP}`, 1000);
    // It reloads every open page when it compiles a new one, so compile them all before the first tab opens.
    await Promise.all(['/', '/settings', '/favorites', `/album/${albums[0].id}`].map((page) => fetch(`${APP}${page}`).then((r) => r.text())));
    // Of this server: the log goes on from the one before it.
    check(fs.readFileSync(appLog, 'utf8').slice(logged).includes('loopback-only: on'), 'the server can open no socket beyond this machine (scripts/loopback-only.cjs)');
  };
  cleanups.push({
    name: 'show the app log on failure',
    fn: () => void (failures && console.log(`\n--- app log (last lines) ---\n${tail(appLog)}`)),
  });
  await startApp();
  ok(`app on ${APP} (next dev, DATABASE_URL on loopback, only the two local relays)`);

  // The large list first. It restarts
  // the relays, which empties them, so the list of the other parts is seeded after it.
  if (runs('large')) await largeList(albums[0]);
  if (runs('pairing')) await pairingSecret(ctx, nak);
  if (ONLY === 'large' || ONLY === 'pairing') return;
  if (!ONLY) {
    // A server that serves every part grows past 3 GB. The next parts get a new one.
    await stopChild(children.find((c) => c.name === 'next dev')!);
    await startApp();
  }
  for (const a of accounts) await seedList(a, Math.floor(Date.now() / 1000) - 600);
  ok(`another app's list seeded under ${accounts.length} throwaway keys`);

  const browser = await Browser.launch();
  const { prompts } = await setUpNos2x(browser, nos2xDir, nip19.nsecEncode(sk));
  ok(`Chrome ${(await browser.send('Browser.getVersion')).product}, nos2x loaded with the throwaway key through its options page`);

  // A nak bunker on the throwaway key, started once and shared by the NIP-46
  // run and the item-first phase.
  let bunker: string | null = null;
  const nakLog = path.join(RUN, 'nak.log');
  const startBunker = async () => {
    if (bunker) return bunker;
    const secret = crypto.randomBytes(16).toString('hex');
    start('nak bunker', nak, ['bunker', '-s', secret, RELAY_WS], {
      env: { NOSTR_SECRET_KEY: Buffer.from(forNak.sk).toString('hex') },
      log: nakLog,
    });
    const announced = await until(() => tail(nakLog, 50).match(/bunker:\/\/([0-9a-f]{64})/)?.[1], 20000, 'nak to print its bunker URI');
    check(announced === forNak.pk, 'nak bunker serves the throwaway key');
    bunker = `bunker://${forNak.pk}?relay=${encodeURIComponent(RELAY_WSS)}&secret=${secret}`;
    return bunker;
  };

  // ---------------------------------------------------------------- NIP-07
  const nip07 = async () => {
    const p7 = await openPage(browser);
    await runSigner(ctx, 'NIP-07 (nos2x)', p7, 'extension');
    await walletPicker(p7, 'an extension sign-in has its wallet backup', RESTORE);
    // A NIP-05 name is read only, also in a browser that has an extension.
    await p7.evaluate(`localStorage.setItem('nostr_login_type', 'nip05')`);
    await walletPicker(p7, 'the wallet picker opens for a NIP-05 sign-in', 'wallet');
    await p7.pass(5000);
    check(!(await p7.evaluate<boolean>(`document.body.innerText.includes(${JSON.stringify(RESTORE)})`)), 'and it offers no wallet backup');
    await p7.evaluate(`localStorage.setItem('nostr_login_type', 'extension')`);
    const kinds = [...new Set(prompts)];
    // nos2x 2.5.2 hands out the public key without asking; everything else asks once.
    check(
      [`signEvent (kind ${SINGLE_LIST_KIND})`, 'nip44.encrypt', 'nip44.decrypt'].every((k) => kinds.includes(k)),
      `nos2x asked, and was answered, for: ${kinds.join(', ')}`,
    );
    await p7.close();
  };

  // ---------------------------------------------------------------- NIP-46
  const nip46 = async () => {
    section('NIP-46 (nak bunker): start from the same line');
    await reset(forNak);
    const bunkerUri = await startBunker();
    // A fresh browser context: no nos2x, no window.nostr, no stored session or published record.
    const { browserContextId } = await browser.send('Target.createBrowserContext');
    const p46 = await openPage(browser, browserContextId);
    await p46.goto(`${APP}/api/version`);
    check(
      (await p46.evaluate<boolean>('typeof window.nostr === "undefined"')) === true,
      'no NIP-07 provider in this context, so nothing but the bunker can sign',
    );
    await runSigner(forNak, 'NIP-46 (nak bunker)', p46, 'bunker', bunkerUri);
    await walletPicker(p46, 'after a reload the bunker sign-in has its wallet backup', RESTORE);
    const nakText = tail(nakLog, 400);
    for (const method of ['connect', 'sign_event', 'nip44_encrypt', 'nip44_decrypt']) {
      check(nakText.includes(method), `nak handled ${method}`);
    }
    await p46.close();
  };

  const itemFirst = async () => {
    const p = await itemFirstPhase(forNak, browser, await startBunker());
    await resendPhase(forNak, p, nakLog);
    await p.close();
  };

  // Side by side: each has its own account and its own storage in the browser. The two that share the bunker run
  // one after the other. `old-copy` runs alone, because it stops a relay for a while.
  await Promise.all(
    [
      [['nip07', nip07]],
      [['nip46', nip46], ['item-first', itemFirst]],
      [['removed-song', () => removedSong(forSong, browser)]],
      [['two-accounts', () => twoAccounts(forTabs, browser)]],
    ].map((parts) =>
      lane.run([], async () => {
        try {
          for (const [part, go] of parts as [string, () => Promise<void>][]) if (runs(part)) await go();
        } catch (err) {
          bad(err instanceof Fatal ? err.message : String((err as Error).stack));
        } finally {
          if (lane.getStore()!.length) console.log(lane.getStore()!.join('\n'));
        }
      }),
    ),
  );
  if (runs('old-copy')) await oldCopyDoubts(forDoubts, browser);

  section('Isolation');
  check(
    productionHits.length === 0,
    `the browser sent ${productionHits.length} request(s) to a production host${productionHits.length ? `: ${productionHits.slice(0, 3).join(', ')}` : ''}`,
  );
  const signedIn: [string, Ctx][] = [
    ['nip07', ctx], ['nip46', forNak], ['item-first', forNak], ['old-copy', forDoubts], ['removed-song', forSong], ['two-accounts', forTabs],
  ];
  const expected = [...new Set(signedIn.filter(([part]) => runs(part)).map(([, a]) => a.pk))];
  const users = await prisma.user.count({ where: { nostrPubkey: { in: expected } } });
  check(users === expected.length, `the server wrote its rows to the local database (${DB_NAME} holds ${users} of ${expected.length} throwaway users)`);
}

main()
  .catch((err) => {
    failures++;
    console.log(`\n  ❌ ${err instanceof Fatal ? err.message : (err as Error).stack}`);
  })
  .finally(async () => {
    section('Cleanup');
    await cleanup();
    console.log('  stopped every process this run started, and removed its database, profile and build folder');
    console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
    process.exit(failures === 0 ? 0 : 1);
  });

process.on('SIGINT', () => {
  failures++;
  console.log('\ninterrupted');
  void cleanup().then(() => process.exit(130));
});
