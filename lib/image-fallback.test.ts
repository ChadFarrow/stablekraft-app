/**
 * The image fallback of every cover, and the rules that keep a dead cover from being asked for
 * without end, and a playing song from loading its images again (docs/pwa-and-data-saver.md).
 *
 *   npm run test:one -- lib/image-fallback.test.ts
 */
import { test } from 'node:test';
import type { SyntheticEvent } from 'react';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { getPlaceholderImageUrl } from './cdn-utils';
import { showNextImage, showPlaceholder } from './image-fallback';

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

test('a new address starts again', () => {
  const img = nextImg('/_next/image?url=dead');
  const target = { currentTarget: img } as unknown as SyntheticEvent<HTMLImageElement>;
  showPlaceholder.medium(target);
  assert.equal(img.attrs.src, getPlaceholderImageUrl('medium'));
  img.attrs.src = '/_next/image?url=other'; // React writes the next cover
  img.attrs.srcset = '/_next/image?url=other 1x';
  showPlaceholder.medium(target);
  assert.deepEqual(img.attrs, { src: getPlaceholderImageUrl('medium') });
});

/** The opening tag of each <Image> and <ArtworkImage> of a file. */
function imageTags(src: string): string[] {
  return [...src.matchAll(/<(?:ArtworkImage|Image)\s/g)].map(({ index }) => {
    let depth = 0;
    let end = index;
    while (!(src[end] === '>' && depth === 0)) {
      if (src[end] === '{') depth++;
      if (src[end] === '}') depth--;
      end++;
    }
    return src.slice(index, end);
  });
}

test('no next/image has an inline handler, and no handler sets a src by itself', () => {
  const root = join(__dirname, '..');
  const files = ['app', 'components'].flatMap((dir) =>
    (readdirSync(join(root, dir), { recursive: true }) as string[]).filter((f) => f.endsWith('.tsx')).map((f) => join(dir, f)),
  ).filter((f) => !['components/CDNImage.tsx', 'components/FeedManager.tsx'].includes(f)); // no page renders these two
  let withHandler = 0;
  for (const file of files) {
    const src = readFileSync(join(root, file), 'utf8');
    for (const tag of imageTags(src)) {
      if (/\son(Error|Load)=/.test(tag)) withHandler++;
      assert.ok(!/\son(Error|Load)=\{\s*(async\s*)?(\(|function|\w+\s*=>)/.test(tag), `${file}: next/image sets the src again when onError changes`);
    }
    assert.ok(!/\b(target|currentTarget|img)\.src = /.test(src), `${file}: use showNextImage or showPlaceholder (lib/image-fallback.ts): the srcset must go too`);
  }
  assert.ok(withHandler >= 25, `the scan found only ${withHandler}`);
});

test('the album page reads no playback clock', () => {
  const src = readFileSync(join(__dirname, '..', 'app/album/[id]/AlbumDetailClient.tsx'), 'utf8');
  assert.doesNotMatch(src, /useAudioTime(?!\(\) here)/, 'the clock renders its reader about 4 times a second');
});
