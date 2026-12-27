/**
 * The local copy of the StableKraft database.
 *
 *   npm run db:copy                     make or refresh it from the real database (one read)
 *   npm run db:copy -- reset            throw away what tests changed: restore the last dump again
 *   npm run db:copy -- status           is there a copy, how old, does it run
 *   npm run db:on-copy -- <command>     run a program with the copy as its database, for example
 *                                       npm run db:on-copy -- psql -c 'select count(*) from "Feed"'
 *
 * A refresh reads the real database over the Railway login of the person at this machine
 * (`railway ssh` into the database service, `pg_dump` inside it). No address and no password of the
 * real database reaches this machine. The dump and the row counts come from one read-only snapshot,
 * so the counts of the copy must be EXACTLY equal, or the copy is not taken over. Only the
 * StableKraft database is read: the same server holds another one, for another app.
 *
 * Settings: STABLEKRAFT_DB_HOME, STABLEKRAFT_DB_PORT, STABLEKRAFT_PG_BIN (scripts/local-db/core.mjs).
 */
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DB, HOME, MISSING, PATHS, SHOW_TEXT, borrow, copyEnv, copyExists, fail, isShowTime, keeperPid, liveLeases, pgBin, prepareHome, readMeta, runOnCopy, sql } from './local-db/core.mjs';

// The Railway project, service and database, by name.
const LIVE = { project: 'Postgres', service: 'Postgres', environment: 'production', database: 'railway' };
const MAIN_TABLES = ['Feed', 'Track', 'SystemPlaylist', 'SystemPlaylistTrack', 'User', 'FavoriteAlbum', 'FavoriteTrack'];
const MARK = '==STABLEKRAFT-DUMP==\n';
const COUNTS = `select format('select %L, count(*) from %I.%I', tablename, schemaname, tablename) from pg_tables where schemaname = 'public' order by tablename`;

/** What runs inside the database service. Read-only: a READ ONLY transaction, and pg_dump on its snapshot. */
export const REMOTE = `psql -X -q -At -v ON_ERROR_STOP=1 -U postgres -d ${LIVE.database} <<'SQL'
begin isolation level repeatable read read only;
select pg_export_snapshot() as snapshot \\gset
\\setenv SNAPSHOT :snapshot
${COUNTS} \\gexec
\\echo ${MARK.trim()}
\\! pg_dump -U postgres -d ${LIVE.database} -Fc --no-owner --no-acl --lock-wait-timeout=10000 --snapshot="$SNAPSHOT"
commit;
SQL`;

function projectId() {
  // From a folder that is no Railway project, so the CLI prints no advice about it.
  const r = spawnSync('railway', ['list', '--json'], { cwd: os.tmpdir(), encoding: 'utf8' });
  if (r.error) fail('The Railway CLI is not installed (`railway`).');
  if (r.status !== 0) fail('The Railway CLI is not signed in. Run `railway login` in a terminal of your own, then try again.');
  const found = JSON.parse(r.stdout).filter((p) => p.name === LIVE.project && !p.deletedAt);
  if (found.length !== 1) fail(`Railway shows ${found.length} projects with the name "${LIVE.project}"; exactly one is needed.`);
  return found[0].id;
}

const parseCounts = (text) => Object.fromEntries(text.trim().split('\n').map((l) => [l.slice(0, l.lastIndexOf('|')), Number(l.slice(l.lastIndexOf('|') + 1))]));

/** Streams the dump into `file`; resolves to the row counts of the same snapshot. */
function readLive(file) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(file, { mode: 0o600 });
    const child = spawn('railway', ['ssh', '-p', projectId(), '-e', LIVE.environment, '-s', LIVE.service, '--', REMOTE], { cwd: os.tmpdir(), stdio: ['ignore', 'pipe', 'pipe'] });
    let head = Buffer.alloc(0);
    let counts = null;
    let errors = '';
    child.stderr.on('data', (d) => { errors += d; });
    child.stdout.on('data', (chunk) => {
      if (counts) return void out.write(chunk);
      head = Buffer.concat([head, chunk]);
      const at = head.indexOf(MARK);
      if (at === -1) return;
      counts = parseCounts(head.subarray(0, at).toString('utf8'));
      out.write(head.subarray(at + MARK.length));
    });
    child.on('error', reject);
    child.on('close', (code) => {
      out.end(() => {
        // The text can name the server: show the tools' own error lines only.
        const why = errors.split('\n').filter((l) => /^(psql|pg_dump|ERROR|error)/.test(l)).join('\n');
        if (code !== 0 || !counts) reject(new Error(`The read of the real database did not finish (code ${code}). ${why || 'Railway did not answer; try again in a minute.'}`));
        else resolve(counts);
      });
    });
  });
}

/** Restores the dump beside the copy, compares every table, and only then puts it in the place of the copy. */
async function restore(bin, dump, live, madeAt) {
  const giveBack = await borrow(bin);
  const others = liveLeases().filter((pid) => pid !== process.pid);
  let problem = others.length ? `The copy is in use by another command (process ${others.join(', ')}). Stop that one first.` : '';
  if (!problem) {
    const next = `${DB}_next`;
    sql(bin, `drop database if exists ${next}`, 'postgres');
    sql(bin, `create database ${next}`, 'postgres');
    const r = spawnSync(path.join(bin, 'pg_restore'), ['--no-owner', '--no-acl', '--exit-on-error', '-j', '2', '-d', next, dump], {
      env: { ...process.env, ...copyEnv(next) },
      encoding: 'utf8',
    });
    if (r.status !== 0) problem = `pg_restore failed: ${r.stderr}`;
    else {
      const queries = sql(bin, COUNTS, next).split('\n').join(' union all ');
      const copy = parseCounts(sql(bin, queries, next));
      const names = [...new Set([...Object.keys(live), ...Object.keys(copy)])];
      const wrong = names.filter((n) => live[n] !== copy[n]);
      console.log(`\n${'table'.padEnd(22)}${'real'.padStart(9)}${'copy'.padStart(9)}`);
      for (const n of [...new Set([...MAIN_TABLES, ...wrong])]) console.log(`${n.padEnd(22)}${String(live[n] ?? '-').padStart(9)}${String(copy[n] ?? '-').padStart(9)}${wrong.includes(n) ? '  <- NOT EQUAL' : ''}`);
      console.log(`${names.length} tables compared, ${wrong.length} not equal.`);
      if (wrong.length) problem = 'The copy is not equal to the real database. It was not taken over.';
      else {
        sql(bin, 'analyze', next);
        sql(bin, `drop database if exists ${DB}`, 'postgres');
        sql(bin, `alter database ${next} rename to ${DB}`, 'postgres');
        fs.writeFileSync(PATHS.meta, JSON.stringify({ madeAt, counts: live }, null, 2), { mode: 0o600 });
      }
    }
    if (problem) sql(bin, `drop database if exists ${next}`, 'postgres');
  }
  const stopped = await giveBack();
  if (problem) fail(problem);
  console.log(stopped ? 'Postgres is stopped again.' : 'Postgres still runs: another command uses it.');
}

async function refresh() {
  if (isShowTime()) fail(SHOW_TEXT);
  const bin = pgBin();
  prepareHome(bin);
  const fresh = `${PATHS.dump}.new`;
  // Not in a `finally`: fail() ends the process, which skips one, and a dump of real data stayed behind.
  process.once('exit', () => fs.rmSync(fresh, { force: true }));
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => process.exit(130)); // or Ctrl-C skips 'exit'
  console.log('Reading the real database once (read-only) …');
  const madeAt = new Date().toISOString();
  try {
    const counts = await readLive(fresh);
    console.log(`Dump: ${(fs.statSync(fresh).size / 1e6).toFixed(1)} MB. Restoring …`);
    await restore(bin, fresh, counts, madeAt);
    fs.renameSync(fresh, PATHS.dump);
  } catch (e) {
    fail(e.message);
  }
  console.log(`The local copy is ready: ${HOME}`);
  console.log('  npm run dev            a dev server on the copy');
  console.log('  npm run start:local    a production build on the copy');
}

async function reset() {
  if (!copyExists() || !fs.existsSync(PATHS.dump)) fail(MISSING);
  if (isShowTime()) fail(SHOW_TEXT);
  const { counts, madeAt } = readMeta();
  await restore(pgBin(), PATHS.dump, counts, madeAt);
  console.log(`The copy is again as it was on ${madeAt}.`);
}

function status() {
  if (!copyExists()) return console.log(MISSING.replace('STOPPED: there', 'There'));
  const { madeAt, counts } = readMeta();
  console.log(`Copy of ${madeAt} in ${HOME}`);
  console.log(MAIN_TABLES.map((n) => `${n} ${counts[n]}`).join(', '));
  console.log(keeperPid() ? `Postgres runs, used by process ${liveLeases().join(', ') || '(none: it stops now)'}.` : 'Postgres is stopped.');
}

const [command = 'refresh', ...rest] = process.argv.slice(2);
if (command === 'refresh') await refresh();
else if (command === 'reset') await reset();
else if (command === 'status') status();
else if (command === 'run' && rest.length) process.exitCode = await runOnCopy(rest[0], rest.slice(1));
else fail('Usage: npm run db:copy [-- reset | status], or npm run db:on-copy -- <command> [args]');
