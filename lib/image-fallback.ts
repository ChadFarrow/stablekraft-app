import type { SyntheticEvent } from 'react';
import { getPlaceholderImageUrl } from './cdn-utils';

/** The part of an <img> that the fallback uses (a plain object in the test). */
type FallbackImage = Pick<HTMLImageElement, 'getAttribute' | 'removeAttribute' | 'src'>;

/**
 * Shows the next of `candidates` in an image that failed to load, and stops after the last one.
 *
 * next/image gives the <img> a `srcset`, and the browser picks from that before `src`. A handler
 * that only sets `src` makes the browser load the same dead image again, which fails again: an
 * endless loop (2026-12-19: 319 requests in 12 s in Chrome for one dead track image). So the
 * `srcset` goes first. The position comes from the `src` attribute, as written here; the `src`
 * property is the absolute URL and never equals a relative candidate.
 *
 * True when it shows another image, false when none is left.
 */
export function showNextImage(img: FallbackImage, candidates: string[]): boolean {
  const urls = [...new Set(candidates)];
  const next = urls[urls.indexOf(img.getAttribute('src') ?? '') + 1];
  if (!next) return false;
  img.removeAttribute('srcset');
  img.src = next;
  return true;
}

const placeholder = (size: 'thumbnail' | 'medium' | 'large') => (e: SyntheticEvent<HTMLImageElement>) => {
  showNextImage(e.currentTarget, [getPlaceholderImageUrl(size)]);
};

/**
 * The `onError` of a cover: the placeholder of that size takes its place, once.
 *
 * Give it as it is, `onError={showPlaceholder.medium}`, never inside an inline function. next/image
 * puts `onError` in the dependencies of its ref callback and runs `img.src = img.src` each time that
 * changes: an inline handler is new at each render, so each render loads the image again
 * (docs/pwa-and-data-saver.md).
 */
export const showPlaceholder = {
  thumbnail: placeholder('thumbnail'),
  medium: placeholder('medium'),
  large: placeholder('large'),
};
