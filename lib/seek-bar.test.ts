// Run: npm run test:one -- lib/seek-bar.test.ts
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { formatSeekTime, placeForKey } from '../hooks/useSeekBar';

test('the arrows move 5 s and stop at the ends', () => {
  assert.equal(placeForKey('ArrowRight', 60, 180), 65);
  assert.equal(placeForKey('ArrowUp', 60, 180), 65);
  assert.equal(placeForKey('ArrowLeft', 60, 180), 55);
  assert.equal(placeForKey('ArrowDown', 60, 180), 55);
  assert.equal(placeForKey('ArrowLeft', 2, 180), 0);
  assert.equal(placeForKey('ArrowRight', 178, 180), 180);
  assert.equal(placeForKey('Home', 60, 180), 0);
  assert.equal(placeForKey('End', 60, 180), 180);
  assert.equal(placeForKey('PageUp', 60, 180), 78);
  assert.equal(placeForKey('PageDown', 10, 180), 0);
});

test('every other key stays free', () => {
  for (const key of ['Tab', ' ', 'Enter', 'Escape', 'a']) assert.equal(placeForKey(key, 60, 180), null);
});

test('the spoken time', () => {
  assert.equal(formatSeekTime(80), '1:20');
  assert.equal(formatSeekTime(3725), '1:02:05');
  assert.equal(formatSeekTime(NaN), '0:00');
});

const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? files(join(dir, e.name)) : /\.tsx$/.test(e.name) ? [join(dir, e.name)] : []);
const sources = ['app', 'components'].flatMap((d) => files(join(process.cwd(), d))).map((f) => ({ f, src: readFileSync(f, 'utf8') }));

test('no layout stops the zoom', () => {
  for (const { f, src } of sources) assert.doesNotMatch(src, /maximumScale|userScalable/, f);
});

test('no white text on the teal', () => {
  for (const { f, src } of sources) {
    // One string at a time: `active ? 'bg-teal text-gray-900' : 'bg-gray text-white'` is right.
    for (const [text] of src.matchAll(/'[^'\n]*'|"[^"\n]*"/g)) {
      if (/(?<![\w:/-])bg-(stablekraft-teal|teal-\d00)(?![\w/])/.test(text)) assert.doesNotMatch(text, /(?<![\w:-])text-white\b/, f);
    }
  }
});
