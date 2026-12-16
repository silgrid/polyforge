// carries: packages/ui/src/kit/workstation-copy.ts (the install step table)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HOST_OP_STEPS } from '@polyforge/host';
import { WORKSTATION_COPY } from '../src/kit/workstation-copy.ts';

const { install, busy } = WORKSTATION_COPY;

const kindKeys = ['install', 'upgrade', 'rollback', 'uninstall', 'aihub-restore', 'aihub-delete', 'aihub-clear', 'readdress'] as const;

test('every hostop step name has one Chinese label, and no label names a step the runtime never writes', () => {
  const keys = Object.keys(install.step);
  assert.deepEqual([...keys].sort(), [...HOST_OP_STEPS].sort());
  for (const name of HOST_OP_STEPS) assert.equal(typeof install.step[name], 'string', `${name} has no label`);
});

test('the busy card names every host operation kind, no more and no fewer', () => {
  assert.deepEqual([...Object.keys(busy.kind)].sort(), [...kindKeys].sort());
});

test('the StepBar names its four stages and no stage label is empty', () => {
  assert.deepEqual(Object.keys(install.stage), ['connect', 'precheck', 'install', 'done']);
  for (const label of Object.values(install.stage)) assert.ok(label.length > 0);
});
