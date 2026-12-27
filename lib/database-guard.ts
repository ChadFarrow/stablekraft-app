import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { mustStopServer, REAL_DB_ENV } from './database-target';

/**
 * Stops a local server that would run on the real database by accident: a bare `npx next dev`,
 * `next start`, or a standalone build with a copied `.env.local`. `npm run dev` does not get here
 * with that address: it uses the local copy (scripts/local-server.mjs).
 *
 * Production has no `.env.local`, so there it does nothing (see mustStopServer).
 */
export function stopOnRealDatabase(): void {
  const stop = mustStopServer({
    hasEnvLocal: existsSync(join(process.cwd(), '.env.local')),
    address: process.env.DATABASE_URL,
    allowed: process.env[REAL_DB_ENV],
  });
  if (!stop) return;
  console.error(
    [
      '',
      'STOPPED: this server would read AND write the REAL StableKraft database (.env.local names it).',
      '  On the local copy:   npm run dev      or, for a build, npm run start:local',
      '  Make the copy first: npm run db:copy',
      '  Really the real one, and Chad said yes: npm run dev -- --real-db',
      '',
    ].join('\n')
  );
  process.exit(1);
}
