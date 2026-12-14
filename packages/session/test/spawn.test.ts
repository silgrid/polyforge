import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DispositionHandled, DispositionQueued, DispositionStarted } from '../src/frame/index.ts';
import { EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvContainerEngine, EnvDeployEnv, EnvLaneDir, envParamName, EnvParamPrefix, EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvToolWindow, messageMarker, messageText, StderrIncompleteNote, StdoutIncompleteNote } from '../src/spawn/index.ts';

test('environment names, notes and the param variable', { timeout: 5_000 }, () => {
  assert.deepEqual(
    [EnvToolWindow, EnvRound, EnvStep, EnvSpawn, EnvCapsule, EnvLaneDir, EnvSharedDir, EnvPython, EnvContainerEngine,
      EnvCell, EnvCellServer, EnvDeployEnv, EnvCellTargets, EnvParamPrefix],
    ['PF_TOOL_WINDOW_MS', 'PF_ROUND', 'PF_STEP', 'PF_SPAWN', 'PF_CAPSULE', 'PF_LANE_DIR', 'PF_SHARED_DIR', 'PF_PYTHON',
      'PF_CONTAINER_ENGINE', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_CELL_TARGETS', 'PF_PARAM_'],
  );
  assert.equal(envParamName('target_branch'), 'PF_PARAM_TARGET_BRANCH');
  assert.equal(StderrIncompleteNote, 'stderr tail incomplete: its copy had not caught up with the exit');
  assert.equal(StdoutIncompleteNote, 'stdout records incomplete: its reader had not caught up with the exit');
});

test('messenger: the delivery marker rides a trailing line', { timeout: 5_000 }, () => {
  assert.deepEqual([DispositionStarted, DispositionQueued, DispositionHandled], ['started', 'queued', 'handled']);
  assert.equal(messageMarker('2026-12-04T00:00:00Z'), '[pf-msg:2026-12-04T00:00:00Z]');
  assert.equal(messageText({ key: 'k1', text: 'hello\n\n' }), 'hello\n\n[pf-msg:k1]');
  assert.equal(messageText({ key: 'k1', text: 'hello' }), 'hello\n\n[pf-msg:k1]');
  assert.equal(messageText({ text: 'as is\n' }), 'as is\n');
  assert.equal(messageText({ key: '', text: 'x' }), 'x');
});
