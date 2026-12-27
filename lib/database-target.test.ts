// Run: npm run test:one -- lib/database-target.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { databaseTarget, mustStopServer } from './database-target';
import { LOCAL_RELAY, isShowTime, relaysFor } from '../scripts/local-db/core.mjs';

const REAL = 'postgresql://u:p@db.example.invalid:5432/x';
const ROOT = process.cwd();

/** Runs a command with exactly this database address (or none), and nothing that opens a database. */
function run(args: string[], address?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, STABLEKRAFT_DB_HOME: join(tmpdir(), 'sk-no-copy-here') };
  delete env.DATABASE_URL;
  if (address) env.DATABASE_URL = address;
  const r = spawnSync(process.execPath, args, { cwd: ROOT, env, encoding: 'utf8', timeout: 20_000 });
  return { code: r.status, text: r.stdout + r.stderr };
}

test('only an address that is certainly this machine is local', () => {
  for (const a of ['postgresql://u:p@localhost:5432/x', 'postgres://u@127.0.0.1/x', 'postgresql://u@[::1]:5432/x', 'postgresql://u@localhost/x?host=/tmp', 'postgresql://LOCALHOST/x']) {
    assert.equal(databaseTarget(a), 'local', a);
  }
  for (const a of [REAL, 'postgresql://u@localhost.example.com/x', 'postgresql://u@127.0.0.1.nip.io/x', 'postgresql://localhost:pw@db.example.invalid/x', 'postgresql://u@localhost/x?host=db.example.invalid', 'postgresql://u@localhost/x?hostaddr=192.0.2.1', 'postgresql://u@localhost,db.example.invalid/x', 'prisma://localhost/x', 'not an address', 'postgresql:///x']) {
    assert.equal(databaseTarget(a), 'remote', a);
  }
  assert.equal(databaseTarget(undefined), 'unset');
  assert.equal(databaseTarget(''), 'unset');
});

test('a local server stops on the real database; production never does', () => {
  assert.equal(mustStopServer({ hasEnvLocal: true, address: REAL, allowed: undefined }), true);
  assert.equal(mustStopServer({ hasEnvLocal: true, address: REAL, allowed: '1' }), true, 'only the word that the switch sets');
  assert.equal(mustStopServer({ hasEnvLocal: true, address: REAL, allowed: 'yes' }), false);
  assert.equal(mustStopServer({ hasEnvLocal: true, address: 'postgresql://u@127.0.0.1/x', allowed: undefined }), false);
  // Production: no .env.local, whatever the variables are.
  for (const address of [REAL, 'not an address', undefined]) assert.equal(mustStopServer({ hasEnvLocal: false, address, allowed: undefined }), false);
});

test('production has no .env.local and does not start through the local commands', () => {
  assert.match(readFileSync('.dockerignore', 'utf8'), /^\.env\.local$/m);
  assert.match(readFileSync('.gitignore', 'utf8'), /^\.env\.local$/m);
  const docker = readFileSync('Dockerfile', 'utf8');
  assert.match(docker, /^CMD \["node", "server\.js"\]$/m);
  assert.deepEqual(docker.match(/npm run [\w:]+/g), ['npm run build']);
  assert.equal(JSON.parse(readFileSync('package.json', 'utf8')).scripts.build, 'npm run db:generate && next build --no-lint');
  // The settings are on the Railway service. A file here would go over them, and Railway reads none after 2027-01-01.
  for (const file of ['railway.toml', 'railway.json']) assert.equal(existsSync(file), false, file);
});

test('the show: Wednesday 16:00 to Thursday 01:00 in New York, in winter and in summer', () => {
  const at = (iso: string) => isShowTime(new Date(iso));
  assert.deepEqual([at('2026-12-30T20:59:00Z'), at('2026-12-30T21:00:00Z'), at('2026-12-31T05:59:00Z'), at('2026-12-31T06:00:00Z')], [false, true, true, false]);
  assert.deepEqual([at('2026-07-01T19:59:00Z'), at('2026-07-01T20:00:00Z'), at('2026-07-02T04:59:00Z'), at('2026-07-02T05:00:00Z')], [false, true, true, false]);
  assert.equal(at('2026-12-28T22:00:00Z'), false, 'a Monday evening');
});

test('a server never starts on the real database without the switch', () => {
  const remote = run(['scripts/local-server.mjs', 'dev'], REAL);
  assert.equal(remote.code, 1);
  assert.match(remote.text, /STOPPED: DATABASE_URL names a database that is not on this machine/);
  const none = run(['scripts/local-server.mjs', 'dev']);
  assert.equal(none.code, 1);
  assert.match(none.text, /no local copy[\s\S]*npm run db:copy/);
  assert.match(none.text, /Nostr relays: ws:\/\/127\.0\.0\.1:7777 /);
  // The address itself is never in the text.
  assert.doesNotMatch(remote.text + none.text, /db\.example\.invalid|u:p@/);
});

test('a dev server on a copy publishes to the local relay only, unless the real ones are asked for', () => {
  assert.equal(relaysFor(undefined, false), LOCAL_RELAY);
  for (const real of ['wss://relay.example.com', `${LOCAL_RELAY},wss://relay.example.com`, 'wss://127.0.0.1.nip.io', 'ws://[::1]:7777', ' , ']) assert.equal(relaysFor(real, false), LOCAL_RELAY, real);
  assert.equal(relaysFor('ws://localhost:8888', false), 'ws://localhost:8888', 'another local relay stays');
  assert.equal(relaysFor(undefined, true), undefined, 'asked: the app takes its own list');
  assert.equal(relaysFor('wss://relay.example.com', true), 'wss://relay.example.com');
});

test('the ways to start a server go through the switch and the guard', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.equal(scripts.dev, 'node scripts/local-server.mjs dev');
  assert.match(scripts['dev:isolated'], / node scripts\/local-server\.mjs dev$/);
  assert.equal(scripts['start:local'], 'node scripts/local-server.mjs build');
  assert.match(readFileSync('instrumentation.ts', 'utf8'), /^ +stopOnRealDatabase\(\);$/m);
});

test('Prisma commands: a change of the real database needs the flag, a drop never runs there', () => {
  const deploy = run(['scripts/prisma-db.mjs', 'migrate', 'deploy'], REAL);
  assert.equal(deploy.code, 1);
  assert.match(deploy.text, /STOPPED[\s\S]*--real-db[\s\S]*dry run[\s\S]*Chad says yes[\s\S]*fresh backup/);
  for (const c of [['db', 'push'], ['migrate', 'reset'], ['migrate', 'dev'], ['--schema=x', 'migrate', 'reset']]) {
    const r = run(['scripts/prisma-db.mjs', ...c, '--real-db'], REAL);
    assert.equal(r.code, 1, c.join(' '));
    assert.match(r.text, /never runs on the real database/, c.join(' '));
  }
  assert.match(run(['scripts/prisma-db.mjs', 'migrate', 'deploy']).text, /no local copy/);
});

test('the lock of a script: refuses the real database, and takes its flag out of the arguments', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sk-lock-'));
  try {
    const probe = join(dir, 'probe.mjs');
    writeFileSync(probe, `import { assertMayWrite } from ${JSON.stringify(join(ROOT, 'scripts/real-db-lock.mjs'))};\nassertMayWrite('writes a row');\nconsole.log('WROTE', process.argv.slice(2).join(' '));\n`);
    assert.doesNotMatch(run([probe, 'restore', 'a.json'], REAL).text, /WROTE/);
    assert.doesNotMatch(run([probe, 'restore', 'a.json']).text, /WROTE/, 'no address: it cannot tell, so it stops');
    const asked = run([probe, '--real-db', 'restore', 'a.json'], REAL);
    assert.match(asked.text, /THE REAL STABLEKRAFT DATABASE: this writes a row/);
    assert.match(asked.text, /WROTE restore a\.json/);
    const own = run([probe, 'x'], 'postgresql://u@127.0.0.1/x').text;
    assert.match(own, /WROTE x/);
    assert.doesNotMatch(own, /STOPPED|REAL/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('every script that writes to a database has the lock, is an e2e test, or is on the list of old ones', () => {
  const files = readdirSync('scripts', { recursive: true, encoding: 'utf8' }).filter((f) => /\.(ts|js|mjs|cjs)$/.test(f));
  const old = new Set([...readFileSync('scripts/OLD_WRITE_SCRIPTS.md', 'utf8').matchAll(/^- `([^`]+)`/gm)].map((m) => m[1]));
  const connects = /PrismaClient|lib\/prisma['"]|prisma-helper|from 'pg'|require\('pg'\)/;
  // `x.model.update(` is Prisma; `hash.update(` is not.
  const writes = /\b\w+\.\w+\s*\.(create|createMany|update|updateMany|upsert|delete|deleteMany)\(|executeRaw|\$transaction|\b(UPDATE|INSERT INTO|DELETE FROM|ALTER TABLE|TRUNCATE) /;
  const found = files.filter((f) => {
    const src = readFileSync(join('scripts', f), 'utf8');
    return connects.test(src) && writes.test(src);
  });
  assert.ok(found.length > 70, `the scan found only ${found.length} scripts`);
  const open = found.filter((f) => !/^e2e-/.test(f) && !old.has(f) && !/assertMayWrite\(/.test(readFileSync(join('scripts', f), 'utf8')));
  assert.deepEqual(open, [], 'add assertMayWrite (scripts/real-db-lock.mjs) before the first write; OLD_WRITE_SCRIPTS.md is closed');
  assert.deepEqual([...old].filter((f) => !files.includes(f)), [], 'a file on the list that is gone');
});
