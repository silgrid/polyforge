// carries: packages/ui/src/settings/read/harness-choice.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Harness, HarnessInstallation } from '@polyforge/contract';
import { harnessChoice } from '../src/settings/read/harness-choice.ts';

const installed = { claude: 'available', antigravity: 'available', codex: 'available' } as const;
const missing = (...ids: Harness[]) => ids.map((id): HarnessInstallation => ({ id, state: 'missing' }));

test('a new session starts with Pi, else Claude, else Antigravity, else Codex', () => {
  assert.equal(harnessChoice({}, installed).startHarness, 'pi');
  assert.equal(harnessChoice({ rows: missing('pi') }, installed).startHarness, 'claude');
  assert.equal(harnessChoice({ rows: missing('pi') }, { ...installed, claude: 'unavailable' }).startHarness, 'antigravity');
  assert.equal(harnessChoice({ rows: missing('pi') }, { claude: 'unknown', antigravity: undefined, codex: undefined }).startHarness, undefined);
});

test('a Harness being installed or not installed is not offered, and says why', () => {
  const choice = harnessChoice({ pending: ['pi'], installErrors: { claude: 'npm failed' } }, installed);
  assert.equal(choice.startHarness, 'antigravity');
  assert.deepEqual(choice.options.map(option => [option.id, option.blocked]),
    [['pi', '安装中…'], ['claude', '安装失败'], ['antigravity', undefined], ['codex', undefined]]);
  assert.deepEqual(harnessChoice({}, { claude: 'unavailable', antigravity: 'unknown', codex: 'unknown' }).options.map(option => option.blocked),
    [undefined, '不可用', '不可用', '不可用']);
});

test('a Harness being updated still starts sessions', () => {
  assert.equal(harnessChoice({ rows: [{ id: 'pi', state: 'installing', updateStatus: 'updating' }] }, installed).startHarness, 'pi');
});
