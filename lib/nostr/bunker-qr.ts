'use client';

/**
 * Reads a QR code from the camera or from a picture, in this page. Nothing here sends, stores or
 * logs a pixel or a decoded text. From Boost Me Bitch, lib/nostr/bunker-qr.ts.
 *
 * `qr` (paulmillr/qr, no dependencies, exact pin) because Safari has no `BarcodeDetector`. One
 * reader on every browser, so a test in Chrome runs the code that an iPhone runs. It is plain
 * JavaScript: no eval, no worker, no WebAssembly, so the CSP needs nothing for it.
 */

type Decode = typeof import('qr/decode.js')['decodeQR'];

/** Loaded when the camera opens, never with the sign-in dialog. */
export const loadQrReader = (): Promise<Decode> => import('qr/decode.js').then((m) => m.decodeQR);

/** The largest side read from a picture. A phone photo has 12 megapixels, and iOS refuses a canvas over 16. */
const MAX_PICTURE_SIDE = 2400;

function read(
  decode: Decode,
  canvas: HTMLCanvasElement,
  source: CanvasImageSource,
  from: { x: number; y: number; w: number; h: number },
  to: { w: number; h: number },
  opts?: Parameters<Decode>[1],
): string | null {
  // Set only on a change: setting a canvas size clears and reallocates it.
  if (canvas.width !== to.w) canvas.width = to.w;
  if (canvas.height !== to.h) canvas.height = to.h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.drawImage(source, from.x, from.y, from.w, from.h, 0, 0, to.w, to.h);
  try {
    return decode(ctx.getImageData(0, 0, to.w, to.h), opts);
  } catch {
    return null; // The reader throws when a picture holds no code
  }
}

/**
 * The code in the middle square of the present video frame (the part that the dialog shows), or null.
 * Full resolution: at arm's length a code has only some three camera pixels for each module.
 */
export function readQrFromVideo(decode: Decode, canvas: HTMLCanvasElement, video: HTMLVideoElement): string | null {
  const { videoWidth: w, videoHeight: h } = video;
  const side = Math.min(w, h);
  if (!side) return null;
  return read(decode, canvas, video, { x: (w - side) / 2, y: (h - side) / 2, w: side, h: side }, { w: side, h: side });
}

/** The code in a picture that the user chose, or null when it holds none or is no picture. */
export async function readQrFromPicture(decode: Decode, file: Blob): Promise<string | null> {
  const bitmap = await createImageBitmap(file).catch(() => null);
  if (!bitmap) return null;
  try {
    const { width: w, height: h } = bitmap;
    const scale = Math.min(1, MAX_PICTURE_SIDE / Math.max(w, h));
    const to = { w: Math.max(1, Math.round(w * scale)), h: Math.max(1, Math.round(h * scale)) };
    // One picture, not ten a second: let the reader try everything it has.
    return read(decode, document.createElement('canvas'), bitmap, { x: 0, y: 0, w, h }, to, { effort: Infinity, timeLimit: 2000 });
  } finally {
    bitmap.close();
  }
}
