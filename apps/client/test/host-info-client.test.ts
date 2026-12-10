// carries: apps/client/src/renderer/settings/workstation-settings-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readHostInfo, saveHostInfo } from '../src/renderer/settings/workstation-settings-client.ts';

const view = { dev: true, channel: 'dev', choices: ['release', 'rc', 'dev'] };

test('reads the host\'s 开发版 and channel and writes a change', async t => {
  const calls: { path: string; method?: string; body?: unknown }[] = [];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    calls.push({ path, method: init.method, ...(init.body !== undefined && { body: JSON.parse(init.body as string) }) });
    return Response.json(view);
  });
  assert.deepEqual(await readHostInfo(), view);
  assert.deepEqual(await saveHostInfo({ channel: 'dev' }), view);
  assert.deepEqual(await saveHostInfo({ dev: true }), view);
  assert.deepEqual(calls, [{ path: '/api/settings/host-info', method: 'GET' },
    { path: '/api/settings/host-info', method: 'POST', body: { channel: 'dev' } },
    { path: '/api/settings/host-info', method: 'POST', body: { dev: true } }]);
});

test('a host the Bundle does not run answers no choice; a malformed answer or a refusal is an error', async t => {
  let response = Response.json({ dev: null, channel: null, choices: [] });
  t.mock.method(globalThis, 'fetch', async () => response);
  assert.deepEqual(await readHostInfo(), { dev: null, channel: null, choices: [] });
  for (const bad of [{ dev: true, channel: 'dev', choices: 'dev' }, { dev: 'yes', channel: 'rc', choices: ['rc'] }]) {
    response = Response.json(bad);
    await assert.rejects(readHostInfo(), /无效的更新频道/);
  }
  response = Response.json({ error: '开发版频道只对开发版主机开放。' }, { status: 409 });
  await assert.rejects(saveHostInfo({ channel: 'dev' }), /只对开发版主机开放/);
});
