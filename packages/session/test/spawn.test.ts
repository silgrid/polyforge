import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvContainerEngine, EnvDeployEnv, EnvLaneDir, envParamName, EnvParamPrefix, EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvToolWindow } from '../src/spawn/index.ts';

test('environment names and the param variable', { timeout: 5_000 }, () => {
  assert.deepEqual(
    [EnvToolWindow, EnvRound, EnvStep, EnvSpawn, EnvCapsule, EnvLaneDir, EnvSharedDir, EnvPython, EnvContainerEngine,
      EnvCell, EnvCellServer, EnvDeployEnv, EnvCellTargets, EnvParamPrefix],
    ['PF_TOOL_WINDOW_MS', 'PF_ROUND', 'PF_STEP', 'PF_SPAWN', 'PF_CAPSULE', 'PF_LANE_DIR', 'PF_SHARED_DIR', 'PF_PYTHON',
      'PF_CONTAINER_ENGINE', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_CELL_TARGETS', 'PF_PARAM_'],
  );
  assert.equal(envParamName('target_branch'), 'PF_PARAM_TARGET_BRANCH');
});
