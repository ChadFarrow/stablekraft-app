/**
 * Starts StableKraft on this machine, on the LOCAL COPY of the database.
 *
 *   npm run dev [-- <options of next dev>]             the dev server
 *   npm run dev:isolated [-- …]                        the same, and it publishes to the local relay only
 *   npm run start:local [-- -p 3030] [-H 0.0.0.0]      the build in .next (or NEXT_DIST_DIR), as production runs it
 *
 * `-- --real-db` is the one switch to the REAL database: .env.local then gives the address, as before
 * 2026-12-27. Every favorite, refresh and admin call then writes there.
 *
 * The Nostr relays are not a copy. So `dev` uses the local relay only (`npm run relay`; with none it
 * publishes nothing), and `-- --real-relays` is the switch to the real ones. A build has its relays in
 * it: start:local warns when they are the real ones.
 *
 * It never opens .env.local. A variable that is set wins over that file (@next/env does not overwrite
 * one), so the copy's DATABASE_URL is enough. A DATABASE_URL of this machine that is already set is kept.
 *
 * Production does not use this file: the Dockerfile runs `next build` and `node server.js`.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import target from '../lib/database-target.js';
import { LOCAL_RELAY, ROOT, fail, relaysFor, runChild, runOnCopy } from './local-db/core.mjs';
import { REAL_DB_FLAG, loud, realDbAsked } from './real-db-lock.mjs';

const REAL_RELAYS_FLAG = '--real-relays';
const realRelays = process.argv.includes(REAL_RELAYS_FLAG);
const [mode, ...options] = process.argv.slice(2).filter((a) => a !== REAL_RELAYS_FLAG);
const env = { ...process.env };
delete env[target.REAL_DB_ENV]; // a value left in the shell must not open the real database

const command = process.execPath;
let args;
let cwd = ROOT;
const extra = {};
if (mode === 'dev') {
  args = [path.join(ROOT, 'node_modules', 'next', 'dist', 'bin', 'next'), 'dev', ...options];
} else if (mode === 'build') {
  const value = (...names) => names.map((n) => options.indexOf(n)).filter((i) => i !== -1).map((i) => options[i + 1])[0];
  const dist = path.resolve(ROOT, process.env.NEXT_DIST_DIR || '.next');
  cwd = path.join(dist, 'standalone');
  if (!fs.existsSync(path.join(cwd, 'server.js'))) fail('There is no build here. Run `npm run build` first (NEXT_DIST_DIR names another folder).');
  // The standalone server serves these two only when they lie beside it; the Dockerfile copies them too.
  fs.cpSync(path.join(dist, 'static'), path.join(cwd, path.relative(ROOT, dist), 'static'), { recursive: true });
  fs.cpSync(path.join(ROOT, 'public'), path.join(cwd, 'public'), { recursive: true });
  // The other settings come from .env.local, through a link that is gone after the run.
  const link = path.join(cwd, '.env.local');
  const settings = path.join(ROOT, '.env.local');
  if (fs.existsSync(settings) && !fs.existsSync(link)) {
    fs.rmSync(link, { force: true }); // a link whose target is gone
    fs.symlinkSync(settings, link);
    process.once('exit', () => fs.rmSync(link, { force: true }));
  }
  args = ['server.js'];
  Object.assign(extra, { NODE_ENV: 'production', PORT: value('-p', '--port') || process.env.PORT || '3009', HOSTNAME: value('-H', '--hostname') || '127.0.0.1' });
} else fail('Usage: node scripts/local-server.mjs dev|build [options]');

/** Says, or decides, where a server that is not on the real database publishes. */
function setRelays() {
  const danger = 'sign in with a throwaway key only. A real account would publish the favorites of this copy over its real list, and the live site then takes them over.';
  if (mode === 'dev') {
    const relays = relaysFor(process.env.NEXT_PUBLIC_NOSTR_RELAYS, realRelays);
    if (relays !== undefined) extra.NEXT_PUBLIC_NOSTR_RELAYS = relays;
    if (realRelays) loud(danger, 'THE REAL NOSTR RELAYS');
    else console.error(`Nostr relays: ${relays} (npm run relay). The real ones: ${REAL_RELAYS_FLAG}`);
    return;
  }
  const chunks = path.join(cwd, path.relative(ROOT, path.resolve(cwd, '..')), 'static');
  const isolated = fs.readdirSync(chunks, { recursive: true }).some((f) => f.endsWith('.js') && fs.readFileSync(path.join(chunks, f), 'utf8').includes(LOCAL_RELAY));
  if (!isolated) loud(`${danger}\n!!  A build on the local relay: NEXT_PUBLIC_NOSTR_RELAYS=${LOCAL_RELAY} npm run build`, 'THIS BUILD HAS THE REAL NOSTR RELAYS');
}

const where = target.databaseTarget(process.env.DATABASE_URL);
if (realDbAsked) {
  if (where === 'local') fail(`${REAL_DB_FLAG} was asked, but DATABASE_URL names a database of this machine. Take one of the two away.`);
  loud('this server reads AND writes it. Every heart, refresh and admin call is real.');
  // Without an ADMIN_SECRET the admin routes are open to everyone (lib/admin-auth.ts), and this file cannot
  // see if .env.local has one. For an admin call, put ADMIN_SECRET=… before the command.
  if (!process.env.ADMIN_SECRET) extra.ADMIN_SECRET = crypto.randomBytes(24).toString('hex');
  process.exitCode = await runChild(command, args, { cwd, env: { ...env, ...extra, [target.REAL_DB_ENV]: 'yes' } });
} else if (where === 'remote') {
  fail(`STOPPED: DATABASE_URL names a database that is not on this machine.\n  On the local copy: start again without DATABASE_URL (and without \`railway run\`)\n  On the real one:   add ${REAL_DB_FLAG}, when Chad said yes`);
} else if (where === 'local') {
  console.error('Database: the one of this machine that DATABASE_URL names.');
  setRelays();
  process.exitCode = await runChild(command, args, { cwd, env: { ...env, ...extra } });
} else {
  delete process.env[target.REAL_DB_ENV];
  setRelays();
  process.exitCode = await runOnCopy(command, args, { cwd, env: extra });
}
