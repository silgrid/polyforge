// carries: v0.3.0/client/src/renderer/settings/workstation-settings-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWorkstationSessionDefaults, saveWorkstationSessionDefault } from '../src/renderer/settings/workstation-settings-client.ts';

const piModel = JSON.stringify(['fixture', 'pi-standard']);
const native = { value: '', label: '沿用原生默认值' };
const pi = { harness: 'pi', model: piModel, modelOptions: [native, { value: piModel, label: 'Pi Standard · fixture' }],
  effort: '', effortOptions: [native, { value: 'high', label: 'high' }], permission: '', permissionOptions: [] };
const claude = { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [],
  permission: '', permissionOptions: [native, { value: 'confirm', label: '按需确认' }] };
const defaults = [pi, claude];
const change = { harness: 'pi', field: 'effort', value: 'high' } as const;

test('reads provider-qualified saved values and leaves unverified permission choices disabled', async t => {
  const signal = new AbortController().signal;
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/settings/session-defaults');
    assert.equal(init.method, 'GET');
    assert.equal(init.credentials, 'same-origin');
    assert.equal(init.signal, signal);
    return Response.json({ harnessDefaults: defaults });
  });
  assert.deepEqual(await readWorkstationSessionDefaults(signal), defaults);
});

test('writes one field and accepts the confirmed saved snapshot including an empty native value', async t => {
  const reset = { harness: 'pi', field: 'model', value: '' } as const;
  const cleared = [{ ...pi, model: '', effortOptions: [] }, claude];
  t.mock.method(globalThis, 'fetch', async (path: string, init: RequestInit) => {
    assert.equal(path, '/api/settings/session-defaults');
    assert.equal(init.method, 'POST');
    assert.deepEqual(init.headers, { 'content-type': 'application/json' });
    assert.deepEqual(JSON.parse(init.body as string), reset);
    return Response.json({ harnessDefaults: cleared, saved: reset });
  });
  assert.deepEqual(await saveWorkstationSessionDefault(reset), cleared);
});

test('rejects mismatched receipts, malformed settings and failed writes', async t => {
  let response = Response.json({ harnessDefaults: defaults, saved: change });
  t.mock.method(globalThis, 'fetch', async () => response);
  await assert.rejects(saveWorkstationSessionDefault(change), /无法确认/);
  response = Response.json({ harnessDefaults: [{ ...pi, effort: 'high' }, claude] });
  await assert.rejects(saveWorkstationSessionDefault(change), /无法确认/);
  response = Response.json({ harnessDefaults: [pi, pi] });
  await assert.rejects(readWorkstationSessionDefaults(), /未返回有效的会话默认值/);
  response = Response.json({ harnessDefaults: [{ ...pi, modelOptions: [] }, claude] });
  await assert.rejects(readWorkstationSessionDefaults(), /未返回有效的会话默认值/);
  response = Response.json({ error: '当前适配器未报告此权限档。' }, { status: 409 });
  await assert.rejects(saveWorkstationSessionDefault(change), /未报告此权限档/);
});
