// The step environment: stepEnv, the sanitize point. The H3 cases are the station's own: a PF_* glob would pass the
// station's PF_STATION_PASSWORD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  STEP_ENV_PF_NAMES, isStepEnvPfName, joinPath, stepEnv, stepEnvVars, stepPath, type StepEnv,
} from '../../src/runtime/proc/stepenv.ts';

const bare: StepEnv = {
  commandPath: '', pfDir: '', python: '', hub: '', hubServer: '', deployEnv: '', hubTargets: null, containerEngine: '',
};

test('the station password never reaches a step (base PF_STATION_PASSWORD=x)', { timeout: 10_000 }, () => {
  const env = stepEnv({
    base: { PATH: '/usr/bin', HOME: '/h', PF_STATION_PASSWORD: 'x', PF_STATION_WORKSPACE: '/workspace' },
    additions: { PF_WI_ID: 'wi_1', PF_STEP_TOKEN: 'pfst_fake' },
    secrets: [],
  });
  assert.equal('PF_STATION_PASSWORD' in env, false);
  assert.equal('PF_STATION_WORKSPACE' in env, false);
  assert.deepEqual(env, { PATH: '/usr/bin', HOME: '/h', PF_WI_ID: 'wi_1', PF_STEP_TOKEN: 'pfst_fake' });
});

test('an addition outside the closed PF_* list is refused, never passed by glob', { timeout: 10_000 }, () => {
  for (const name of ['PF_STATION_PASSWORD', 'PF_API_KEY', 'PF_SERVER', 'PF_LEAK', 'PF_PARAM_', 'PF_PARAM_lower',
    'POLYFORGE_API_KEY', 'POLYFORGE_DATA_DIR']) {
    assert.equal(isStepEnvPfName(name), false, name);
    assert.throws(() => stepEnv({ base: {}, additions: { [name]: 'v' }, secrets: [] }), new RegExp(name), name);
  }
  for (const name of [...STEP_ENV_PF_NAMES, 'PF_PARAM_IMAGE', 'PF_PARAM_PI_SUBAGENTS', 'PF_PARAM_A1']) {
    assert.ok(isStepEnvPfName(name), name);
  }
  // a name outside both families is the spawner's own (PATH, the harness switches)
  const env = stepEnv({ base: {}, additions: { PI_CODING_AGENT_DIR: '/a', CLAUDE_CODE_ENABLE_TASKS: 'false' }, secrets: [] });
  assert.deepEqual(env, { PI_CODING_AGENT_DIR: '/a', CLAUDE_CODE_ENABLE_TASKS: 'false' });
});

test('the station\'s POLYFORGE_CONFIG_DIR travels as an addition and replaces the inherited copy', { timeout: 10_000 }, () => {
  const env = stepEnv({
    base: { PATH: '/usr/bin', POLYFORGE_CONFIG_DIR: '/account/.config/polyforge' },
    additions: { POLYFORGE_CONFIG_DIR: '/state/config' }, secrets: [],
  });
  assert.equal(env.POLYFORGE_CONFIG_DIR, '/state/config');
});

test('the registered workspace list travels as an addition only', { timeout: 10_000 }, () => {
  assert.ok(isStepEnvPfName('PF_STATION_WORKSPACES'));
  const env = stepEnv({
    base: { PATH: '/usr/bin', PF_STATION_WORKSPACES: '["/stale"]' },
    additions: { PF_STATION_WORKSPACES: '["/workspace/osp-ws"]' }, secrets: [],
  });
  assert.deepEqual(env, { PATH: '/usr/bin', PF_STATION_WORKSPACES: '["/workspace/osp-ws"]' });
});

test('the workspace rules path travels as an addition only', { timeout: 10_000 }, () => {
  assert.ok(isStepEnvPfName('PF_STEP_WORKSPACE_RULES'));
  const env = stepEnv({
    base: { PATH: '/usr/bin', PF_STEP_WORKSPACE_RULES: '/stale/AGENTS.md' },
    additions: { PF_STEP_WORKSPACE_RULES: '/workspace/AGENTS.md' }, secrets: [],
  });
  assert.deepEqual(env, { PATH: '/usr/bin', PF_STEP_WORKSPACE_RULES: '/workspace/AGENTS.md' });
});

test('a task agent carries its scratch pair; an inherited copy never passes', { timeout: 10_000 }, () => {
  for (const name of ['PF_SCRATCH_DIR', 'PF_SCRATCH_RAW_DIR']) assert.ok(isStepEnvPfName(name), name);
  const env = stepEnv({
    base: { PATH: '/usr/bin', PF_SCRATCH_DIR: '/stale', PF_SCRATCH_RAW_DIR: '/stale-raw' },
    additions: { PF_TASK_ID: 'task_0123456789abcdef', PF_SCRATCH_DIR: '/ws/scratch/tasks/t', PF_SCRATCH_RAW_DIR: '/ws/scratch/raw/b' },
    secrets: [],
  });
  assert.deepEqual(env, {
    PATH: '/usr/bin', PF_TASK_ID: 'task_0123456789abcdef', PF_SCRATCH_DIR: '/ws/scratch/tasks/t', PF_SCRATCH_RAW_DIR: '/ws/scratch/raw/b',
  });
});

test('the sanitize order: allow-list, strip, then additions replace and append', { timeout: 10_000 }, () => {
  const env = stepEnv({
    base: { TMPDIR: '/tmp', PATH: '/daemon', LANG: 'C.UTF-8', LC_ALL: 'C', UNLISTED: 'u', ANTHROPIC_API_KEY: 'k', HOME: undefined },
    additions: { PATH: '/step', TMPDIR: '/c/artifacts/downloads/tmp', PF_ROUND: '2' },
    secrets: ['', 'never-matches'],
  });
  assert.deepEqual(Object.entries(env), [
    ['LANG', 'C.UTF-8'], ['LC_ALL', 'C'],
    ['PATH', '/step'], ['TMPDIR', '/c/artifacts/downloads/tmp'], ['PF_ROUND', '2'],
  ]);
  // an empty secret never strips an empty value
  assert.deepEqual(stepEnv({ base: { TZ: '' }, additions: {}, secrets: [''] }), { TZ: '' });
});

test('TestEnvSanitizerUnit', { timeout: 10_000 }, () => {
  // Go's KEEP=z is LANG=z here: an unlisted name never passes stage 1 (env.test.ts)
  const env = stepEnv({
    base: { POLYFORGE_URL: 'https://x', PF_TOKEN: 'y', LANG: 'z', LC_RENAMED_SECRET: 'the-secret' },
    additions: { PF_WI_ID: 'w' },
    secrets: ['the-secret', ''],
  });
  const joined = Object.entries(env).map(([k, v]) => `${k}=${v}`).join('\n');
  for (const gone of ['POLYFORGE_URL', 'PF_TOKEN', 'LC_RENAMED_SECRET']) assert.ok(!joined.includes(gone), joined);
  assert.ok(joined.includes('LANG=z') && joined.includes('PF_WI_ID=w'), joined);
});

test('TestStepEnvVarsEncodeAllCellTargets', { timeout: 10_000 }, () => {
  const e: StepEnv = {
    ...bare, python: '/usr/bin/python3', hub: 'public', hubServer: 'http://pub.example:8080',
    deployEnv: '/cfg/deploy-public.env',
    hubTargets: [
      { profile: 'default', server: 'http://in.example:8080', deployEnv: '/cfg/deploy.env' },
      { profile: 'public', server: 'http://pub.example:8080', deployEnv: '/cfg/deploy-public.env' },
    ],
  };
  assert.deepEqual(Object.entries(stepEnvVars(e)), [
    ['PF_PYTHON', '/usr/bin/python3'],
    ['PF_CELL', 'public'],
    ['PF_CELL_SERVER', 'http://pub.example:8080'],
    ['PF_DEPLOY_ENV', '/cfg/deploy-public.env'],
    ['PF_CELL_TARGETS', 'default\thttp://in.example:8080\t/cfg/deploy.env\npublic\thttp://pub.example:8080\t/cfg/deploy-public.env'],
  ]);
  const got = Object.entries(stepEnvVars({ ...e, hubTargets: null }));
  assert.equal(got.length, 5);
  assert.deepEqual(got[4], ['PF_CELL_TARGETS', '']);
});

test('TestStepEnvCarriesContainerEngine', { timeout: 10_000 }, () => {
  const e: StepEnv = { ...bare, python: '/usr/bin/python3', containerEngine: 'podman' };
  assert.equal(stepEnvVars(e).PF_CONTAINER_ENGINE, 'podman');
  const unstated = stepEnvVars({ ...e, containerEngine: '' });
  assert.equal('PF_CONTAINER_ENGINE' in unstated, false);
  assert.deepEqual(Object.entries(unstated), [
    ['PF_PYTHON', '/usr/bin/python3'], ['PF_CELL', ''], ['PF_CELL_SERVER', ''], ['PF_DEPLOY_ENV', ''], ['PF_CELL_TARGETS', ''],
  ]);
});

test('TestStepPathKeepsPfAndTheHarness', { timeout: 10_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'd1b-steppath-'));
  try {
    const dirs = { pf: join(root, 'pf'), nvm: join(root, 'nvm'), other: join(root, 'other') };
    const stub = async (dir: string, name: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, name), '#!/bin/sh\nexit 0\n');
      await chmod(join(dir, name), 0o755);
    };
    await stub(dirs.pf, 'pf');
    for (const n of ['node', 'pi', 'claude']) await stub(dirs.nvm, n);
    await stub(dirs.other, 'pi');
    const daemonPath = `${dirs.nvm}:/usr/bin:/bin`;
    const commandPath = '/usr/local/go/bin:/usr/local/bin:/usr/bin:/bin';
    const e: StepEnv = { ...bare, commandPath, pfDir: dirs.pf };
    const want = `${dirs.pf}:${dirs.nvm}:${commandPath}`;
    for (const bin of ['pi', 'claude']) {
      const got = await stepPath(e, bin, daemonPath);
      assert.equal(got, want, bin);
      for (const [tool, dir] of [['pf', dirs.pf], ['node', dirs.nvm]]) {
        assert.equal(await lookIn(tool, got), join(dir, tool), `${bin}: ${tool}`);
      }
    }
    // an absolute harness binary: its own directory, whatever the PATH
    assert.equal(await stepPath(e, join(dirs.other, 'pi'), daemonPath), `${dirs.pf}:${dirs.other}:${commandPath}`);
    // unset command_path: no composed PATH
    assert.equal(await stepPath({ ...e, commandPath: '' }, 'pi', daemonPath), '');
    // each entry once, order kept
    assert.equal(joinPath(dirs.pf, `${dirs.pf}:/usr/bin`, '/usr/bin::/bin'), `${dirs.pf}:/usr/bin:/bin`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/** Where name resolves on the PATH value path ("" = nowhere). */
async function lookIn(name: string, path: string): Promise<string> {
  for (const d of path.split(delimiter)) {
    const p = join(d, name);
    const st = await stat(p).catch(() => null);
    if (st?.isFile() && (st.mode & 0o111) !== 0) return p;
  }
  return '';
}
