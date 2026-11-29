import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The Podcast Index key pair lives in the environment only
 * (PODCAST_INDEX_API_KEY / PODCAST_INDEX_API_SECRET), never in code. This repo
 * is public: three scripts in scripts/utils/ carried a whole pair as a
 * `process.env.X || '<literal>'` fallback until 2026-11-29, and one script
 * logged the whole key.
 *
 * A failure names file:line ONLY. Printing the line would put the very value
 * this test exists to catch into the CI log.
 */

const ROOT = path.join(__dirname, '..');
const SELF = path.join(ROOT, 'lib', 'podcast-index-key.test.ts');

/** A quoted Podcast Index key: 20 upper-case letters and digits, with both. */
const KEY_LITERAL = /['"`](?=[A-Z0-9]*[A-Z])(?=[A-Z0-9]*\d)[A-Z0-9]{20}['"`]/;

/** A string fallback for a Podcast Index variable, longer than a placeholder. */
const FALLBACK_LITERAL = /PODCAST_?INDEX[A-Z_]*(KEY|SECRET)\s*(\|\||\?\?)\s*['"`][^'"`\s]{12,}['"`]/;

/** A Podcast Index variable handed whole to console.* (as an argument or `${...}`). */
const LOGGED_WHOLE = /console\.\w+\(.*(,\s*|\$\{\s*)(process\.env\.)?PODCAST_?INDEX[A-Z_]*(KEY|SECRET)\s*[)}]/;

const RULES: ReadonlyArray<[string, RegExp]> = [
  ['key literal', KEY_LITERAL],
  ['literal fallback', FALLBACK_LITERAL],
  ['logs the whole value', LOGGED_WHOLE],
];

function* sourceFiles(dir: string): Generator<string> {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(full);
    else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name)) yield full;
  }
}

test('the rules catch the shapes they are for, and pass the safe forms', () => {
  // Built at run time, so this file holds no key-shaped literal of its own.
  const fakeKey = 'A'.repeat(19) + '1';
  assert.match(`const k = '${fakeKey}';`, KEY_LITERAL);
  assert.match(`process.env.PODCAST_INDEX_API_SECRET || '${'x'.repeat(40)}'`, FALLBACK_LITERAL);
  assert.match(`process.env.PODCASTINDEX_API_KEY ?? "${fakeKey}"`, FALLBACK_LITERAL);
  assert.match(`console.log('📋 API Key:', PODCAST_INDEX_API_KEY);`, LOGGED_WHOLE);
  assert.match('console.log(`key ${PODCAST_INDEX_KEY}`);', LOGGED_WHOLE);

  assert.doesNotMatch(`const k = '${'A'.repeat(20)}';`, KEY_LITERAL); // no digit: an ordinary constant
  assert.doesNotMatch(`process.env.PODCAST_INDEX_API_KEY || ''`, FALLBACK_LITERAL);
  assert.doesNotMatch(`process.env.PODCAST_INDEX_API_SECRET?.length || 'undefined'`, FALLBACK_LITERAL);
  assert.doesNotMatch(`console.error('API Key:', PODCAST_INDEX_API_KEY ? 'Present' : 'Missing');`, LOGGED_WHOLE);
  assert.doesNotMatch('console.log(`key ${PODCAST_INDEX_API_KEY.slice(0, 6)}…`);', LOGGED_WHOLE);
});

test('no code holds or logs a Podcast Index key or secret', () => {
  const offenders: string[] = [];
  let scanned = 0;
  for (const top of ['app', 'lib', 'components', 'contexts', 'hooks', 'scripts']) {
    const dir = path.join(ROOT, top);
    if (!fs.existsSync(dir)) continue;
    for (const file of sourceFiles(dir)) {
      if (file === SELF) continue;
      scanned++;
      const rel = path.relative(ROOT, file);
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
        for (const [why, re] of RULES) if (re.test(line)) offenders.push(`${rel}:${i + 1} (${why})`);
      });
    }
  }
  // A floor, so a broken walk cannot pass by scanning nothing.
  assert.ok(scanned > 500, `expected to scan the source tree, scanned ${scanned} files`);
  assert.deepEqual(
    offenders,
    [],
    `read the pair from the environment only, and log at most the key's first 6 characters:\n  ${offenders.join('\n  ')}`,
  );
});
