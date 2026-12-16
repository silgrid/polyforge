// carries: packages/ui/src/kit/workstation-copy.ts (the install step table)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { WORKSTATION_COPY } from '../src/kit/workstation-copy.ts';

const { install, busy } = WORKSTATION_COPY;

const kindKeys = ['install', 'upgrade', 'rollback', 'uninstall', 'aihub-restore', 'aihub-delete', 'aihub-clear', 'readdress'] as const;

test('the busy card names every host operation kind, no more and no fewer', () => {
  assert.deepEqual([...Object.keys(busy.kind)].sort(), [...kindKeys].sort());
});

test('the StepBar names its four stages and no stage label is empty', () => {
  assert.deepEqual(Object.keys(install.stage), ['connect', 'precheck', 'install', 'done']);
  for (const label of Object.values(install.stage)) assert.ok(label.length > 0);
});
