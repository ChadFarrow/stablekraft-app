/**
 * Owns the Postgres process of the local copy. Started by core.mjs `borrow`, never by hand.
 * It ends, and Postgres with it, when no process uses the copy any more, and at the start of the show.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PATHS, PORT, isShowTime, keeperPid, liveLeases, sleep } from './core.mjs';

if (!keeperPid()) fs.rmSync(PATHS.keeper, { force: true });
try {
  fs.writeFileSync(PATHS.keeper, String(process.pid), { flag: 'wx', mode: 0o600 });
} catch {
  process.exit(0); // another keeper was first
}

const postgres = spawn(
  path.join(process.env.STABLEKRAFT_PG_BIN, 'postgres'),
  [
    '-D', PATHS.data,
    '-c', 'listen_addresses=127.0.0.1',
    '-c', `port=${PORT}`,
    '-c', 'unix_socket_directories=',
    '-c', 'max_connections=40',
  ],
  { stdio: 'inherit' }
);
let ended = false;
postgres.on('error', () => { ended = true; });
postgres.on('exit', () => { ended = true; });
// A stop of the keeper is a stop of Postgres: SIGINT is its fast, clean shutdown.
let asked = false;
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { asked = true; });

let idle = 0;
while (!ended && !asked && !isShowTime() && idle < 3) {
  await sleep(300);
  idle = liveLeases().length === 0 ? idle + 1 : 0;
}
if (!ended) postgres.kill('SIGINT');
while (!ended) await sleep(50);
fs.rmSync(PATHS.keeper, { force: true });
