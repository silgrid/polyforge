// spawn (polyforge#286 dev.29 K0 F3; Go: internal/common/spawn): the process-derivation contract shared by the
// runtime and the driver. TestPiSubagentsParamContract is the Go test ported case for case.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DispositionHandled, DispositionQueued, DispositionStarted } from '../../harness/src/index.ts';
import { EnvCapsule, EnvCell, EnvCellServer, EnvCellTargets, EnvContainerEngine, EnvDeployEnv, EnvLaneDir, envParamName, EnvParamPrefix, EnvPython, EnvRound, EnvSharedDir, EnvSpawn, EnvStep, EnvToolWindow, InvalidPiSubagentsError, messageMarker, messageText, piSubagents, StderrIncompleteNote, StdoutIncompleteNote } from '../src/spawn/index.ts';

test('TestPiSubagentsParamContract', { timeout: 5_000 }, () => {
  const disabled: (ReadonlyMap<string, string> | null)[] = [
    null,
    new Map(),
    new Map([['pi_subagents', '']]),
    new Map([['pi_subagents', 'off']]),
    new Map([['pi_subagents', ' OFF ']]),
  ];
  for (const params of disabled) {
    assert.equal(piSubagents(params), false, `piSubagents(${JSON.stringify(params && [...params])})`);
  }
  for (const v of ['on', 'ON', ' On ']) {
    assert.equal(piSubagents(new Map([['pi_subagents', v]])), true, v);
  }
  for (const v of ['yes', '1', 'true', 'enable', 'on,off']) {
    let err: unknown;
    try {
      piSubagents(new Map([['pi_subagents', v]]));
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof InvalidPiSubagentsError, `piSubagents(${JSON.stringify(v)}) error is ${String(err)}`);
    assert.equal(err.value, v);
    for (const want of ['pi_subagents', v, 'want on or off']) {
      assert.ok(err.message.includes(want), `${JSON.stringify(err.message)} lacks ${JSON.stringify(want)}`);
    }
  }
});

test('Go wording: the switch value is trimmed and %q-quoted', { timeout: 5_000 }, () => {
  assert.throws(() => piSubagents(new Map([['pi_subagents', ' "x"\t']])), {
    name: 'InvalidPiSubagentsError',
    message: 'pi_subagents "\\"x\\"" is invalid: want on or off',
  });
});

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
