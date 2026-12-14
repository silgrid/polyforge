// carries: packages/session/src/pi-extensions.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bundledPiExtensions, createPiExtensions, piExtensionHandshake } from '../src/pi-extensions.ts';
import type { PiExtensionStatus } from '../src/pi-extensions.ts';

const degradedReason = (status: PiExtensionStatus | undefined) => status?.state === 'degraded' ? status.reason : '';

test('launches both extensions with -e and their tools, less the owner turned off; Settings waits for the first start', async () => {
  const root = '/bundle/pi-extensions';
  const extensions = createPiExtensions({ root });
  const expected = { args: ['-e', `${root}/bg-tasks/index.ts`, '-e', `${root}/subagents/index.ts`],
    tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent', 'steer_subagent', 'get_subagent_result'] };
  // Settings says 尚未检测 until a native start of this Pi; the launch itself is the check.
  assert.deepEqual(await extensions.status('pi'), { state: 'pending' });
  assert.deepEqual(await extensions.launch('pi'), expected);
  assert.deepEqual(await extensions.status('pi'), { state: 'enabled' });
  // The owner's toggle is read at each launch: a session started with subagents off has neither its -e nor its tools.
  const off = createPiExtensions({ root, disabled: () => ['subagents'] });
  assert.deepEqual(await off.launch('pi'),
    { args: ['-e', `${root}/bg-tasks/index.ts`], tools: ['bg_run', 'bg_status', 'bg_output', 'bg_stop'] });
});

test('a start that dies loading one of the extensions turns them off for that Pi', async () => {
  const root = '/bundle/pi-extensions';
  const extensions = createPiExtensions({ root });
  assert.ok(await extensions.launch('pi'));
  const entry = `${root}/subagents/index.ts`;
  // Another extension (the operator's) failing is not ours to turn off; neither is any other exit.
  assert.equal(await extensions.startFailed('pi', new Error('Pi RPC exited (1): Error: Failed to load extension "/home/op/.pi/agent/extensions/x.ts": boom')), false);
  assert.equal(await extensions.startFailed('pi', new Error('Pi RPC startup timed out')), false);
  assert.deepEqual(await extensions.status('pi'), { state: 'enabled' });
  assert.equal(await extensions.startFailed('pi', new Error(`Pi RPC exited (1): Error: Failed to load extension "${entry}": Error: boom\nHint: Start without extensions using "pi -ne".`)), true);
  assert.deepEqual(await extensions.status('pi'),
    { state: 'degraded', reason: 'Failed to load extension "pi-extensions/subagents/index.ts": Error: boom' });
  assert.equal(await extensions.launch('pi'), undefined);
  // Another Pi is untouched.
  assert.deepEqual(await extensions.status('pi.mjs'), { state: 'pending' });
});

test('recognizes only the extensions\' handshake notify', () => {
  const notify = (message: string) => ({ type: 'extension_ui_request', id: 'n', method: 'notify', message });
  assert.deepEqual(piExtensionHandshake(notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1, version: '0.1.0', tools: ['bg_run'] }))),
    { id: 'bg-tasks', protocol: 1, tools: ['bg_run'] });
  for (const event of [notify('{"hello":1}'), notify('plain text'), notify('[1]'),
    { ...notify(JSON.stringify({ polyforgeExtension: 'bg-tasks', protocol: 1 })), method: 'confirm' },
    { type: 'message_end', message: JSON.stringify({ polyforgeExtension: 'bg-tasks' }) }]) {
    assert.equal(piExtensionHandshake(event), undefined);
  }
  // The Bundle's extensions are the launch's two entries.
  assert.deepEqual(bundledPiExtensions.map(extension => extension.id), ['bg-tasks', 'subagents']);
});
