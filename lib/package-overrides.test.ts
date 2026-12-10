import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Every `overrides` entry in package.json must be honoured by package-lock.json.
 *
 * The overrides patch advisories inside a major (see UPGRADES.md, "Advisories"):
 * `effect` under the Prisma CLI, and `postcss` under Next, which pins 8.4.31.
 * Adding an override to an EXISTING lockfile does not replace a nested copy:
 * on 2026-12-10 `npm install` kept `node_modules/next/node_modules/postcss@8.4.31`
 * after the `next > postcss` override was added, `npm ls` called it "invalid",
 * and `checks.sh` still passed, because node_modules matched the lockfile.
 * The fix is to delete that entry from package-lock.json and run `npm install`
 * again, then `npm ci`. This test fails until that is done.
 */

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
const lockPackages: Record<string, { version?: string; link?: boolean }> = lock.packages;

type Version = [number, number, number];

function parseVersion(v: string): Version {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(v);
  if (!m) throw new Error(`not a plain x.y.z version: ${v}`);
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

function compare(a: Version, b: Version): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** The range forms the overrides use: `^x.y.z` (x >= 1) and an exact `x.y.z`. Extend here for others. */
function satisfies(version: string, range: string): boolean {
  const v = parseVersion(version);
  if (range.startsWith('^')) {
    const min = parseVersion(range.slice(1));
    if (min[0] === 0) throw new Error(`a ^0.x range needs its own rule here: ${range}`);
    return v[0] === min[0] && compare(v, min) >= 0;
  }
  return compare(v, parseVersion(range)) === 0;
}

/** `$name` means "the spec package.json gives `name`" (npm's override reference syntax). */
function resolveSpec(spec: string): string {
  if (!spec.startsWith('$')) return spec;
  const name = spec.slice(1);
  const own = pkg.dependencies?.[name] ?? pkg.devDependencies?.[name];
  if (!own) throw new Error(`override reference ${spec} names no direct dependency`);
  return own;
}

/** [lockfile path, version] of every copy of `name`, under `parent` when given. */
function copies(name: string, parent?: string): Array<[string, string]> {
  return Object.entries(lockPackages)
    .filter(([key, entry]) => {
      if (!key.endsWith(`node_modules/${name}`) || entry.link || !entry.version) return false;
      return parent ? key.startsWith(`node_modules/${parent}/`) : true;
    })
    .map(([key, entry]) => [key, entry.version as string]);
}

/** Flatten `overrides` into [parent | undefined, name, spec]. */
function flatten(overrides: Record<string, unknown>): Array<[string | undefined, string, string]> {
  const out: Array<[string | undefined, string, string]> = [];
  for (const [name, value] of Object.entries(overrides)) {
    if (typeof value === 'string') out.push([undefined, name, value]);
    else if (value && typeof value === 'object') {
      for (const [child, spec] of Object.entries(value as Record<string, unknown>)) {
        if (child === '.') continue;
        if (typeof spec !== 'string') throw new Error(`override ${name} > ${child} nests deeper than this test reads`);
        out.push([name, child, spec]);
      }
    }
  }
  return out;
}

test('satisfies() reads the range forms the overrides use', () => {
  assert.equal(satisfies('3.22.6', '^3.22.6'), true);
  assert.equal(satisfies('3.30.0', '^3.22.6'), true);
  assert.equal(satisfies('3.21.0', '^3.22.6'), false);
  assert.equal(satisfies('4.0.0', '^3.22.6'), false);
  assert.equal(satisfies('8.4.31', '^8.5.33'), false);
  assert.equal(satisfies('8.5.33', '8.5.33'), true);
  assert.throws(() => satisfies('0.28.2', '^0.28.0'));
});

test('package-lock.json honours every override in package.json', () => {
  const entries = flatten(pkg.overrides ?? {});
  assert.ok(entries.length > 0, 'package.json has no overrides: delete this test with them');
  const wrong: string[] = [];
  for (const [parent, name, spec] of entries) {
    const range = resolveSpec(spec);
    const found = copies(name, parent);
    // A nested override with no nested copy means the parent uses the root copy, which the
    // root spec already governs; a top-level override must find at least one copy.
    if (!parent) assert.ok(found.length > 0, `override ${name}: no copy of ${name} in package-lock.json`);
    for (const [key, version] of found) {
      if (!satisfies(version, range)) wrong.push(`${key}@${version} (override ${parent ? `${parent} > ` : ''}${name}: ${range})`);
    }
  }
  assert.deepEqual(
    wrong,
    [],
    'package-lock.json keeps a copy that an override replaces. Delete each entry named here from ' +
      'package-lock.json, run `npm install`, then `npm ci`, and check `npm ls` reports nothing invalid.'
  );
});
