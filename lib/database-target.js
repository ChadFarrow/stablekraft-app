'use strict';
/**
 * Which database does an address name: this machine's, or the real one?
 *
 * Everything that is not certainly this machine counts as 'remote', and 'remote' is treated as
 * the REAL database (production on Railway). So an address that cannot be read is 'remote' too.
 *
 * CommonJS on purpose, like lib/user-agent.js: webpack (instrumentation.ts), tsx (tests, the .ts
 * scripts) and plain `node scripts/*.mjs` all read this one file.
 */

const LOOPBACK = /^(localhost|127(\.\d{1,3}){3}|\[::1\]|::1)$/i;

/** The switch that `scripts/local-server.mjs --real-db` sets for the server that it starts. */
const REAL_DB_ENV = 'STABLEKRAFT_REAL_DB';

/** @returns {'local' | 'remote' | 'unset'} */
function databaseTarget(address) {
  if (!address) return 'unset';
  let url;
  try {
    url = new URL(address);
  } catch {
    return 'remote';
  }
  if (!/^postgres(ql)?:$/.test(url.protocol)) return 'remote';
  // Postgres takes the host from the query too, and that one wins. A path is a socket on this machine.
  for (const [key, value] of url.searchParams) {
    if (/^host(addr)?$/i.test(key) && !LOOPBACK.test(value) && !value.startsWith('/')) return 'remote';
  }
  return LOOPBACK.test(url.hostname) ? 'local' : 'remote';
}

/**
 * Must this server stop, because it would run on the real database and nobody asked for that?
 *
 * Only where a `.env.local` lies beside the server: that file is on a developer's machine and
 * names the real database. Production has none (git and Docker both ignore it), so this never
 * stops production, whatever its variables are. lib/database-target.test.ts pins that.
 */
function mustStopServer({ hasEnvLocal, address, allowed }) {
  return hasEnvLocal && allowed !== 'yes' && databaseTarget(address) === 'remote';
}

module.exports = { databaseTarget, mustStopServer, REAL_DB_ENV };
