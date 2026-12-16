// The step names the hostop runtime writes: every literal in the sources is one HOST_OP_STEPS knows, so the clients'
// copy can map each. Scans the sources only; no production code runs here.
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { HOST_OP_STEPS } from '@polyforge/host';
import { WORKSTATION_COPY } from '@polyforge/ui/kit/state';

const steps = new Set(HOST_OP_STEPS);
const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
/** A sequence entry: `['<name>', …]` — the ordered steps an operation runs (or its recovery). */
const sequenceLiteral = /\[(?:'([^']*)'|`([^`]*)`)[^`'\[\]]*?,/g;
/** A state update naming its step: `step: '<name>'`. */
const stepUpdate = /\bstep:\s*['"]([^'"]+)['"]/g;

test('every step literal in the hostop sources is a step HOST_OP_STEPS names', () => {
  const found = [];
  for (const file of ['operations.ts', 'aihub.ts', 'readdress.ts', 'uninstall.ts']) {
    for (const match of read(file).matchAll(sequenceLiteral)) {
      const name = match[1] ?? match[2];
      if (!steps.has(name)) found.push(`${file}: ${name}`);
    }
  }
  for (const file of ['operations.ts', 'aihub.ts', 'readdress.ts', 'uninstall.ts', 'state.ts', 'main.ts', 'cli.ts', 'linux.ts', 'darwin.ts']) {
    for (const match of read(file).matchAll(stepUpdate)) {
      if (!steps.has(match[1])) found.push(`${file}: ${match[1]}`);
    }
  }
  assert.deepEqual(found, []);
});

test('HOST_OP_STEPS names 33 steps and the initial one is among them', () => {
  assert.equal(HOST_OP_STEPS.length, 33);
  assert.ok(steps.has('claim'));
});

test('every hostop step name has one Chinese label in the copy, and no label names a step the runtime never writes', () => {
  const labels = WORKSTATION_COPY.install.step;
  assert.deepEqual([...Object.keys(labels)].sort(), [...HOST_OP_STEPS].sort());
  for (const name of HOST_OP_STEPS) assert.equal(typeof labels[name], 'string', `${name} has no label`);
});
