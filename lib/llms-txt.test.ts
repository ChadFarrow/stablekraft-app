import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getDefaultRelays, noteRelays } from './nostr/relay';

/**
 * public/llms.txt (served at /llms.txt) tells AI assistants how to read this app.
 * It names routes, page forms, Nostr kinds and relays, and nothing updates it by
 * itself. This test fails when one of those is renamed or removed in the code, so
 * the PR that does it updates llms.txt too (CLAUDE.md, "Read before you edit").
 *
 * It reads files only: no server, no network.
 */

const ROOT = path.join(__dirname, '..');
const TEXT = fs.readFileSync(path.join(ROOT, 'public', 'llms.txt'), 'utf8');

/** Every site path the file names: link targets on stablekraft.app, and `/…` code spans. */
function namedPaths(): string[] {
  const out = new Set<string>();
  for (const m of TEXT.matchAll(/https:\/\/stablekraft\.app(\/[^)\s`]*)?/g)) out.add(m[1] || '/');
  for (const m of TEXT.matchAll(/`(\/[^`\s]*)`/g)) out.add(m[1]);
  return [...out].map((p) => p.split(/[?#]/)[0]);
}

/**
 * Walk app/ one segment at a time. A literal segment takes its folder, else a
 * dynamic `[x]` folder (a real id in an example link). A `<name>`
 * placeholder takes a dynamic `[x]` folder, or, where the routes are static (the
 * playlists), any child folder that holds the file.
 */
function resolves(urlPath: string): boolean {
  const segments = urlPath.split('/').filter(Boolean);
  const leaf = segments[0] === 'api' ? 'route.ts' : 'page.tsx';
  let dirs = [path.join(ROOT, 'app')];
  for (const seg of segments) {
    const next: string[] = [];
    for (const dir of dirs) {
      if (!fs.existsSync(dir)) continue;
      const children = fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (/^<[^>]+>$/.test(seg)) {
        const dynamic = children.filter((d) => /^\[.+\]$/.test(d.name));
        const pool = dynamic.length > 0 ? dynamic : children;
        for (const d of pool) next.push(path.join(dir, d.name));
      } else if (children.some((d) => d.name === decodeURIComponent(seg))) {
        next.push(path.join(dir, decodeURIComponent(seg)));
      } else {
        // A real id in an example link: Next serves it from the dynamic folder.
        for (const d of children.filter((c) => /^\[.+\]$/.test(c.name))) next.push(path.join(dir, d.name));
      }
    }
    dirs = next;
  }
  return dirs.some((d) => fs.existsSync(path.join(d, leaf)));
}

test('llms.txt starts with an H1 and a blockquote summary (llmstxt.org)', () => {
  const lines = TEXT.split('\n');
  assert.match(lines[0], /^# \S/);
  assert.ok(lines.some((l) => l.startsWith('> ')), 'no > summary line');
});

test('every page and API path that llms.txt names exists in app/', () => {
  const paths = namedPaths();
  assert.ok(paths.length >= 10, `only ${paths.length} paths found: the parser broke`);
  const missing = paths.filter((p) => !resolves(p));
  assert.deepEqual(missing, [], `llms.txt names paths with no page.tsx or route.ts: ${missing.join(', ')}`);
});

test('the home filters llms.txt names are ones app/page.tsx accepts', () => {
  const page = fs.readFileSync(path.join(ROOT, 'app', 'page.tsx'), 'utf8');
  const valid = /validFilters[^=]*=\s*\[([^\]]+)\]/.exec(page);
  assert.ok(valid, 'validFilters not found in app/page.tsx');
  const accepted = new Set([...valid[1].matchAll(/'([^']+)'/g)].map((m) => m[1]));
  const line = TEXT.split('\n').find((l) => l.includes('/?filter='));
  assert.ok(line, 'no /?filter= line');
  const named = [...line.matchAll(/`(?:\/\?filter=)?([a-z]+)`/g)].map((m) => m[1]);
  assert.ok(named.length > 0);
  for (const f of named) assert.ok(accepted.has(f), `filter "${f}" is not in validFilters`);
});

test('the relays llms.txt names are the default relays in code', () => {
  const section = TEXT.slice(TEXT.indexOf('Relays:'));
  const named = [...section.split('\n')[0].matchAll(/`(wss:\/\/[^`]+)`/g)].map((m) => m[1]);
  assert.deepEqual([...named].sort(), [...getDefaultRelays()].sort());
});

test('the relays llms.txt names for a boost note are the ones in code', () => {
  const line = TEXT.split('\n').find((l) => l.startsWith('- Boost notes:')) ?? '';
  const named = [...line.matchAll(/`(wss:\/\/[^`]+)`/g)].map((m) => m[1]);
  assert.deepEqual(named.sort(), noteRelays().sort());
});

test('every Nostr kind llms.txt names is one the code uses', () => {
  const sources = [
    ...fs.readdirSync(path.join(ROOT, 'lib', 'nostr')).map((f) => path.join(ROOT, 'lib', 'nostr', f)),
    path.join(ROOT, 'app', 'api', 'nostr', 'boost', 'route.ts'),
  ].filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'));
  const code = sources.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
  const kinds = [...new Set([...TEXT.matchAll(/\bkind (\d+)\b/g)].map((m) => m[1]))];
  assert.ok(kinds.length > 0);
  for (const k of kinds) {
    const used = new RegExp(`(?:KIND\\s*=\\s*|kind:\\s*|kinds:\\s*\\[\\s*)${k}\\b`).test(code);
    assert.ok(used, `llms.txt names kind ${k}, and no code in lib/nostr or the boost route uses it`);
  }
});

test('llms.txt names no admin, proxy or key material', () => {
  for (const bad of ['/api/admin', '/api/podcastindex', '/api/proxy-', 'refresh=', 'nsec1', 'ADMIN_SECRET', 'BHCP6U']) {
    assert.ok(!TEXT.includes(bad), `llms.txt contains "${bad}"`);
  }
});
