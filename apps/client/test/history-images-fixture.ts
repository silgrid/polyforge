// The history images specs' session (history-images.spec.ts, mobile-history-images.spec.ts): Pi 历史 as a host keeps
// it with pictures — a prompt whose image is kept, a read whose result holds a picture, a row an older host wrote with
// only the marker, and one left out over the limit. The bytes live in the fixture host (fixture.mjs historyImages).
import { createHash } from 'node:crypto';
import type { APIRequestContext, Page } from '@playwright/test';
import { tiledPng } from './image-zoom-fixture.ts';

export const sentPhoto = tiledPng(800, 500);
export const toolShot = tiledPng(600, 400);
const sha = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const reference = (bytes: Buffer, width: number, height: number) =>
  ({ type: 'image', sha256: sha(bytes), mimeType: 'image/png', size: bytes.length, width, height });
const toolKey = 'c0ffee00-0000-4000-8000-0000000000a1';

/** Resets the fixture host with both pictures kept for seed-pi. */
export async function resetWithImages(request: APIRequestContext) {
  const historyImages = [sentPhoto, toolShot].map(bytes => ({ session: 'seed-pi', mimeType: 'image/png', data: bytes.toString('base64') }));
  const response = await request.post('/__fixture/reset', { data: { historyImages } });
  if (!response.ok()) throw new Error('fixture reset failed');
}

/** Pi 历史's history page as the host answers it once the pictures are kept. */
export async function routeImageHistory(page: Page) {
  const messages = [
    { role: 'user', content: [{ type: 'text', text: '旧主机记下的图' }, { type: 'image' }] },
    { role: 'assistant', content: [{ type: 'text', text: '旧图只剩占位。' }] },
    { role: 'user', content: [{ type: 'text', text: '看这张图' }, reference(sentPhoto, 800, 500), { type: 'image', omitted: 'too-large' }] },
    { type: 'tool', toolKey, toolName: 'read', args: { path: 'shot.png' } },
    { type: 'tool', toolKey, toolName: 'read', args: { path: 'shot.png' }, ended: true, isError: false,
      output: 'Read image file [image/png]\n[图片]', images: [reference(toolShot, 600, 400)] },
    { role: 'assistant', content: [{ type: 'text', text: '截图里是四色方格。' }] },
  ];
  await page.route(/\/api\/sessions\/seed-pi(?:\/context)?\?/, route => route.fulfill({ json: { sessionId: 'seed-pi', context: {
    messages, entryIds: messages.map((_, index) => `row-${index}`), hasMore: false,
  } } }));
}
