// The host page's QR code as a PNG (same encoder and options as desktop/src/renderer/settings/qr.ts: uqr, ECC M,
// two-module quiet zone), for feeding the app's ZXing decoder on a device without a camera (Redroid).
//   node e2e/qr-png.mjs <out.png>   (the text is read from stdin, so a ticket never appears in a process list)
import { writeFileSync, readFileSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(fileURLToPath(new URL('../../desktop/package.json', import.meta.url)));
const { encode } = await import(require.resolve('uqr'));
const text = readFileSync(0, 'utf8').trim();
const { size, data } = encode(text, { ecc: 'M', border: 2 });
const scale = 10, margin = 40, width = size * scale + 2 * margin;
const raw = Buffer.alloc((width + 1) * width, 255);
for (let y = 0; y < width; y++) {
  raw[y * (width + 1)] = 0; // filter: none
  for (let x = 0; x < width; x++) {
    const mx = Math.floor((x - margin) / scale), my = Math.floor((y - margin) / scale);
    if (mx >= 0 && my >= 0 && mx < size && my < size && data[my][mx]) raw[y * (width + 1) + 1 + x] = 0;
  }
}
const chunk = (type, body) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(body.length);
  const tb = Buffer.concat([Buffer.from(type, 'ascii'), body]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(tb) >>> 0);
  return Buffer.concat([len, tb, crc]);
};
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(width, 4); ihdr[8] = 8; ihdr[9] = 0; // 8-bit greyscale
writeFileSync(process.argv[2], Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
]));
