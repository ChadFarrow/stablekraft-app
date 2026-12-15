import { NextResponse } from 'next/server';

/**
 * Response hardening for routes that hand back a body this app did not write:
 * a feed fetched for the caller (`/api/fetch-rss`, `/api/podcastindex`), an
 * image or an audio file passed through a proxy (`/api/proxy-image`,
 * `/api/proxy-audio`), and the SVG built from query text
 * (`/api/placeholder-image`).
 *
 * Those bodies are served from this origin. Whatever is in them, a browser
 * that opens one of these URLs as a page must never treat the body as a page
 * of this site. Three independent controls make that hold, so no one of them
 * is load-bearing alone:
 *
 *  1. The Content-Type is one this module chose, never the upstream string.
 *     A feed goes out as `text/plain`; a proxied image or audio file goes out
 *     as one type from a fixed list (`safeImageContentType`,
 *     `safeAudioContentType`). An upstream header can carry two types joined
 *     by a comma, and a browser uses the LAST one — so echoing a header that
 *     merely starts with `image/` or `audio/` is not a check.
 *  2. `Content-Security-Policy: sandbox; default-src 'none'`. A response
 *     rendered as a document anyway gets an opaque origin, runs no script and
 *     loads nothing. An `<img>`, `<audio>` or `fetch()` ignores the header, so
 *     it changes nothing for the app itself (Next sends the same sandbox on its
 *     own `/_next/image` answers).
 *  3. `X-Content-Type-Options: nosniff`, set here even though next.config.js
 *     sends it for every path: a route test that calls `GET()` directly never
 *     sees config headers, and a route must not depend on a file it cannot see.
 *
 * Feeds also get `Content-Disposition: attachment`: a navigation downloads the
 * text instead of showing it. The media proxies do not, so "open image in new
 * tab" still shows the image.
 */

export const SANDBOX_CSP = "sandbox; default-src 'none'";

/** CSP sandbox + nosniff. For media: an `<img>` or `<audio>` ignores both. */
export function applyMediaSafetyHeaders(headers: Headers): Headers {
  headers.set('Content-Security-Policy', SANDBOX_CSP);
  headers.set('X-Content-Type-Options', 'nosniff');
  return headers;
}

/** Media safety plus `Content-Disposition: attachment`. For fetched text (feeds). */
export function applyDownloadSafetyHeaders(headers: Headers): Headers {
  applyMediaSafetyHeaders(headers);
  headers.set('Content-Disposition', 'attachment');
  return headers;
}

/** Put the media safety headers on any response (success, placeholder, JSON error). */
export function withMediaSafety<T extends Response>(response: T): T {
  applyMediaSafetyHeaders(response.headers);
  return response;
}

/** Put the download safety headers on any response (success, cache hit, JSON error). */
export function withDownloadSafety<T extends Response>(response: T): T {
  applyDownloadSafetyHeaders(response.headers);
  return response;
}

/**
 * A fetched text body (a feed) as `text/plain; charset=utf-8` with the
 * download safety headers. Every caller reads it with `.text()` and parses the
 * string itself, so the type changes nothing for them. `charset=utf-8` is true:
 * the body was decoded to a string before it got here, and Next re-encodes it
 * as UTF-8. The safety headers are set last, so `init.headers` cannot undo them.
 */
export function plainTextDownload(
  body: string,
  init: { status?: number; headers?: Record<string, string> } = {}
): NextResponse {
  const headers = new Headers(init.headers);
  headers.set('Content-Type', 'text/plain; charset=utf-8');
  applyDownloadSafetyHeaders(headers);
  return new NextResponse(body, { status: init.status ?? 200, headers });
}

// ---------------------------------------------------------------------------
// Content-Type of a proxied body
// ---------------------------------------------------------------------------

const TOKEN = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;

/**
 * The essences of a declared Content-Type, lowercased, parameters dropped.
 * A header can hold several types joined by commas (a server that sends the
 * header twice, or one built to do it); each one is returned. `null` when any
 * part is not a plain `type/subtype` token — the caller then refuses, because
 * it cannot tell what a browser would make of it.
 */
export function declaredEssences(declared: string | null | undefined): string[] | null {
  if (declared == null) return [];
  const parts = declared.split(',').map(p => p.split(';')[0].trim().toLowerCase());
  if (parts.length === 1 && parts[0] === '') return [];
  for (const p of parts) {
    if (!TOKEN.test(p)) return null;
  }
  return parts;
}

/** The raster image types the image proxy may answer with, by declared essence. */
const IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/jpeg': 'image/jpeg',
  'image/jpg': 'image/jpeg',
  'image/pjpeg': 'image/jpeg',
  'image/png': 'image/png',
  'image/x-png': 'image/png',
  'image/apng': 'image/apng',
  'image/gif': 'image/gif',
  'image/webp': 'image/webp',
  'image/avif': 'image/avif',
  'image/heic': 'image/heic',
  'image/heif': 'image/heif',
  'image/tiff': 'image/tiff',
  'image/bmp': 'image/bmp',
  'image/x-ms-bmp': 'image/bmp',
  'image/x-icon': 'image/x-icon',
  'image/vnd.microsoft.icon': 'image/x-icon',
  'image/jxl': 'image/jxl',
};

/** The list's type for a declared header, or null. Every part of a comma list must be on the list. */
export function declaredImageType(declared: string | null | undefined): string | null {
  const essences = declaredEssences(declared);
  if (!essences || essences.length === 0) return null;
  const mapped = essences.map(e => IMAGE_TYPES[e]);
  if (mapped.some(t => !t)) return null;
  return mapped[mapped.length - 1];
}

function ascii(bytes: Uint8Array, start: number, end: number): string {
  let s = '';
  for (let i = start; i < end && i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
  return s;
}

const FTYP_BRANDS: Readonly<Record<string, string>> = {
  avif: 'image/avif',
  avis: 'image/avif',
  heic: 'image/heic',
  heix: 'image/heic',
  heim: 'image/heic',
  heis: 'image/heic',
  hevc: 'image/heic',
  hevx: 'image/heic',
  mif1: 'image/heif',
  msf1: 'image/heif',
};

/** The image type the bytes themselves say, for the formats with a fixed signature. */
export function sniffImageType(bytes: Uint8Array): string | null {
  const b = bytes;
  if (b.length < 4) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b[0] === 0x89 && ascii(b, 1, 4) === 'PNG' && b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) {
    return 'image/png';
  }
  const gif = ascii(b, 0, 6);
  if (gif === 'GIF87a' || gif === 'GIF89a') return 'image/gif';
  if (ascii(b, 0, 4) === 'RIFF' && ascii(b, 8, 12) === 'WEBP') return 'image/webp';
  if (ascii(b, 4, 8) === 'ftyp') return FTYP_BRANDS[ascii(b, 8, 12)] ?? null;
  if ((b[0] === 0x49 && b[1] === 0x49 && b[2] === 0x2a && b[3] === 0x00) ||
      (b[0] === 0x4d && b[1] === 0x4d && b[2] === 0x00 && b[3] === 0x2a)) {
    return 'image/tiff';
  }
  if (b[0] === 0x00 && b[1] === 0x00 && b[2] === 0x01 && b[3] === 0x00) return 'image/x-icon';
  if (b[0] === 0xff && b[1] === 0x0a) return 'image/jxl';
  return null;
}

/** True when the body starts (after a BOM and white space) with `<`: markup, never a raster image. */
export function looksLikeMarkup(bytes: Uint8Array): boolean {
  let i = 0;
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) i = 3;
  while (i < bytes.length && (bytes[i] === 0x20 || bytes[i] === 0x09 || bytes[i] === 0x0a || bytes[i] === 0x0d)) i++;
  return bytes[i] === 0x3c;
}

/**
 * The Content-Type the image proxy answers with, or null for "not an image:
 * send the placeholder". The bytes decide first; a body with no known
 * signature passes only when the server declared a type on the list (formats
 * with no signature here) and the body is not markup.
 */
export function safeImageContentType(bytes: Uint8Array, declared: string | null | undefined): string | null {
  const sniffed = sniffImageType(bytes);
  if (sniffed) return sniffed;
  if (looksLikeMarkup(bytes)) return null;
  return declaredImageType(declared);
}

const OTHER_MEDIA = new Set(['application/octet-stream', 'application/ogg']);

/**
 * The Content-Type the audio proxy answers with, or null for "refuse (415)".
 *
 * The body streams straight through, so it cannot be sniffed: the declared
 * type is the only input. The accepted set is the one this route always had —
 * any `audio/`, `video/` or `binary/` type, `application/octet-stream`,
 * `application/ogg`, and no header at all (sent as `audio/mpeg`) — minus any
 * type a browser would open as markup (`+xml`, `html`, `svg`). The answer is
 * one bare essence with no parameters, never the upstream string.
 */
export function safeAudioContentType(declared: string | null | undefined): string | null {
  const essences = declaredEssences(declared);
  if (!essences) return null;
  if (essences.length === 0) return 'audio/mpeg';
  for (const e of essences) {
    if (/xml|html|svg/.test(e)) return null;
    if (!/^(audio|video|binary)\//.test(e) && !OTHER_MEDIA.has(e)) return null;
  }
  return essences[essences.length - 1];
}
