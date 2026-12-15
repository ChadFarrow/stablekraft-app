import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SANDBOX_CSP,
  declaredEssences,
  declaredImageType,
  sniffImageType,
  looksLikeMarkup,
  safeImageContentType,
  safeAudioContentType,
  plainTextDownload,
  withMediaSafety,
  withDownloadSafety,
} from './proxy-safe-response';

/**
 * The pure half of lib/proxy-safe-response.ts: which Content-Type a proxy may
 * answer with, and which headers every answer carries. The routes that use it
 * are driven end to end in proxy-safe-routes.test.ts.
 *
 *   npx tsx --test lib/proxy-safe-response.test.ts
 */

const bytes = (...xs: Array<number | string>) => {
  const out: number[] = [];
  for (const x of xs) {
    if (typeof x === 'number') out.push(x);
    else for (const c of x) out.push(c.charCodeAt(0));
  }
  return new Uint8Array(out);
};

const JPEG = bytes(0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 'JFIF', 0);
const PNG = bytes(0x89, 'PNG', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 'IHDR');
const GIF = bytes('GIF89a', 1, 0, 1, 0, 0, 0, 0);
const WEBP = bytes('RIFF', 0x24, 0, 0, 0, 'WEBPVP8 ');
const AVIF = bytes(0, 0, 0, 0x1c, 'ftypavif', 0, 0, 0, 0, 'avifmif1');
const HEIC = bytes(0, 0, 0, 0x18, 'ftypheic', 0, 0, 0, 0, 'mif1heic');
const MP4 = bytes(0, 0, 0, 0x18, 'ftypisom', 0, 0, 2, 0, 'isomiso2');
const TIFF = bytes(0x49, 0x49, 0x2a, 0, 8, 0, 0, 0, 0, 0);
const HTML = bytes('<!DOCTYPE html><html><body>x</body></html>');
const UNKNOWN = bytes(0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b);

test('declaredEssences: lowercased, parameters dropped, one entry per comma part', () => {
  assert.deepEqual(declaredEssences('Image/PNG; charset=binary'), ['image/png']);
  assert.deepEqual(declaredEssences('audio/mpeg, text/html'), ['audio/mpeg', 'text/html']);
  assert.deepEqual(declaredEssences(''), []);
  assert.deepEqual(declaredEssences(null), []);
  assert.equal(declaredEssences('image/png, '), null, 'an empty part is not a type');
  assert.equal(declaredEssences('not a type'), null);
  assert.equal(declaredEssences('audio/mpeg; foo="a,b"'), null, 'a comma inside a parameter is refused, not guessed');
});

test('declaredImageType: only types on the list, and every part of a comma list must be on it', () => {
  assert.equal(declaredImageType('image/png'), 'image/png');
  assert.equal(declaredImageType('image/jpg'), 'image/jpeg');
  assert.equal(declaredImageType('IMAGE/JPEG; q=1'), 'image/jpeg');
  assert.equal(declaredImageType('image/avif'), 'image/avif');
  assert.equal(declaredImageType('image/heic'), 'image/heic');
  assert.equal(declaredImageType('image/tiff'), 'image/tiff');
  assert.equal(declaredImageType('image/png, image/png'), 'image/png', 'a header sent twice still works');
  assert.equal(declaredImageType('image/png, text/html'), null);
  assert.equal(declaredImageType('image/svg+xml'), null);
  assert.equal(declaredImageType('image/foo+xml'), null);
  assert.equal(declaredImageType('text/html'), null);
  assert.equal(declaredImageType(''), null);
  assert.equal(declaredImageType(null), null);
});

test('sniffImageType: the signature formats', () => {
  assert.equal(sniffImageType(JPEG), 'image/jpeg');
  assert.equal(sniffImageType(PNG), 'image/png');
  assert.equal(sniffImageType(GIF), 'image/gif');
  assert.equal(sniffImageType(WEBP), 'image/webp');
  assert.equal(sniffImageType(AVIF), 'image/avif');
  assert.equal(sniffImageType(HEIC), 'image/heic');
  assert.equal(sniffImageType(TIFF), 'image/tiff');
  assert.equal(sniffImageType(MP4), null, 'an ftyp box of a video is not an image');
  assert.equal(sniffImageType(HTML), null);
  assert.equal(sniffImageType(UNKNOWN), null);
  assert.equal(sniffImageType(new Uint8Array(0)), null);
});

test('looksLikeMarkup: a leading < after a BOM or white space', () => {
  assert.equal(looksLikeMarkup(HTML), true);
  assert.equal(looksLikeMarkup(bytes(0xef, 0xbb, 0xbf, ' \n\t<?xml version="1.0"?>')), true);
  assert.equal(looksLikeMarkup(PNG), false);
  assert.equal(looksLikeMarkup(UNKNOWN), false);
  assert.equal(looksLikeMarkup(new Uint8Array(0)), false);
});

test('safeImageContentType: the bytes decide first, the declared type only for formats with no signature', () => {
  assert.equal(safeImageContentType(JPEG, 'image/png'), 'image/jpeg', 'the bytes win over the header');
  assert.equal(safeImageContentType(GIF, 'text/html'), 'image/gif', 'a real image behind a wrong header still loads');
  assert.equal(safeImageContentType(PNG, 'image/png, text/html'), 'image/png');
  assert.equal(safeImageContentType(UNKNOWN, 'image/avif'), 'image/avif', 'a declared type on the list passes');
  assert.equal(safeImageContentType(UNKNOWN, 'image/bmp'), 'image/bmp');
  assert.equal(safeImageContentType(HTML, 'image/png'), null, 'markup is never an image, whatever the header says');
  assert.equal(safeImageContentType(HTML, 'image/png, text/html'), null);
  assert.equal(safeImageContentType(UNKNOWN, 'image/png, text/html'), null);
  assert.equal(safeImageContentType(UNKNOWN, 'text/html'), null);
  assert.equal(safeImageContentType(UNKNOWN, null), null);
});

test('safeAudioContentType: the accepted set of the route, as one bare essence', () => {
  assert.equal(safeAudioContentType(null), 'audio/mpeg', 'no header was always sent as audio/mpeg');
  assert.equal(safeAudioContentType(''), 'audio/mpeg');
  assert.equal(safeAudioContentType('audio/mpeg'), 'audio/mpeg');
  assert.equal(safeAudioContentType('Audio/MPEG; charset=binary'), 'audio/mpeg', 'parameters dropped');
  assert.equal(safeAudioContentType('audio/x-m4a'), 'audio/x-m4a');
  assert.equal(safeAudioContentType('video/mp4; codecs="avc1.42E01E"'), 'video/mp4');
  assert.equal(safeAudioContentType('application/octet-stream'), 'application/octet-stream');
  assert.equal(safeAudioContentType('application/ogg'), 'application/ogg');
  assert.equal(safeAudioContentType('binary/octet-stream'), 'binary/octet-stream');
  assert.equal(safeAudioContentType('audio/mpeg, audio/mpeg'), 'audio/mpeg', 'a header sent twice still works');

  assert.equal(safeAudioContentType('audio/mpeg, text/html'), null);
  assert.equal(safeAudioContentType('audio/foo+xml'), null);
  assert.equal(safeAudioContentType('video/x-html'), null);
  assert.equal(safeAudioContentType('binary/svg'), null);
  assert.equal(safeAudioContentType('text/html'), null);
  assert.equal(safeAudioContentType('application/json'), null);
  assert.equal(safeAudioContentType('image/png'), null);
  assert.equal(safeAudioContentType('audio/mpeg; foo="a,b"'), null);
});

test('plainTextDownload: text/plain with all three safety headers, which init cannot undo', async () => {
  const res = plainTextDownload('<rss/>', {
    status: 201,
    headers: {
      'Content-Type': 'application/xml',
      'Content-Security-Policy': "default-src *",
      'Content-Disposition': 'inline',
      'X-Cache': 'MISS',
    },
  });
  assert.equal(res.status, 201);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('content-security-policy'), SANDBOX_CSP);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(res.headers.get('content-disposition'), 'attachment');
  assert.equal(res.headers.get('x-cache'), 'MISS');
  assert.equal(await res.text(), '<rss/>');
});

test('withMediaSafety / withDownloadSafety: added to any response, JSON errors included', () => {
  const media = withMediaSafety(Response.json({ error: 'x' }, { status: 415 }));
  assert.equal(media.headers.get('content-security-policy'), SANDBOX_CSP);
  assert.equal(media.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(media.headers.get('content-disposition'), null, 'an image opened in a tab still shows');

  const download = withDownloadSafety(Response.json({ error: 'x' }, { status: 500 }));
  assert.equal(download.headers.get('content-security-policy'), SANDBOX_CSP);
  assert.equal(download.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(download.headers.get('content-disposition'), 'attachment');
  assert.match(download.headers.get('content-type') ?? '', /application\/json/);
});
