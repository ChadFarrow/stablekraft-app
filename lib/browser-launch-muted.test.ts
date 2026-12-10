// Run: npx tsx --test lib/browser-launch-muted.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

/**
 * Every Chrome that a probe or an e2e script starts must run with --mute-audio.
 * The probes load real pages, and a page can start playback; a headless Chrome
 * without the flag plays it on the machine's speakers. The workspace hook that
 * refuses an unmuted Chrome sees only a command line, never a browser that a
 * script file starts, so this test is the check for those files.
 */

const ROOT = process.cwd();
const SKIP = new Set(['node_modules', '.git', '.next', '.next-dev', '.next-build', 'android', 'public']);

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const full = join(dir, name);
    if (statSync(full).isDirectory()) walk(full, out);
    else if (/\.(mjs|cjs|js|ts)$/.test(name) && !name.endsWith('.test.ts')) out.push(full);
  }
  return out;
}

/** A file starts Chrome when it calls puppeteer.launch or opens a debugging port or pipe. */
const STARTS_CHROME = /puppeteer\.launch\(|--remote-debugging-(port|pipe)/;

/** Source without its comments, so a comment cannot stand in for the flag. */
function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

const code = (rel: string) => stripComments(readFileSync(join(ROOT, rel), 'utf8'));

/** The flag as a string literal in code: '--mute-audio', "--mute-audio" or `--mute-audio`. */
const MUTE_FLAG = /(['"`])--mute-audio\1/;

const launchers = ['lib', 'scripts']
  .flatMap((d) => walk(join(ROOT, d)))
  .filter((f) => STARTS_CHROME.test(readFileSync(f, 'utf8')))
  .map((f) => relative(ROOT, f))
  .sort();

test('the scan finds the browser probes and e2e scripts', () => {
  // A scan that finds nothing passes vacuously. These are known launchers.
  for (const known of [
    'lib/nostr/nwc-backup.browser-probe.mjs',
    'lib/ui-menu-scroll.browser-probe.mjs',
    'scripts/e2e-signers.ts',
    'scripts/e2e-podcast-block.mjs',
  ]) {
    assert.ok(launchers.includes(known), `expected ${known} among the Chrome launchers; found: ${launchers.join(', ')}`);
  }
});

test('a comment that names the flag does not count', () => {
  const src = "const args = ['--no-sandbox'];\n// '--mute-audio' belongs here\n/* '--mute-audio' */";
  assert.doesNotMatch(stripComments(src), MUTE_FLAG);
  assert.match("args: [\"--mute-audio\"]", MUTE_FLAG);
});

test('every file that starts Chrome passes --mute-audio', () => {
  const unmuted = launchers.filter((f) => !MUTE_FLAG.test(code(f)));
  assert.deepEqual(
    unmuted,
    [],
    `These files start Chrome without '--mute-audio' in its args: ${unmuted.join(', ')}. ` +
      'Add it, so a page that plays audio stays silent on the machine that runs the probe.'
  );
});
