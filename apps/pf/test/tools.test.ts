import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toolCommand } from '../src/verbs/run/index.ts';

test('agent start reads role flags and an @file context', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-start-'));
  t.after(() => rmSync(dir, { recursive: true }));
  writeFileSync(join(dir, 'ctx.md'), 'context body');
  const r = await toolCommand(['agent', 'start', '--role', 'step', 'w', 'build', '--harness', 'pi', '--model', 'p/m',
    '--context', '@' + join(dir, 'ctx.md')], async (path, input) => ({ path, input }));
  assert.deepEqual(r.value, { path: '/agent/start', input: { role: 'step', wi: 'w', step: 'build', harness: 'pi', model: 'p/m', context: 'context body' } });
  await assert.rejects(toolCommand(['agent', 'start', 'w'], async () => {}), /role/);
  await assert.rejects(toolCommand(['agent', 'start', '--role', 'butler', 'w'], async () => {}), /Expected --role step/);
});

test('run merge sends the owner message beside the heads', async () => {
  const send = (...args: string[]) => toolCommand(['run', 'merge', 'w', ...args], async (path, input) => ({ path, input }));
  assert.deepEqual((await send('--heads', '{"r":"abc"}', '--per-owner', 'reply:q1')).value,
    { path: '/run/merge', input: { wi: 'w', heads: { r: 'abc' }, perOwner: 'reply:q1' } });
  assert.deepEqual((await send()).value, { path: '/run/merge', input: { wi: 'w' } });
});
