// carries: apps/desktop/src/renderer/settings/workstation-settings-client.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readWorkstationSessionDefaults, saveWorkstationSessionDefault } from '../src/renderer/settings/workstation-settings-client.ts';
import { defaultPermission, points } from './permission-views.ts';

const piModel = JSON.stringify(['fixture', 'pi-standard']);
const native = { value: '', label: '沿用原生默认值' };
const pi = { harness: 'pi', model: piModel, modelOptions: [native, { value: piModel, label: 'Pi Standard · fixture' }],
  effort: '', effortOptions: [native, { value: 'high', label: 'high' }] };
const claude = { harness: 'claude', model: '', modelOptions: [], effort: '', effortOptions: [], permission: defaultPermission('claude') };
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
  // A row's permission must be the host's table (session-defaults.ts), not dev.30's string.
  response = Response.json({ harnessDefaults: [pi, { ...claude, permission: 'confirm' }] });
  await assert.rejects(readWorkstationSessionDefaults(), /未返回有效的会话默认值/);
});

test('writes the new-session point as {harness, access} and accepts the echo of the same point in the row', async t => {
  const input = { harness: 'claude', access: points.guard } as const;
  const saved = [pi, { ...claude, permission: defaultPermission('claude', 'guard') }];
  let response = Response.json({ harnessDefaults: saved, saved: input });
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(init.body as string), input);
    return response;
  });
  assert.deepEqual(await saveWorkstationSessionDefault(input), saved);
  // A receipt for another point, or a row still on the old one, is no confirmation.
  response = Response.json({ harnessDefaults: saved, saved: { harness: 'claude', access: points.ask } });
  await assert.rejects(saveWorkstationSessionDefault(input), /无法确认/);
  response = Response.json({ harnessDefaults: defaults, saved: input });
  await assert.rejects(saveWorkstationSessionDefault(input), /无法确认/);
});
