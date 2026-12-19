/**
 * The image fallback of the album page, and the two rules that keep a playing song from loading
 * its images again (docs/pwa-and-data-saver.md).
 *
 *   npm run test:one -- lib/image-fallback.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { showNextImage } from './image-fallback';

/** An <img> as next/image renders it; `src` reads back absolute, as in a browser. */
function nextImg(src: string) {
  const attrs: Record<string, string> = { src, srcset: `${src} 1x, ${src} 2x` };
  return {
    attrs,
    getAttribute: (n: string) => attrs[n] ?? null,
    removeAttribute: (n: string) => { delete attrs[n]; },
    get src() { return new URL(attrs.src, 'https://stablekraft.app').href; },
    set src(v: string) { attrs.src = v; },
  };
}

test('a dead track image gives way to the album art, then the placeholder, then nothing', () => {
  const img = nextImg('/_next/image?url=dead');
  const candidates = ['/api/proxy-image?url=cover', '/placeholder.png'];
  const shown: string[] = [];
  for (let i = 0; i < 5; i++) {
    showNextImage(img, candidates);
    shown.push(img.attrs.src);
  }
  assert.deepEqual(shown, [candidates[0], candidates[1], candidates[1], candidates[1], candidates[1]]);
});

test('the srcset goes, or the browser keeps the dead image', () => {
  const img = nextImg('/_next/image?url=dead');
  showNextImage(img, ['/placeholder.png']);
  assert.equal('srcset' in img.attrs, false);
});

test('an image that already shows the last candidate is not set again', () => {
  const img = nextImg('/placeholder.png');
  let sets = 0;
  Object.defineProperty(img, 'src', { set: () => { sets++; } });
  // With no cover, the album art is the placeholder itself.
  showNextImage(img, ['/placeholder.png', '/placeholder.png']);
  assert.equal(sets, 0);
});

test('the album page reads no playback clock and gives no image an inline handler', () => {
  const src = readFileSync(join(__dirname, '..', 'app/album/[id]/AlbumDetailClient.tsx'), 'utf8');
  assert.doesNotMatch(src, /useAudioTime(?!\(\) here)/, 'the clock renders its reader about 4 times a second');
  assert.ok((src.match(/<ArtworkImage/g) || []).length >= 4);
  assert.doesNotMatch(src, /on(Error|Load)=\{\s*(async\s*)?(\(|function|\w+\s*=>)/, 'next/image sets the src again when onError changes');
});
