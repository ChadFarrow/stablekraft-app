/**
 * A camera and a picture that hold a QR code, for a browser test (scripts/e2e-bunker-scan.mjs).
 * Chrome plays a clip as its camera: --use-file-for-fake-video-capture. The code is drawn as a web
 * bunker draws it (256 px style, margin 2, level M), turned a little and out of focus, on a dark page.
 */
import { writeFileSync } from 'node:fs';
import { crc32, deflateSync } from 'node:zlib';
import { encodeQR } from 'qr';

/** One frame, gray: the code `size` px wide, turned `turn` radians, out of focus. */
function frame(w, h, text, size, turn) {
  const bits = encodeQR(text, 'raw', { ecc: 'medium', border: 2 });
  const at = (v) => Math.floor(v * bits.length);
  const sharp = new Float32Array(w * h).fill(24);
  const [c, s] = [Math.cos(turn), Math.sin(turn)];
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const [dx, dy] = [x - w / 2, y - h / 2];
      const [u, v] = [(c * dx + s * dy) / size + 0.5, (-s * dx + c * dy) / size + 0.5];
      if (u >= 0 && u < 1 && v >= 0 && v < 1) sharp[y * w + x] = bits[at(v)][at(u)] ? 0 : 255;
    }
  }
  const out = Buffer.alloc(w * h, 40);
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      let sum = 0;
      for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) sum += sharp[(y + j) * w + x + i];
      out[y * w + x] = 25 + (sum / 9) * 0.8;
    }
  }
  return out;
}

/** The clip that Chrome plays as its camera (YUV4MPEG2, no color). */
export function cameraClip(path, text) {
  const [w, h] = [1280, 720];
  const color = Buffer.alloc((w * h) / 2, 128);
  const parts = [Buffer.from(`YUV4MPEG2 W${w} H${h} F10:1 Ip A1:1 C420jpeg\n`)];
  for (const turn of [0.06, 0.075]) parts.push(Buffer.from('FRAME\n'), frame(w, h, text, 380, turn), color);
  writeFileSync(path, Buffer.concat(parts));
  return path;
}

/** A gray PNG for the picture chooser: a phone screenshot with the code in it. */
export function picturePng(path, text) {
  const [w, h] = [600, 1000];
  const gray = frame(w, h, text, 400, 0);
  const rows = Buffer.alloc((w + 1) * h);
  for (let y = 0; y < h; y++) gray.copy(rows, y * (w + 1) + 1, y * w, (y + 1) * w);
  const chunk = (type, data) => {
    const body = Buffer.concat([Buffer.from(type), data]);
    const [len, crc] = [Buffer.alloc(4), Buffer.alloc(4)];
    len.writeUInt32BE(data.length);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w, 0);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  writeFileSync(path, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', head), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
  return path;
}
