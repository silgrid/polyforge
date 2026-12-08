// cellconfig.test.ts: a named Cell's assembled configuration runs on the default Cell's model credentials whatever
// its file says about them — no [model] table, or an older release's [model] source of any kind, leaves the
// execution plane open and the operator agent dir the Host's.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { cellConfig, type CellBase, type CellBuildInput } from '../../src/engine/cellconfig.ts';
import { configOf, tempDir } from '../cells/harness.ts';

const T = { timeout: 30_000 };

function baseOf(agentDir: string): CellBase {
  return {
    displayName: 'beta', socketPath: '/tmp/none.sock', flagPinned: new Set(), workflowsDir: '', piBin: '',
    operatorAgentDir: agentDir, operatorAgentDirExplicit: true, python: '', containerEngine: '', maxConcurrent: 2, recallTopK: 0,
    auto: true, heartbeatEveryMs: 60_000, launcher: '', envWarnings: [],
    supervision: { silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, askWarmWindowMs: 0, revalidateEveryMs: 0 },
  };
}

test('a named Cell runs on the default Cell\'s model credentials, with or without a retired [model] source', T, async (t) => {
  const root = tempDir(t, 'modelsrc-');
  const agentDir = join(root, 'operator-agent');
  const head = 'server = "http://hub-b.test:1"\napi_key = "kb"\n';
  for (const [name, tail] of [
    ['no [model] table', ''],
    ['shared-default', '\n[model]\nsource = "shared-default"\n'],
    ['a directory', `\n[model]\nsource = "${join(root, 'own-agent')}"\n`],
    ['a relative path', '\n[model]\nsource = "rel"\n'],
  ] as const) {
    const path = join(root, 'cli-beta.toml');
    const inp: CellBuildInput = {
      profile: 'beta', file: configOf(head + tail, path), hostRoot: join(root, 'data'), configPath: path, harnessRoot: '', gitRemoteBase: '',
      flagServer: '', flagAPIKey: '', flagMachineID: '', flagClaudeBin: '', flagStepTimeout: false, flagStallWindow: false, flagHeartbeat: false,
    };
    const c = await cellConfig(baseOf(agentDir), inp);
    assert.deepEqual([c.executionDisabled, c.operatorAgentDir, c.operatorAgentDirExplicit], ['', agentDir, true], name);
  }
});
