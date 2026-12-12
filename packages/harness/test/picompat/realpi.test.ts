// Opt-in: the self-check against the installed Pi (PF_HARNESS_REAL_PI=1; the binary is PF_HARNESS_PI_BIN, else
// `pi` on PATH) with both real extension sets — the workstation's Bundle extensions and the step agent's embedded
// resources (polyforge#286 dev.29 HX2; Go: runtime/picompat_probe_test.go TestPiCompatibilityRealPi). The check runs
// Pi offline, with no session and no prompt: no model is called and no credential is read.
import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { createPiSelfCheck } from '@polyforge/harness/picompat';
import { repoRoot } from '../frame/helpers.ts';
import { bundled } from './helpers.ts';

const real = process.env.PF_HARNESS_REAL_PI === '1';
const bin = process.env.PF_HARNESS_PI_BIN || 'pi';

test('the installed Pi loads the Bundle extensions (handshakes) and the step agent extensions (Go TestPiCompatibilityRealPi)', { timeout: 120_000, skip: !real && 'PF_HARNESS_REAL_PI=1 runs it' }, async t => {
  const session = createPiSelfCheck({ set: { root: join(repoRoot, 'apps/workstation/service/pi-extensions'), extensions: bundled } });
  const verdict = await session.check(bin);
  assert.ok('launch' in verdict, JSON.stringify(verdict));
  const dir = await mkdtemp(join(tmpdir(), 'hx2-real-step-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['agents/worker.md', 'extensions/guard/index.ts', 'extensions/guard/rules.ts', 'extensions/subagent/SOURCE.md',
    'extensions/subagent/agents.ts', 'extensions/subagent/index.ts']) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await copyFile(join(repoRoot, file.startsWith('extensions/guard/') ? 'packages/harness/stepagentassets' : 'packages/pf-engine/stepagentassets', file), join(dir, file));
  }
  const step = createPiSelfCheck({ set: { root: dir, extensions: [
    { id: 'subagent', entry: 'extensions/subagent/index.ts', tools: ['subagent'], handshake: false },
    { id: 'guard', entry: 'extensions/guard/index.ts', tools: [], handshake: false },
  ] }, timeoutMs: 10_000 });
  const stepVerdict = await step.check(bin);
  assert.ok('launch' in stepVerdict, JSON.stringify(stepVerdict));
});
