/**
 * Chrome for the browser probes (the `*.browser-probe.mjs` files under lib/) and the e2e scripts:
 * where it is, and whether it must run without its sandbox.
 *
 * Plain ESM with no dependency, so a `.mjs` probe imports it as it stands and a `.ts`
 * script imports it through tsx.
 */
import { existsSync } from 'node:fs';

/** Where Chrome is on macOS, on a Linux desktop or server, and in a Playwright image. */
export const CHROME_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/pw-browsers/chromium-1194/chrome-linux/chrome',
  '/opt/pw-browsers/chromium/chrome-linux/chrome',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
];

/**
 * CHROME_PATH when set, else the first candidate that exists, else null.
 * A caller still writes `process.env.CHROME_PATH || findChrome()`: the workspace hook that keeps a test
 * browser off the public hosts reads only the file that launches it.
 * @param {Record<string, string | undefined>} [env]
 * @param {(p: string) => boolean} [exists]
 * @returns {string | null}
 */
export function findChrome(env = process.env, exists = existsSync) {
  if (env.CHROME_PATH) return env.CHROME_PATH;
  return CHROME_CANDIDATES.find((p) => exists(p)) ?? null;
}

/**
 * `['--no-sandbox']` only where Chrome cannot start with its sandbox, else `[]`.
 *
 * As root, Chrome refuses to start unless the sandbox is off, and a cloud container
 * runs its agent as root: that is where the flag came from. CHROME_NO_SANDBOX=1 covers
 * a host whose kernel gives a normal user no user namespaces and no setuid helper.
 * Everywhere else (macOS, a Linux desktop, the Ubuntu sandbox as user chad, checked
 * 2026-12-10) Chrome starts with its sandbox, and it keeps it: a probe loads real pages,
 * production by default, and the sandbox is what holds a hostile page inside the
 * renderer.
 * @param {Record<string, string | undefined>} [env]
 * @param {number | undefined} [uid]
 * @returns {string[]}
 */
export function sandboxArgs(env = process.env, uid = process.getuid?.()) {
  return uid === 0 || env.CHROME_NO_SANDBOX === '1' ? ['--no-sandbox'] : [];
}
