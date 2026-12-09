/**
 * The recipients of a VTS song boost: chapter AutoBoost (contexts/AudioContext.tsx) and the manual
 * boost on Now Playing (components/NowPlayingScreen.tsx).
 *
 * A node recipient's customKey/customValue tells a shared node (Alby 696969, Wavlake 16180339,
 * Fountain 906608) which account to credit. Both paths used to rebuild each row as
 * { name, address, split, type } and drop it — on 2026-12-08, 11,497 of the 23,531 remote rows
 * behind 7,613 of 9,441 VTS segments carried one. They also merged rows by NAME, so two different
 * wallets with one display name became one payment.
 *
 *   npx tsx --test lib/lightning/vts-splits.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { boostSplitsFromApi, blendVtsSplits, mergeSameDestination, type BoostSplit } from './vts-splits';

const WAVLAKE_NODE = '03aaaa0000000000000000000000000000000000000000000000000000000000aa';
const FOUNTAIN_NODE = '03bbbb0000000000000000000000000000000000000000000000000000000000bb';

const wavlakeArtist = (name: string, account: string, split = 90) => ({
  name, type: 'node', address: WAVLAKE_NODE, split, fee: false, customKey: '16180339', customValue: account,
});

test('rows from /api/lightning/value-splits keep their routing key', () => {
  const rows = boostSplitsFromApi([
    wavlakeArtist('Artist', 'acct-1'),
    { name: 'Wavlake', type: 'lnaddress', address: 'wavlake@wavlake.com', split: 10, fee: false },
  ], 'Fallback');
  assert.deepEqual(rows, [
    { name: 'Artist', address: WAVLAKE_NODE, split: 90, type: 'node', customKey: '16180339', customValue: 'acct-1' },
    { name: 'Wavlake', address: 'wavlake@wavlake.com', split: 10, type: 'lnaddress' },
  ]);
});

test('a numeric routing key from untyped JSON is kept as a string', () => {
  const [row] = boostSplitsFromApi([{ name: 'A', type: 'node', address: FOUNTAIN_NODE, split: 100, customKey: 906608, customValue: 'x1' }], 'F');
  assert.equal(row.customKey, '906608');
  assert.equal(row.customValue, 'x1');
});

test('fee rows, rows with no address and a non-array answer give nothing', () => {
  assert.deepEqual(boostSplitsFromApi([{ name: 'Fee', address: 'fee@x.com', split: 1, fee: true }, { name: 'Empty', split: 5 }], 'F'), []);
  // fee="true" from a feed is the string; the rule's own reader counts it too (review of #338).
  assert.deepEqual(boostSplitsFromApi([{ name: 'Fee', address: 'fee@x.com', split: 1, fee: 'true' }], 'F'), []);
  assert.deepEqual(boostSplitsFromApi(null, 'F'), []);
  assert.deepEqual(boostSplitsFromApi({ recipients: [] }, 'F'), []);
});

test('a row with no name takes the fallback name', () => {
  const [row] = boostSplitsFromApi([{ address: 'a@b.com', split: 100 }], 'The Show');
  assert.equal(row.name, 'The Show');
  assert.equal(row.type, 'lnaddress');
});

test('a song segment at 100% pays the song recipients only, with their keys', () => {
  const remote = boostSplitsFromApi([wavlakeArtist('Artist', 'acct-1', 90), { name: 'Wavlake', address: 'wavlake@wavlake.com', split: 10 }], 'Unknown');
  const host = boostSplitsFromApi([{ name: 'Host', address: 'host@getalby.com', split: 100 }], 'Show');
  const out = blendVtsSplits(remote, host, 100);
  assert.deepEqual(out, [
    { name: 'Artist', address: WAVLAKE_NODE, split: 90, type: 'node', customKey: '16180339', customValue: 'acct-1', isHost: false },
    { name: 'Wavlake', address: 'wavlake@wavlake.com', split: 10, type: 'lnaddress', isHost: false },
  ]);
});

test('a song segment below 100% blends in the show and keeps every key', () => {
  const remote = boostSplitsFromApi([wavlakeArtist('Artist', 'acct-1', 100)], 'Unknown');
  const host = boostSplitsFromApi([
    { name: 'Host', type: 'node', address: FOUNTAIN_NODE, split: 50, customKey: '906608', customValue: 'host-acct' },
    { name: 'Cohost', address: 'cohost@getalby.com', split: 50 },
  ], 'Show');
  const out = blendVtsSplits(remote, host, 90);
  assert.deepEqual(out, [
    { name: 'Artist', address: WAVLAKE_NODE, split: 90, type: 'node', customKey: '16180339', customValue: 'acct-1', isHost: false },
    { name: 'Host', address: FOUNTAIN_NODE, split: 5, type: 'node', customKey: '906608', customValue: 'host-acct', isHost: true },
    { name: 'Cohost', address: 'cohost@getalby.com', split: 5, type: 'lnaddress', isHost: true },
  ]);
});

test('no host recipients below 100% leaves the song recipients as they are', () => {
  const remote = boostSplitsFromApi([wavlakeArtist('Artist', 'acct-1', 100)], 'Unknown');
  assert.deepEqual(blendVtsSplits(remote, [], 50).map(r => [r.name, r.split]), [['Artist', 50]]);
});

test('no song recipients gives no song share and no division by zero', () => {
  const host = boostSplitsFromApi([{ name: 'Host', address: 'host@getalby.com', split: 100 }], 'Show');
  assert.deepEqual(blendVtsSplits([], host, 100), []);
  assert.deepEqual(blendVtsSplits([], host, 60).map(r => [r.name, r.split, r.isHost]), [['Host', 40, true]]);
});

test('two wallets with one display name stay two payments (Bowl After Bowl: "DuhLaurien")', () => {
  const out = mergeSameDestination([
    { name: 'DuhLaurien', address: '0368fed1c2fc35aa', split: 45, type: 'node' },
    { name: 'DuhLaurien', address: 'duhlaurien@getalby.com', split: 5, type: 'lnaddress' },
  ]);
  assert.equal(out.length, 2);
  assert.deepEqual(out.map(r => r.split), [45, 5]);
});

test('two artists on one shared node stay two payments: the routing key tells them apart', () => {
  const out = mergeSameDestination(boostSplitsFromApi([wavlakeArtist('One', 'acct-1', 50), wavlakeArtist('Two', 'acct-2', 50)], 'U'));
  assert.deepEqual(out.map(r => [r.name, r.customValue, r.split]), [['One', 'acct-1', 50], ['Two', 'acct-2', 50]]);
});

test('the same destination twice becomes one payment with both shares', () => {
  const out = mergeSameDestination([
    { name: 'Artist', address: WAVLAKE_NODE, split: 45, type: 'node', customKey: '16180339', customValue: 'acct-1', isHost: false },
    { name: 'Artist (host feed)', address: WAVLAKE_NODE.toUpperCase(), split: 5, type: 'node', customKey: '16180339', customValue: 'acct-1', isHost: true },
    { name: 'Steven', address: 'Steven@getalby.com', split: 3, type: 'lnaddress' },
    { name: 'Sovereign Feeds', address: 'steven@getalby.com', split: 2, type: 'lnaddress' },
  ]);
  assert.deepEqual(out, [
    { name: 'Artist', address: WAVLAKE_NODE, split: 50, type: 'node', customKey: '16180339', customValue: 'acct-1', isHost: false },
    { name: 'Steven', address: 'Steven@getalby.com', split: 5, type: 'lnaddress' },
  ]);
});

test('mergeSameDestination does not change the rows it was given', () => {
  const input: BoostSplit[] = [
    { name: 'A', address: 'a@b.com', split: 1, type: 'lnaddress' },
    { name: 'A', address: 'a@b.com', split: 2, type: 'lnaddress' },
  ];
  mergeSameDestination(input);
  assert.deepEqual(input.map(r => r.split), [1, 2]);
});

// ── The two pay paths must go through these helpers, not rebuild rows of their own ──────────

const root = join(__dirname, '..', '..');

/** The text between the first `start` and the first `end` after it. */
function region(file: string, start: string, end: string): string {
  const src = readFileSync(join(root, file), 'utf8');
  const a = src.indexOf(start);
  assert.ok(a >= 0, `${file}: "${start}" not found — update this test with the code`);
  const b = src.indexOf(end, a + start.length);
  assert.ok(b > a, `${file}: "${end}" not found after "${start}"`);
  return src.slice(a, b);
}

/** Each object literal in `code` that has an `address:` property. */
function objectsWithAddress(code: string): string[] {
  const found: string[] = [];
  const re = /\baddress\s*:/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(code))) {
    let depth = 0;
    let open = -1;
    for (let i = m.index; i >= 0; i--) {
      if (code[i] === '}') depth++;
      else if (code[i] === '{') {
        if (depth === 0) { open = i; break; }
        depth--;
      }
    }
    if (open < 0) continue;
    depth = 0;
    for (let i = open; i < code.length; i++) {
      if (code[i] === '{') depth++;
      else if (code[i] === '}' && --depth === 0) { found.push(code.slice(open, i + 1)); break; }
    }
  }
  return found;
}

// components/NowPlayingScreen.tsx (the manual VTS boost) joins this list with its own fix: it is a
// UI file, so that change goes through ui-batch.
const PATHS = [
  { file: 'contexts/AudioContext.tsx', start: 'const triggerChapterAutoBoost = useCallback(', end: 'const triggerChapterAutoBoostRef' },
];

for (const p of PATHS) {
  test(`${p.file}: every recipient row it builds carries customKey and customValue`, () => {
    const code = region(p.file, p.start, p.end);
    for (const obj of objectsWithAddress(code)) {
      assert.match(obj, /customKey/, `${p.file} builds a recipient without customKey — a shared node cannot tell whose account to credit:\n${obj}`);
      assert.match(obj, /customValue/, `${p.file} builds a recipient without customValue:\n${obj}`);
    }
  });

  test(`${p.file}: recipients merge by destination, never by name`, () => {
    const code = region(p.file, p.start, p.end);
    assert.doesNotMatch(code, /\.name\s*\|\|\s*''\)\.toLowerCase\(\)/, `${p.file} keys a merge on the recipient name — use mergeSameDestination`);
    assert.match(code, /blendVtsSplits|mergeSameDestination/, `${p.file} must build its rows with lib/lightning/vts-splits.ts`);
  });
}
