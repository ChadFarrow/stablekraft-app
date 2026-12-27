/**
 * The lock on the REAL StableKraft database, for every script that changes rows or tables.
 *
 *   import { assertMayWrite } from './real-db-lock.mjs';
 *   assertMayWrite('re-creates missing favorites');   // just before the first write, after a dry run's exit
 *
 * On this machine's own databases it says nothing. On any other address (production on Railway) the
 * script stops, unless it was started with `--real-db`. The rule behind the flag is in
 * docs/deploy-and-database.md: Chad said yes, he saw the dry run, and there is a fresh backup.
 *
 * The flag is taken out of process.argv, so a script's own arguments do not move.
 */
import target from '../lib/database-target.js';

export const REAL_DB_FLAG = '--real-db';
const at = process.argv.indexOf(REAL_DB_FLAG);
export const realDbAsked = at !== -1;
if (realDbAsked) process.argv.splice(at, 1);

export const RULE = [
  'Before a change of the REAL database (docs/deploy-and-database.md):',
  '  1. a dry run: show Chad what changes, and how many rows',
  '  2. Chad says yes, for this change',
  '  3. a fresh backup: railway postgres pitr backup create (its --help shows how to name the service)',
].join('\n');

export const loud = (what, title = 'THE REAL STABLEKRAFT DATABASE') => {
  const line = '!'.repeat(78);
  console.error(`\n${line}\n!!  ${title}: ${what}\n${line}\n`);
};

export function assertMayWrite(what) {
  const where = target.databaseTarget(process.env.DATABASE_URL);
  if (where === 'local') return;
  if (where === 'unset') {
    console.error(`\nSTOPPED: this ${what}, and no DATABASE_URL says in which database.\n  On the local copy: npm run db:on-copy -- <this command>\n`);
    process.exit(1);
  }
  if (!realDbAsked) {
    console.error(`\nSTOPPED: this ${what}, in the REAL database. Nothing was written.\n  On the local copy: npm run db:on-copy -- <this command>\n  On the real one:   add ${REAL_DB_FLAG}\n${RULE}\n`);
    process.exit(1);
  }
  loud(`this ${what}`);
}
