// Run: npx tsx --test lib/probe-chrome.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { findChrome, sandboxArgs, CHROME_CANDIDATES } from './probe-chrome.mjs';

test('CHROME_PATH wins, then the first candidate that exists, else null', () => {
  assert.equal(findChrome({ CHROME_PATH: '/x/chrome' }, () => false), '/x/chrome');
  const linux = '/usr/bin/google-chrome';
  assert.ok(CHROME_CANDIDATES.includes(linux), 'the Linux Chrome path is a candidate');
  assert.equal(findChrome({}, (p) => p === linux), linux);
  assert.equal(findChrome({}, () => false), null);
});

test('--no-sandbox only as root or when asked for', () => {
  assert.deepEqual(sandboxArgs({}, 1001), []);
  assert.deepEqual(sandboxArgs({}, undefined), [], 'no getuid (Windows) keeps the sandbox');
  assert.deepEqual(sandboxArgs({}, 0), ['--no-sandbox']);
  assert.deepEqual(sandboxArgs({ CHROME_NO_SANDBOX: '1' }, 1001), ['--no-sandbox']);
  assert.deepEqual(sandboxArgs({ CHROME_NO_SANDBOX: 'true' }, 1001), [], 'only the exact value 1 turns it off');
});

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

/** Source without its comments, so a comment that names the flag does not count. */
const stripComments = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('no probe or script turns the Chrome sandbox off by itself', () => {
  const offenders = ['lib', 'scripts']
    .flatMap((d) => walk(join(ROOT, d)))
    .map((f) => relative(ROOT, f))
    .filter((f) => f !== 'lib/probe-chrome.mjs')
    .filter((f) => /--no-sandbox/.test(stripComments(readFileSync(join(ROOT, f), 'utf8'))));
  assert.deepEqual(
    offenders,
    [],
    `These files pass --no-sandbox themselves: ${offenders.join(', ')}. ` +
      'Use sandboxArgs() from lib/probe-chrome.mjs: it turns the sandbox off only where Chrome cannot start with it.'
  );
});
