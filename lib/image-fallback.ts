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
 */
export function showNextImage(img: FallbackImage, candidates: string[]): void {
  const urls = [...new Set(candidates)];
  const next = urls[urls.indexOf(img.getAttribute('src') ?? '') + 1];
  if (!next) return;
  img.removeAttribute('srcset');
  img.src = next;
}
