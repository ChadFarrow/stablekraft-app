/**
 * The local copy of the StableKraft database: where it lives, when it may run, and how a command
 * borrows it. The commands are scripts/db-copy.mjs and scripts/local-server.mjs.
 *
 * Postgres 17 runs only while a command holds a lease (one file per process in `leases/`). The
 * first command starts keeper.mjs, which owns the Postgres process and stops it when no lease is
 * left, also after a command that was killed. Nothing starts at login.
 *
 * The copy holds data of real people. Its folder is outside every git repo, mode 700, and left out of
 * Time Machine. The password is made here, for this machine only; no production secret is in it.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(HERE, '..', '..');
export const HOME = path.resolve(process.env.STABLEKRAFT_DB_HOME || path.join(os.homedir(), '.local', 'share', 'stablekraft-db'));
export const PORT = Number(process.env.STABLEKRAFT_DB_PORT || 5447);
export const USER = 'stablekraft_local';
export const DB = 'stablekraft_copy';
export const PATHS = {
  data: path.join(HOME, 'pg17'),
  dump: path.join(HOME, 'live.dump'),
  meta: path.join(HOME, 'copy.json'),
  password: path.join(HOME, 'password'),
  leases: path.join(HOME, 'leases'),
  keeper: path.join(HOME, 'keeper.pid'),
  log: path.join(HOME, 'postgres.log'),
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const fail = (message) => {
  console.error(`\n${message}\n`);
  process.exit(1);
};

// --- the show ----------------------------------------------------------------------------------

/** The show uses this machine from Wednesday 16:00 to Thursday 01:00, New York time. */
export function isShowTime(date = new Date()) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((p) => [p.type, p.value])
  );
  const hour = Number(parts.hour);
  return (parts.weekday === 'Wed' && hour >= 16) || (parts.weekday === 'Thu' && hour < 1);
}
export const SHOW_TEXT = 'The local copy does not run from Wednesday 16:00 to Thursday 01:00 (New York): the show uses this machine.';

// --- Postgres 17 -------------------------------------------------------------------------------

/** The folder of the Postgres 17 programs: STABLEKRAFT_PG_BIN, else the PATH, else what the package manager says. */
export function pgBin() {
  const is17 = (dir) => {
    const r = spawnSync(dir ? path.join(dir, 'postgres') : 'postgres', ['--version'], { encoding: 'utf8' });
    return r.status === 0 && /\b17\.\d/.test(r.stdout);
  };
  if (process.env.STABLEKRAFT_PG_BIN) {
    if (is17(process.env.STABLEKRAFT_PG_BIN)) return process.env.STABLEKRAFT_PG_BIN;
    fail('STABLEKRAFT_PG_BIN does not hold Postgres 17 (its `postgres --version`).');
  }
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (dir && fs.existsSync(path.join(dir, 'postgres')) && is17(dir)) return dir;
  }
  const brew = spawnSync('brew', ['--prefix', 'postgresql@17'], { encoding: 'utf8' });
  if (brew.status === 0 && is17(path.join(brew.stdout.trim(), 'bin'))) return path.join(brew.stdout.trim(), 'bin');
  return fail('Postgres 17 was not found. Install it, or set STABLEKRAFT_PG_BIN to the folder of its programs.');
}

export const copyExists = () => fs.existsSync(PATHS.meta) && fs.existsSync(path.join(PATHS.data, 'PG_VERSION'));
export const readMeta = () => JSON.parse(fs.readFileSync(PATHS.meta, 'utf8'));

/** The variables that make Prisma, Next and psql use the copy. Never print them: the password is in them. */
export function copyEnv(database = DB) {
  const password = fs.readFileSync(PATHS.password, 'utf8').trim();
  return {
    DATABASE_URL: `postgresql://${USER}:${password}@127.0.0.1:${PORT}/${database}`,
    PGHOST: '127.0.0.1',
    PGPORT: String(PORT),
    PGUSER: USER,
    PGDATABASE: database,
    PGPASSWORD: password,
  };
}

/** Makes the private folder, the password and an empty Postgres 17 cluster, each only when it is missing. */
export function prepareHome(bin) {
  for (let dir = HOME; dir !== path.dirname(dir); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) fail(`The copy must not live inside a git repo (${dir}). Set STABLEKRAFT_DB_HOME to another folder.`);
  }
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.chmodSync(HOME, 0o700);
  fs.mkdirSync(PATHS.leases, { recursive: true, mode: 0o700 });
  // Time Machine would copy it to a network disk. Elsewhere there is no tmutil.
  if (process.platform === 'darwin') {
    const r = spawnSync('tmutil', ['addexclusion', HOME], { encoding: 'utf8' });
    if (r.status !== 0) fail(`Could not take the folder out of Time Machine: ${(r.stderr || '').trim()}`);
  }
  if (!fs.existsSync(PATHS.password)) {
    if (fs.existsSync(PATHS.data)) fail(`${PATHS.password} is missing, but the data folder is there. Move ${HOME} away and run npm run db:copy again.`);
    fs.writeFileSync(PATHS.password, crypto.randomBytes(24).toString('hex'), { mode: 0o600 });
  }
  if (fs.existsSync(path.join(PATHS.data, 'PG_VERSION'))) return;
  // ICU sorts titles as the live server (glibc en_US) does, nearly; the libc of macOS sorts them by byte.
  const r = spawnSync(
    path.join(bin, 'initdb'),
    ['-D', PATHS.data, '-U', USER, '--pwfile', PATHS.password, '--auth=scram-sha-256', '--encoding=UTF8', '--locale=en_US.UTF-8', '--locale-provider=icu', '--icu-locale=en-US'],
    { encoding: 'utf8' }
  );
  if (r.status !== 0) {
    fs.rmSync(PATHS.data, { recursive: true, force: true });
    fail(`initdb failed: ${r.stderr}`);
  }
}

// --- leases ------------------------------------------------------------------------------------

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
};

/** The processes that use the copy now. Files of dead processes are removed, also of ones from before a restart. */
export function liveLeases() {
  if (!fs.existsSync(PATHS.leases)) return [];
  const boot = Date.now() - os.uptime() * 1000 - 60_000;
  return fs.readdirSync(PATHS.leases).map(Number).filter((pid) => {
    const file = path.join(PATHS.leases, String(pid));
    const made = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
    if (made === undefined) return false;
    if (made > boot && alive(pid)) return true;
    fs.rmSync(file, { force: true });
    return false;
  });
}

export function keeperPid() {
  try {
    const pid = Number(fs.readFileSync(PATHS.keeper, 'utf8'));
    if (!pid || !alive(pid)) return null;
    // After a crash another program can have this number.
    return spawnSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).stdout.includes('keeper.mjs') ? pid : null;
  } catch {
    return null;
  }
}

/** One SQL text on the copy; throws with psql's message. */
export function sql(bin, text, database = DB) {
  return execFileSync(path.join(bin, 'psql'), ['-X', '-q', '-At', '-v', 'ON_ERROR_STOP=1', '-c', text], {
    env: { ...process.env, ...copyEnv(database), PGCONNECT_TIMEOUT: '3' },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

/** Starts Postgres when it does not run, and holds it for this process. Returns the function that gives it back. */
export async function borrow(bin) {
  if (isShowTime()) fail(SHOW_TEXT);
  const mine = path.join(PATHS.leases, String(process.pid));
  fs.writeFileSync(mine, '', { mode: 0o600 });
  process.once('exit', () => fs.rmSync(mine, { force: true }));
  const giveBack = async () => {
    fs.rmSync(mine, { force: true });
    // The last one waits until Postgres is really down, so "stopped" is true when the command ends.
    for (let i = 0; i < 100 && keeperPid() && liveLeases().length === 0; i++) await sleep(150);
    return !keeperPid();
  };
  for (let i = 0; i < 150; i++) {
    try {
      // Another program can hold the port: only our own data folder counts.
      const dir = sql(bin, 'show data_directory', 'postgres');
      if (fs.realpathSync(dir) === fs.realpathSync(PATHS.data)) {
        if (keeperPid()) return giveBack;
        // Its keeper was killed, so nothing would ever stop it: stop it, and start again with a keeper.
        spawnSync(path.join(bin, 'pg_ctl'), ['-D', PATHS.data, '-m', 'fast', '-w', 'stop'], { stdio: 'ignore' });
        continue;
      }
      fail(`Another Postgres answers on port ${PORT}. Set STABLEKRAFT_DB_PORT to a free port.`);
    } catch {
      if (!keeperPid()) {
        const log = fs.openSync(PATHS.log, 'a', 0o600);
        spawn(process.execPath, [path.join(HERE, 'keeper.mjs')], {
          detached: true,
          stdio: ['ignore', log, log],
          env: { ...process.env, STABLEKRAFT_PG_BIN: bin, STABLEKRAFT_DB_HOME: HOME, STABLEKRAFT_DB_PORT: String(PORT) },
        }).unref();
        fs.closeSync(log);
      }
      await sleep(200);
    }
  }
  await giveBack();
  return fail(`Postgres did not start on port ${PORT}. Its log: ${PATHS.log}`);
}

// --- the relays ----------------------------------------------------------------------------------

export const LOCAL_RELAY = 'ws://127.0.0.1:7777'; // npm run relay

/**
 * The relays of a dev server that does not run on the real database. The database is a copy, but a
 * relay is not: with a real account signed in, an old copy publishes an old favorites list over the
 * real one, and the live site then takes it over. So the real relays need a flag of their own.
 */
export function relaysFor(given, realRelaysAsked) {
  const list = (given || '').split(',').map((r) => r.trim()).filter(Boolean);
  const local = list.length > 0 && list.every((r) => /^wss?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?\/?$/i.test(r));
  return local || realRelaysAsked ? given : LOCAL_RELAY;
}

// --- a command on the copy -----------------------------------------------------------------------

/** Runs one program, passes Ctrl-C and a stop on to it, and returns its exit code. `watch` may stop it. */
export function runChild(command, args, options, watch) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { stdio: 'inherit', ...options });
    const stop = () => child.kill('SIGTERM');
    const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
    for (const s of signals) process.on(s, stop);
    const timer = watch && setInterval(() => watch(stop), 15_000);
    const done = (code) => {
      clearInterval(timer);
      for (const s of signals) process.off(s, stop);
      resolve(code);
    };
    child.on('error', (e) => {
      console.error(`${command}: ${e.message}`);
      done(127);
    });
    child.on('exit', (code, signal) => done(signal ? 1 : code));
  });
}

export const MISSING = [
  'STOPPED: there is no local copy of the database on this machine yet.',
  '  Make it with one command: npm run db:copy',
  '  (It reads the real database once, over the Railway login, and changes nothing there.)',
].join('\n');

/** Runs a program with the copy as its database, and stops Postgres after it. */
export async function runOnCopy(command, args, { cwd = process.cwd(), env = {} } = {}) {
  if (!copyExists()) fail(MISSING);
  if (isShowTime()) fail(SHOW_TEXT);
  const bin = pgBin();
  const giveBack = await borrow(bin);
  console.error(`Database: the LOCAL COPY of ${readMeta().madeAt}.`);
  // Its own psql first: the one on the PATH can be another version, or missing.
  const PATH = `${bin}${path.delimiter}${process.env.PATH || ''}`;
  const code = await runChild(command, args, { cwd, env: { ...process.env, PATH, ...copyEnv(), ...env } }, (stop) => {
    if (!isShowTime()) return;
    console.error(`\n${SHOW_TEXT} Stopping.`);
    stop();
  });
  await giveBack();
  return code;
}
