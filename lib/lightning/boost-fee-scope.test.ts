/**
 * Who sends the 2 sat StableKraft fee. Chad, 2026-12-09 (Telegram 619, 621): "the two sats only get
 * added when the person actually clicks the boost button basically anything it's automated in the
 * background doesn't get it" — the fee is how he tracks the messages people send. So the fee goes
 * only with a boost a person sends from a Boost button: never with a track-end or chapter AutoBoost,
 * or any other automatic payment. (Telegram 599 had added it to chapter AutoBoost; 619 took it back.)
 *
 *   npx tsx --test lib/lightning/boost-fee-scope.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const root = join(__dirname, '..', '..');
const read = (p: string) => readFileSync(join(root, p), 'utf8');
const FEE = /LIGHTNING_CONFIG\.platform\.(lightningAddress|fee)\b|sendPlatformFee|platform-fee|PlatformFee/;

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(join(root, dir))) {
    const rel = join(dir, name);
    if (name === 'node_modules' || name.startsWith('.')) continue;
    if (statSync(join(root, rel)).isDirectory()) sources(rel, out);
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.ts$/.test(name)) out.push(rel);
  }
  return out;
}

test('no AutoBoost sends the fee: chapter, track-end, or the AutoBoost hook', () => {
  assert.doesNotMatch(read('contexts/AudioContext.tsx'), FEE, 'contexts/AudioContext.tsx (track-end and chapter AutoBoost) sends the platform fee');
  assert.doesNotMatch(read('hooks/useAutoBoost.ts'), FEE, 'hooks/useAutoBoost.ts sends the platform fee');
});

test('only the Boost button reads the fee address, so no other payment path can send it', () => {
  const readers = ['app', 'components', 'contexts', 'hooks', 'lib']
    .flatMap((d) => sources(d))
    .filter((f) => /LIGHTNING_CONFIG\.platform\.lightningAddress|NEXT_PUBLIC_PLATFORM_LIGHTNING_ADDRESS/.test(read(f)))
    .map((f) => relative(root, join(root, f)))
    .sort();
  assert.deepEqual(readers, ['components/Lightning/BoostButton.tsx', 'lib/lightning/config.ts']);
});

test('the Boost button sends the fee only from its Send click', () => {
  const button = read('components/Lightning/BoostButton.tsx');
  const sendBoost = button.slice(button.indexOf('const sendBoost = async'), button.indexOf('const sendPlatformFeeMetaboost = async'));
  assert.ok(sendBoost.length > 0, 'sendBoost not found');
  assert.equal(button.split('sendPlatformFeeMetaboost(').length - 1, 1, 'sendPlatformFeeMetaboost: one call only');
  assert.match(sendBoost, /sendPlatformFeeMetaboost\(/, 'the fee call left sendBoost');
  // sendBoost runs only from the modal's Send button: no effect, timer or prop starts it.
  const uses = button.match(/\bsendBoost\b/g) || [];
  assert.equal(uses.length, 2, 'sendBoost: one definition and one onClick');
  assert.match(button, /onClick=\{sendBoost\}/);
});
