// carries: apps/client/src/renderer/settings/workstation-settings-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readUpdateChannel, saveUpdateChannel } from '../src/renderer/settings/workstation-settings-client.ts';

const view = { channel: 'dev', image: 'rc', choices: ['release', 'rc', 'dev'] };

test('reads the host\'s update channel and writes the chosen one', async t => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push({ path, method: init.method, ...(init.body !== undefined && { body: JSON.parse(init.body as string) }) });
    return Response.json(view);
  });
  assert.deepEqual(await readUpdateChannel(), view);
  assert.deepEqual(await saveUpdateChannel('dev'), view);
  assert.deepEqual(calls, [{ path: '/api/settings/update-channel', method: 'GET' },
    { path: '/api/settings/update-channel', method: 'POST', body: { channel: 'dev' } }]);
});

test('a host without an image answers no choice; a malformed answer or a refusal is an error', async t => {
  let response = Response.json({ channel: null, image: null, choices: [] });
  t.mock.method(globalThis, 'fetch', async () => response);
  assert.deepEqual(await readUpdateChannel(), { channel: null, image: null, choices: [] });
  response = Response.json({ channel: 'dev', image: 'rc', choices: 'dev' });
  await assert.rejects(readUpdateChannel(), /无效的更新频道/);
  response = Response.json({ error: '此主机的镜像只支持 rc 频道。' }, { status: 409 });
  await assert.rejects(saveUpdateChannel('dev'), /只支持 rc/);
});
