// The step environment. The two harness
// adapters' buildCmd drive their cases; their harness-neutral half — stepEnvAdditions composed through stepEnv, the sanitize
// point — runs here for each harness binary name. The H3 cases are the station's own: a PF_* glob would pass the station's
// PF_STATION_PASSWORD.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import {
  STEP_ENV_PF_NAMES, agyStepEnv, isStepEnvPfName, joinPath, stepEnv, stepEnvAdditions, stepEnvVars, stepPath, stepTMPLink,
  stepToolWindowMs, type StepEnv,
} from '../../src/runtime/proc/stepenv.ts';
import { daemonEnvAllowed } from '../../src/runtime/proc/env.ts';

const bare: StepEnv = {
  commandPath: '', pfDir: '', python: '', hub: '', hubServer: '', deployEnv: '', hubTargets: null, containerEngine: '',
};

/** One derivation's environment as both adapters compose it: the additions over the station's base. */
async function derive(base: Record<string, string>, cfg: { stepEnv?: (() => StepEnv) | null }, p: object,
  harnessBin: string, extra: Record<string, string> = {}): Promise<Record<string, string>> {
  const additions = { PF_WI_ID: 'wi', PF_DAEMON_ID: 'm', ...extra, ...await stepEnvAdditions(cfg, p, harnessBin, base.PATH) };
  return stepEnv({ base, additions, secrets: [] });
}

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

test('TestContainerEngineIsInjectedOnBothHarnesses', { timeout: 10_000 }, async () => {
  const cfg = {
    stepEnv: (): StepEnv => ({
      ...bare, commandPath: '/opt/pf/bin:/usr/bin', pfDir: '/srv/pf', python: '/usr/bin/python3.12', hub: 'public',
      hubServer: 'http://srv.example:8080', deployEnv: '/cfg/deploy-public.env', containerEngine: 'podman',
    }),
  };
  const lane = '/c/workflows/develop';
  for (const bin of ['pi', 'claude']) {
    const env = await derive({ PATH: '/inherited/bin', PF_CONTAINER_ENGINE: 'docker' }, cfg,
      { capsuleDir: '/c', laneDir: lane, stepID: 'build', spawnN: 1, round: 3 }, bin);
    assert.equal(env.PF_CONTAINER_ENGINE, 'podman', `${bin}: the daemon's answer, never the inherited copy`);
  }
});

test('TestStepEnvInjectedOnBothHarnesses', { timeout: 10_000 }, async () => {
  const base: Record<string, string> = { PATH: '/inherited/bin', PF_ROUND: '99' };
  for (const k of ['PF_PYTHON', 'PF_CAPSULE', 'PF_LANE_DIR', 'PF_SHARED_DIR', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV']) {
    base[k] = `/inherited/${k}`;
  }
  const cfg = {
    stepEnv: (): StepEnv => ({
      ...bare, commandPath: '/opt/pf/bin:/usr/bin', pfDir: '/srv/pf', python: '/usr/bin/python3.12', hub: 'public',
      hubServer: 'http://srv.example:8080', deployEnv: '/cfg/deploy-public.env',
    }),
  };
  // neither harness binary resolves on the inherited PATH: no harness directory goes in
  const want: Record<string, string> = {
    PATH: '/srv/pf:/opt/pf/bin:/usr/bin', PF_ROUND: '3', PF_PYTHON: '/usr/bin/python3.12', PF_CAPSULE: '/c',
    PF_LANE_DIR: '/c/workflows/develop', PF_SHARED_DIR: '/c/workflows/_shared', PF_CELL: 'public',
    PF_CELL_SERVER: 'http://srv.example:8080', PF_DEPLOY_ENV: '/cfg/deploy-public.env',
    TMPDIR: stepTMPLink('/c'),
  };
  for (const bin of ['pi', 'claude']) {
    const env = await derive(base, cfg, { capsuleDir: '/c', laneDir: '/c/workflows/develop', spawnN: 1, round: 3 }, bin);
    for (const [k, v] of Object.entries(want)) assert.equal(env[k], v, `${bin}: ${k}`);
  }
});

test('TestStepEnvAbsentWithoutSource', { timeout: 10_000 }, async () => {
  for (const bin of ['pi', 'claude']) {
    const env = await derive({ PATH: '/inherited/bin' }, {}, { capsuleDir: '/c', spawnN: 1 }, bin);
    assert.equal(env.PF_CAPSULE, '/c', bin);
    assert.equal(env.PATH, '/inherited/bin', bin);
    for (const k of ['PF_COMMAND_PATH', 'PF_VERIFY_DAEMON', 'PF_VERIFY_BOOT', 'PF_ROUND', 'PF_PYTHON', 'PF_LANE_DIR',
      'PF_SHARED_DIR', 'PF_CELL', 'PF_CELL_SERVER', 'PF_DEPLOY_ENV', 'PF_STEP', 'PF_SPAWN']) {
      assert.equal(k in env, false, `${bin}: ${k} present with no source`);
    }
  }
});

test('stepEnvAdditions: dispatch identity and params (stepenv.go:336-341)', { timeout: 10_000 }, async () => {
  const add = await stepEnvAdditions({}, {
    capsuleDir: '/c', stepID: 'build', spawnN: 4, params: { zeta: '1', image: 'golang:1.24', pi_subagents: 'on' },
  }, 'pi', '');
  assert.deepEqual(Object.entries(add), [
    ['TMPDIR', stepTMPLink('/c')], ['PF_CAPSULE', '/c'], ['PF_STEP', 'build'], ['PF_SPAWN', '4'],
    ['PF_COMMIT_TRAILER', 'Co-Authored-By: default model via pi <noreply@polyforge.invalid>'],
    ['PF_PARAM_IMAGE', 'golang:1.24'], ['PF_PARAM_PI_SUBAGENTS', 'on'], ['PF_PARAM_ZETA', '1'],
  ]);
  // a named step without a spawn ordinal states neither
  const none = await stepEnvAdditions({}, { stepID: 'build', spawnN: 0 }, 'pi', '');
  assert.deepEqual(none, {});
});

test('TestToolWindowEnvFollowsDeclaredWindow', { timeout: 10_000 }, () => {
  const cfg = { toolWindowMs: 20 * 60_000 };
  assert.equal(stepToolWindowMs(cfg, { toolWindowMs: 0 }), 1_200_000);
  assert.equal(stepToolWindowMs(cfg, {}), 1_200_000);
  assert.equal(stepToolWindowMs(cfg, { toolWindowMs: 90 * 60_000 }), 5_400_000);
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

test('managed agy step and task environments append both switches without inheriting station credentials', { timeout: 10_000 }, () => {
  const base = {
    PATH: '/usr/bin', HOME: '/shared-home', LANG: 'C.UTF-8', AIHUB_API_KEY: 'hub-secret', PF_STATION_PASSWORD: 'pw',
    AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0',
  };
  const agy = agyStepEnv({ base, secrets: ['hub-secret'], additions: {
    PF_STEP: 'verify', PF_STEP_TOKEN: 'pfst_fixture', AGY_CLI_DISABLE_AUTO_UPDATE: '0',
  } });
  assert.equal(agy.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, '1');
  assert.equal(agy.AGY_CLI_DISABLE_AUTO_UPDATE, '1');
  assert.equal(agy.HOME, '/shared-home');
  assert.equal(agy.PF_STEP_TOKEN, 'pfst_fixture');
  assert.equal('AIHUB_API_KEY' in agy, false);
  assert.equal('PF_STATION_PASSWORD' in agy, false);
  assert.equal(daemonEnvAllowed('AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false);
  assert.equal(daemonEnvAllowed('AGY_CLI_DISABLE_AUTO_UPDATE'), false);
  const pi = stepEnv({ base, secrets: ['hub-secret'], additions: { PF_STEP: 'verify' } });
  assert.equal('AGY_CLI_FORCE_FILE_TOKEN_STORAGE' in pi, false);
  assert.equal('AGY_CLI_DISABLE_AUTO_UPDATE' in pi, false);
});
