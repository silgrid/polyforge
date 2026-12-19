import assert from 'node:assert/strict';
import { test } from 'node:test';
import { harnessFacts, type HarnessFacts } from '@polyforge/contract';
import type { Adapter } from '../../src/adapters/types.ts';
import { createHarnessRegistry, resolveHarness } from '../../src/harness/registry.ts';

const stub = (name: string): Adapter => ({
  available: async () => true,
  start: async () => { throw new Error(`stub runtime ${name}`); },
});

test('resolve picks the adapter for the closed harness set and each use', () => {
  const pi = stub('pi');
  const claude = stub('claude');
  const stepPi = stub('step-pi');
  const stepClaude = stub('step-claude');
  const registry = createHarnessRegistry({ pi, claude }, { pi: stepPi, claude: stepClaude });
  assert.equal(registry.resolve('pi', 'interactive').ok, true);
  assert.equal(registry.resolve('claude', 'interactive').ok, true);
  const piStep = registry.resolve('pi', 'step');
  assert.equal(piStep.ok, true);
  if (piStep.ok) assert.equal(piStep.adapter, stepPi);
  const claudeStep = registry.resolve('claude', 'step');
  assert.equal(claudeStep.ok, true);
  if (claudeStep.ok) assert.equal(claudeStep.adapter, stepClaude);
  const piTask = registry.resolve('pi', 'task');
  assert.equal(piTask.ok, true);
  if (piTask.ok) assert.equal(piTask.adapter, pi);
});

test('unknown harnesses, missing adapters and unsupported uses are refused without falling back', () => {
  const pi = stub('pi');
  const claude = stub('claude');
  const registry = createHarnessRegistry({ pi, claude });
  assert.equal(registry.resolve('codex', 'interactive').ok, false);
  assert.equal(registry.resolve('', 'interactive').ok, false);
  assert.equal(registry.resolve(undefined, 'interactive').ok, false);
  const missing = resolveHarness('claude', 'task', { pi });
  assert.equal(missing.ok, false);
  if (!missing.ok) assert.match(missing.refusal, /unavailable/);
});

test('an injected harness fact table is honoured for its uses without expanding the product set', () => {
  const third: HarnessFacts = {
    ...harnessFacts.pi, displayName: 'Third', command: 'third',
    uses: { ...harnessFacts.pi.uses, draft: false },
  };
  const adapter = stub('third');
  const facts = { ...harnessFacts, third };
  const interactive = resolveHarness('third', 'interactive', { third: adapter }, { facts });
  assert.equal(interactive.ok, true);
  if (interactive.ok) assert.equal(interactive.adapter, adapter);
  const draft = resolveHarness('third', 'draft', { third: adapter }, { facts });
  assert.equal(draft.ok, false);
  if (!draft.ok) assert.match(draft.refusal, /does not support draft/);
  const unknown = resolveHarness('fourth', 'interactive', { fourth: adapter }, { facts });
  assert.equal(unknown.ok, false);
});
