// carries: packages/ui/src/kit/session-upload.ts packages/ui/src/kit/requests/page-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PageClient } from '@polyforge/ui/kit/requests';
import { readSessionRoute, uploadSessionFile } from '../src/kit/session-upload.ts';

test('a slow network has five minutes to carry a file, or a message with images', async t => {
  const limits: number[] = [];
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  t.mock.method(AbortSignal, 'timeout', (ms: number) => { limits.push(ms); return timeout(ms); });
  t.mock.method(globalThis, 'fetch', async () => Response.json({ path: '.polyforge-attachments/x' }));
  await uploadSessionFile('s', new File(['x'], 'a.pdf'));
  assert.deepEqual(limits, [300_000]);
  const calls: (number | undefined)[] = [];
  const client = new PageClient(async ({ timeoutMs }) => { calls.push(timeoutMs); return Response.json({ success: true }); });
  await client.command('s', { type: 'prompt', message: 'x', images: [{ type: 'image', mimeType: 'image/png', data: 'AA==' }] });
  await client.command('s', { type: 'prompt', message: 'x' });
  assert.deepEqual(calls, [300_000, 25_000]);
});

test('a file read answered with something that is not JSON says so', async t => {
  const answer = (status: number) => t.mock.method(globalThis, 'fetch', async () => new Response('<h1>proxy</h1>', { status }));
  const read = () => readSessionRoute('s', 'file-preview', 'a.txt', new AbortController().signal);
  answer(200);
  await assert.rejects(read, { message: '主机返回了无效的响应。' });
  answer(404);
  assert.deepEqual(await read(), { status: 404, ok: false, body: {} });
});
