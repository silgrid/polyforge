// carries: packages/ui/src/settings/read/workstation-settings-client.ts
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { requestAnswered } from '@polyforge/ui/kit/browser';
import { readWorkstationSessionDefaults, saveWorkstationSessionDefault } from '@polyforge/ui/settings/read';
import { defaultPermission, points } from './permission-views.ts';

afterEach(requestAnswered);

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

test('returns the snapshot the host names and reports a failed write', async t => {
  let response = Response.json({ harnessDefaults: defaults, saved: change });
  t.mock.method(globalThis, 'fetch', async () => response);
  assert.deepEqual(await saveWorkstationSessionDefault(change), defaults);
  response = Response.json({ harnessDefaults: [{ ...pi, effort: 'high' }, claude] });
  assert.deepEqual(await saveWorkstationSessionDefault(change), [{ ...pi, effort: 'high' }, claude]);
  // The host's answer is taken as it came; the page does not re-check its shape.
  response = Response.json({ harnessDefaults: [pi, pi] });
  assert.deepEqual(await readWorkstationSessionDefaults(), [pi, pi]);
  response = Response.json({ harnessDefaults: [{ ...pi, modelOptions: [] }, claude] });
  assert.deepEqual(await readWorkstationSessionDefaults(), [{ ...pi, modelOptions: [] }, claude]);
  response = Response.json({ error: '当前适配器未报告此权限档。' }, { status: 409 });
  await assert.rejects(saveWorkstationSessionDefault(change), /未报告此权限档/);
});

test('writes the new-session point as {harness, access} and returns the snapshot the host saved', async t => {
  const input = { harness: 'claude', access: points.guard } as const;
  const saved = [pi, { ...claude, permission: defaultPermission('claude', 'guard') }];
  let response = Response.json({ harnessDefaults: saved, saved: input });
  t.mock.method(globalThis, 'fetch', async (_path: string, init: RequestInit) => {
    assert.deepEqual(JSON.parse(init.body as string), input);
    return response;
  });
  assert.deepEqual(await saveWorkstationSessionDefault(input), saved);
  // Whatever snapshot comes back is what the page shows; the host's `saved` echo is not re-checked.
  response = Response.json({ harnessDefaults: defaults, saved: { harness: 'claude', access: points.ask } });
  assert.deepEqual(await saveWorkstationSessionDefault(input), defaults);
});
