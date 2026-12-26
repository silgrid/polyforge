// carries: packages/ui/src/kit/image-attachments.ts
// The chat's smaller copy of a large image (shrinkImage), run in a real browser: the pictures are drawn there, so the
// decoding, the scaling and the encoding are the browser's own.
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import { buildSync } from 'esbuild';
import { tiledPng } from './image-zoom-fixture.ts';

const bundle = buildSync({
  bundle: true, write: false, format: 'iife', globalName: 'attachments',
  entryPoints: [resolve(process.cwd(), '../../packages/ui/src/kit/image-attachments.ts')],
}).outputFiles[0].text;
type PreparedImage = { mimeType: string; data: string; size: number; name: string };
type Attachments = { shrinkImage(file: File): Promise<PreparedImage> };
type Input = { name: string; type: string; bytes: Buffer };

test.beforeEach(async ({ page }) => {
  await page.setContent('<main></main>');
  await page.addScriptTag({ content: bundle });
});

/** What the page makes of a file: the prepared image, its own size, and its colour at the middle of each edge; or why not. */
async function shrink(page: Page, { name, type, bytes }: Input) {
  return page.evaluate(async ({ name, type, base64 }) => {
    const { shrinkImage } = (window as unknown as { attachments: Attachments }).attachments;
    const file = new File([Uint8Array.from(atob(base64), char => char.charCodeAt(0))], name, { type });
    let image: PreparedImage;
    try { image = await shrinkImage(file); } catch (failure) { return { error: (failure as Error).message }; }
    const sent = Uint8Array.from(atob(image.data), char => char.charCodeAt(0));
    const picture = await createImageBitmap(new Blob([sent], { type: image.mimeType }));
    const { width, height } = picture;
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const context = canvas.getContext('2d')!;
    context.drawImage(picture, 0, 0);
    const at = (x: number, y: number) => [...context.getImageData(Math.floor(x), Math.floor(y), 1, 1).data];
    return { image, bytes: sent.length, width, height, kept: image.data === base64,
      top: at(width / 2, 4), bottom: at(width / 2, height - 5), left: at(4, height / 2), right: at(width - 5, height / 2) };
  }, { name, type, base64: bytes.toString('base64') });
}

/** A picture drawn in the page: blue left half, red right half, `grain` noise over it (a photo's), or see-through. */
async function draw(page: Page, width: number, height: number, type: string, { grain = 0, clear = false, quality = 0.95 } = {}): Promise<Buffer> {
  return Buffer.from(await page.evaluate(({ width, height, type, grain, clear, quality }) => {
    const canvas = Object.assign(document.createElement('canvas'), { width, height });
    const context = canvas.getContext('2d')!;
    if (!clear) {
      context.fillStyle = 'rgb(20 40 220)';
      context.fillRect(0, 0, width / 2, height);
      context.fillStyle = 'rgb(220 40 20)';
      context.fillRect(width / 2, 0, width / 2, height);
    }
    if (grain) {
      const pixels = context.getImageData(0, 0, width, height);
      let seed = 1;
      for (let index = 0; index < pixels.data.length; index++) {
        seed = seed * 48271 % 2147483647;
        pixels.data[index] += seed % grain;
      }
      context.putImageData(pixels, 0, 0);
    }
    return canvas.toDataURL(type, quality).split(',')[1];
  }, { width, height, type, grain, clear, quality }), 'base64');
}

/** The JPEG with an EXIF block that says it is to be shown turned a quarter clockwise, as a phone held upright writes. */
function turned(jpeg: Buffer): Buffer {
  const exif = Buffer.from('457869660000' + '4d4d002a00000008' + '0001' + '011200030000000100060000' + '00000000', 'hex');
  const head = Buffer.from([0xff, 0xe1, 0, exif.length + 2]);
  return Buffer.concat([jpeg.subarray(0, 2), head, exif, jpeg.subarray(2)]);
}

const reddish = ([red, , blue]: number[]) => red > 150 && blue < 90;
const bluish = ([red, , blue]: number[]) => blue > 150 && red < 90;

test('a picture over 2048 × 2048 pixels in all comes down to that many as WebP, proportions kept', async ({ page }) => {
  const bytes = await draw(page, 4000, 2000, 'image/png', { grain: 24 });
  const result = await shrink(page, { name: '截图.png', type: 'image/png', bytes });
  expect(result).toMatchObject({ width: 2896, height: 1448, image: { mimeType: 'image/webp', name: '截图.png' } });
  expect(result.image!.size).toBe(result.bytes);
  expect(result.bytes!).toBeLessThan(bytes.length / 4);
  expect(bluish(result.left!) && reddish(result.right!)).toBe(true);
});

test('a phone\'s long screenshot keeps a width its text reads at', async ({ page }) => {
  const bytes = await draw(page, 1081, 7875, 'image/png', { grain: 24 });
  expect(await shrink(page, { name: '长截图.png', type: 'image/png', bytes }))
    .toMatchObject({ width: 759, height: 5528, image: { mimeType: 'image/webp' } });
});

test('a picture longer than a WebP can be is written as a JPEG', async ({ page }) => {
  const bytes = await draw(page, 100, 17000, 'image/png', { grain: 24 });
  expect(bytes.length).toBeGreaterThan(500 * 1024);
  expect(await shrink(page, { name: 'a.png', type: 'image/png', bytes }))
    .toMatchObject({ width: 100, height: 17000, image: { mimeType: 'image/jpeg' } });
});

test('a file over 500 KB is written again at its own size', async ({ page }) => {
  const bytes = await draw(page, 1200, 800, 'image/png', { grain: 24 });
  expect(bytes.length).toBeGreaterThan(500 * 1024);
  const result = await shrink(page, { name: 'a.png', type: 'image/png', bytes });
  expect(result).toMatchObject({ width: 1200, height: 800, image: { mimeType: 'image/webp' } });
  expect(result.bytes!).toBeLessThan(bytes.length);
});

test('a small picture goes as it is', async ({ page }) => {
  const bytes = await draw(page, 800, 600, 'image/jpeg');
  expect(await shrink(page, { name: '', type: 'image/jpeg', bytes }))
    .toMatchObject({ kept: true, image: { mimeType: 'image/jpeg', size: bytes.length, name: '粘贴的图片' } });
});

test('a picture whose smaller copy would be the larger file goes as it is', async ({ page }) => {
  // Written once at a low quality already: at the copy's own, its grain takes more even scaled down.
  const bytes = await draw(page, 3000, 1500, 'image/jpeg', { grain: 90, quality: 0.2 });
  expect(await shrink(page, { name: 'a.jpg', type: 'image/jpeg', bytes }))
    .toMatchObject({ kept: true, width: 3000, image: { mimeType: 'image/jpeg', size: bytes.length } });
});

test('without WebP the copy is a JPEG, white where the picture is see-through', async ({ page }) => {
  // As Safari answers a type it cannot write: a PNG.
  await page.evaluate(() => {
    const write = HTMLCanvasElement.prototype.toBlob;
    HTMLCanvasElement.prototype.toBlob = function (done, type, quality) {
      write.call(this, done, type === 'image/webp' ? 'image/png' : type, quality);
    };
  });
  const picture = await shrink(page, { name: 'a.png', type: 'image/png', bytes: await draw(page, 3000, 1500, 'image/png', { grain: 24 }) });
  expect(picture).toMatchObject({ width: 2896, height: 1448, image: { mimeType: 'image/jpeg' } });
  // Nearly transparent grain: a large PNG that a JPEG without a white ground would turn black.
  const clear = await shrink(page, { name: 'b.png', type: 'image/png', bytes: await draw(page, 3000, 1500, 'image/png', { grain: 6, clear: true }) });
  expect(clear.image!.mimeType).toBe('image/jpeg');
  for (const channel of clear.top!.slice(0, 3)) expect(channel).toBeGreaterThan(235);
});

test('a GIF is never written again, whatever its size', async ({ page }) => {
  // One 1 × 1 frame, then a comment block over and over up to 600 KB.
  const gif = Buffer.from('R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7', 'base64');
  const comment = Buffer.concat([Buffer.from([0x21, 0xfe, 255]), Buffer.alloc(255, 65), Buffer.from([0])]);
  const bytes = Buffer.concat([gif.subarray(0, -1), ...Array.from({ length: 2400 }, () => comment), gif.subarray(-1)]);
  expect(bytes.length).toBeGreaterThan(500 * 1024);
  expect(await shrink(page, { name: 'a.gif', type: 'image/gif', bytes }))
    .toMatchObject({ kept: true, image: { mimeType: 'image/gif', size: bytes.length } });
});

test('a photo a phone took upright stays upright', async ({ page }) => {
  const bytes = turned(await draw(page, 3000, 1500, 'image/jpeg', { grain: 24 }));
  const result = await shrink(page, { name: 'photo.jpg', type: 'image/jpeg', bytes });
  expect(result).toMatchObject({ width: 1448, height: 2896, image: { mimeType: 'image/webp' } });
  // Turned a quarter clockwise, the left half is the top one.
  expect(bluish(result.top!) && reddish(result.bottom!)).toBe(true);
});

test('what the browser cannot open says why, and an SVG file is not taken', async ({ page }) => {
  const broken = Buffer.concat([tiledPng(20, 20).subarray(0, 40), Buffer.alloc(40)]);
  const heic = Buffer.from('000000186674797068656963000000006d69663168656963', 'hex');
  const reason = (name: string) => ({ error: `浏览器打不开「${name}」：文件已损坏，或格式不支持。请换成 PNG 或 JPEG。` });
  expect(await shrink(page, { name: 'broken.png', type: 'image/png', bytes: broken })).toEqual(reason('broken.png'));
  expect(await shrink(page, { name: 'IMG_1.HEIC', type: 'image/heic', bytes: heic })).toEqual(reason('IMG_1.HEIC'));
  expect(await shrink(page, { name: 'a.svg', type: 'image/svg+xml',
    bytes: Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>') }))
    .toEqual({ error: '图片无效，请选择 PNG、JPEG、GIF 或 WebP。' });
});
