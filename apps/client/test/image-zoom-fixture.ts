// The image zoom specs' pictures and moves (image-zoom.spec.ts, mobile-image-zoom.spec.ts, diagram-zoom.spec.ts,
// mobile-diagram-zoom.spec.ts): a real PNG of any size, tiled so a zoom or a pan shows, the session with a reply that
// shows images, the zoomed image's box, and how sharp an edge in it is on the screen.
import { crc32, deflateSync } from 'node:zlib';
import { expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';

/** A width × height RGB PNG of 200 px tiles in four shades, a dark line on each tile's edge. */
export function tiledPng(width: number, height: number): Buffer {
  const shades = [[214, 222, 236], [190, 205, 228], [232, 220, 200], [205, 228, 214]];
  const rows = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const row = y * (width * 3 + 1);
    for (let x = 0; x < width; x++) {
      const edge = x % 200 < 2 || y % 200 < 2;
      const [r, g, b] = edge ? [70, 76, 90] : shades[(Math.floor(x / 200) + Math.floor(y / 200) * 2) % 4];
      rows.set([r, g, b], row + 1 + x * 3);
    }
  }
  const chunk = (type: string, data: Buffer) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([length, body, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0))]);
}

/** The Pi session's history: one prompt and `reply`; its directory's files from `files` (path → bytes). */
export async function routeReply(page: Page, reply: string, files: Record<string, Buffer> = {}) {
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages: [{ role: 'user', content: '画一张图' }, { role: 'assistant', content: reply }], entryIds: ['u', 'a'], hasMore: false,
  } } }));
  await page.route(/\/api\/sessions\/seed-pi\/file-download\?/, route => {
    const path = new URL(route.request().url()).searchParams.get('path') ?? '';
    const bytes = files[path];
    if (!bytes) return route.fulfill({ status: 404, json: { error: 'Not found.' } });
    // As workstation/service/files.ts answers: bytes, not an image type.
    return route.fulfill({ status: 200, body: bytes, headers: {
      'content-type': 'application/octet-stream', 'content-disposition': `attachment; filename="${path.split('/').at(-1)}"`,
    } });
  });
}

/** The zoom's image box once it has loaded. */
export async function imageBox(dialog: Locator) {
  const image = dialog.locator('.image-zoom-image');
  await expect(image).not.toHaveAttribute('data-loading');
  const box = await image.boundingBox();
  expect(box).not.toBeNull();
  return box!;
}

/** Where `point` falls in `box`, as fractions of its width and height. */
export const fraction = (box: { x: number; y: number; width: number; height: number }, point: { x: number; y: number }) =>
  ({ x: (point.x - box.x) / box.width, y: (point.y - box.y) / box.height });

/**
 * The edge across the screen row at `at` (24 px either side): the contrast between its two sides (0–255) and how many
 * screen pixels it takes to change from one to the other. A vector picture drawn again at the zoom changes within one
 * or two; a bitmap blown up blurs it over about as many as it is enlarged.
 */
export async function edgeRamp(page: Page, at: { x: number; y: number }) {
  const shot = await page.screenshot({ clip: { x: Math.round(at.x) - 24, y: Math.round(at.y), width: 48, height: 1 } });
  return page.evaluate(async source => {
    const image = new Image();
    image.src = `data:image/png;base64,${source}`;
    await image.decode();
    const canvas = document.createElement('canvas');
    [canvas.width, canvas.height] = [image.width, image.height];
    const context = canvas.getContext('2d')!;
    context.drawImage(image, 0, 0);
    const { data } = context.getImageData(0, 0, image.width, 1);
    const light = Array.from({ length: image.width }, (_, x) => (data[x * 4] + data[x * 4 + 1] + data[x * 4 + 2]) / 3);
    const [low, high] = [Math.min(...light), Math.max(...light)];
    const margin = (high - low) * 0.1;
    return { contrast: high - low, ramp: light.filter(value => value > low + margin && value < high - margin).length };
  }, shot.toString('base64'));
}
