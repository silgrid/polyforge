import assert from 'node:assert/strict';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { createPiAdapter } from '@polyforge/session/service';
import { test } from 'node:test';
import { createPiSelfCheck } from '../../src/picompat/index.ts';
import { repoRoot } from '../frame/helpers.ts';
import { bundled } from './helpers.ts';

const real = process.env.PF_HARNESS_REAL_PI === '1';
const bin = process.env.PF_HARNESS_PI_BIN || 'pi';

test('the installed Pi loads the Bundle extensions (handshakes) and the step agent extensions (Go TestPiCompatibilityRealPi)', { timeout: 120_000, skip: !real && 'PF_HARNESS_REAL_PI=1 runs it' }, async t => {
  const session = createPiSelfCheck({ set: { root: join(repoRoot, 'packages/session/src/pi-extensions'), extensions: bundled } });
  const verdict = await session.check(bin);
  assert.ok('launch' in verdict, JSON.stringify(verdict));
  const dir = await mkdtemp(join(tmpdir(), 'step-pi-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const ready = new Set<string>();
  const runtime = await createPiAdapter(() => bin).start({ id: crypto.randomUUID(), cwd: dir, stateDir: dir, access: undefined,
    dispatch: { kind: 'step', access: { files: 'workspace' }, env: { HOME: dir, PI_CODING_AGENT_DIR: dir, PF_STEP: 'review' } },
    onEvent() {}, onExit() {}, onRecord(line) {
      const frame = JSON.parse(line);
      if (frame.method === 'notify' && frame.message?.includes('polyforgeExtension')) ready.add(JSON.parse(frame.message).polyforgeExtension);
    },
  });
  try { assert.deepEqual(ready, new Set(['subagents', 'policy'])); } finally { runtime.close(); }
});
