/**
 * The Prisma commands of package.json that open a database (`db:migrate`, `db:status`, `db:studio`, …).
 *
 * With no DATABASE_URL in the environment they use the LOCAL COPY. With an address of this machine
 * they use that. With any other address (`railway run … npm run db:migrate`) a command that can
 * change the database needs `--real-db` (`npm run db:migrate:real` has it); `migrate status` only reads and needs nothing. `db push`,
 * `migrate reset` and `migrate dev` can drop tables, so they never run on the real database.
 */
import path from 'node:path';
import target from '../lib/database-target.js';
import { ROOT, fail, runChild, runOnCopy } from './local-db/core.mjs';
import { REAL_DB_FLAG, assertMayWrite, realDbAsked } from './real-db-lock.mjs';

const args = process.argv.slice(2);
const command = args.filter((a) => !a.startsWith('-')).slice(0, 2).join(' ');
const READS = ['migrate status'];
const MAY_CHANGE_REAL = ['migrate deploy', 'studio'];
const prisma = path.join(ROOT, 'node_modules', '.bin', 'prisma');
const where = target.databaseTarget(process.env.DATABASE_URL);

if (where === 'unset') {
  if (realDbAsked) fail(`${REAL_DB_FLAG} needs the address of the real database: railway run --service StableKraft --environment production npm run db:migrate:real`);
  process.exitCode = await runOnCopy(prisma, args, { cwd: ROOT });
} else {
  if (where === 'remote' && !READS.includes(command)) {
    if (!MAY_CHANGE_REAL.includes(command)) fail(`STOPPED: \`prisma ${command}\` can drop tables. It never runs on the real database.`);
    assertMayWrite(`runs \`prisma ${command}\``);
  }
  process.exitCode = await runChild(prisma, args, { cwd: ROOT });
}
