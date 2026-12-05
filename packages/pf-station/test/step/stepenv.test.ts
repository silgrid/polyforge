// stepenv (polyforge#286 dev.29 E1; Go: internal/polyforge/daemon/stepenv_test.go): the Cell-owned step environment
// — the live command_path, the station's pf directory and interpreter, the Cell's facts (name, server, deploy file
// beside its config file) and the all-Cells targets read live — and the command PATH the station's in-process
// commands share with it. Function level: the TS station hands the Cell's facts in (CellEnvSource).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EnvCellTargets, EnvPython } from '@polyforge/pf-engine/spawn';
import { stepEnvVars, stepPath, type CellTarget } from '@polyforge/pf-engine/runtime/proc';
import { cellStepEnv, commandEnv, commandPathNow, stepPathNow, type CellEnvSource } from '../../src/step/index.ts';

const T = { timeout: 30_000 };

function source(over: Partial<CellEnvSource> = {}): CellEnvSource & { path: string } {
  const s: CellEnvSource & { path: string } = {
    path: '',
    commandPath(): string {
      return s.path;
    },
    pfDir: '/station/bin',
    python: '',
    profile: '',
    server: '',
    configPath: '',
    cellTargets: null,
    containerEngine: '',
    apiKey: () => 'hub-key',
    env: process.env,
    ...over,
  };
  return s;
}

/** Runs fn with env vars set, restoring them after. */
async function withEnv(vars: Record<string, string>, fn: () => Promise<void> | void): Promise<void> {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test('TestStepEnvIsTheCommandPathSource: the step env and the command env read the live command path', T, async (t) => {
  const xdg = mkdtempSync(join(tmpdir(), 'pf-e1-'));
  t.after(() => rmSync(xdg, { recursive: true, force: true }));
  await withEnv({ XDG_CONFIG_HOME: xdg }, async () => {
    const s = source({ python: '/usr/bin/python3.12' });
    s.path = '/opt/pf/bin:/usr/bin';
    const env = cellStepEnv(s);
    assert.equal(env.commandPath, '/opt/pf/bin:/usr/bin');
    assert.equal(env.pfDir, '/station/bin');
    assert.equal(env.python, '/usr/bin/python3.12');
    assert.deepEqual(Object.entries(stepEnvVars(env)).map(([k, v]) => `${k}=${v}`), [
      EnvPython + '=/usr/bin/python3.12', 'PF_CELL=default', 'PF_CELL_SERVER=', 'PF_DEPLOY_ENV=' + join(xdg, 'polyforge', 'deploy.env'), 'PF_CELL_TARGETS=',
    ]);
    assert.equal(await stepPathNow(s), '/station/bin:/opt/pf/bin:/usr/bin');
    assert.equal(commandEnv(s).PATH, '/opt/pf/bin:/usr/bin');
    s.path = '/moved/bin';
    assert.equal(cellStepEnv(s).commandPath, '/moved/bin');
    assert.equal(commandEnv(s).PATH, '/moved/bin');
    assert.ok(!Object.values(commandEnv({ ...s, env: { ...process.env, LEAK: 'hub-key' } })).includes('hub-key'), 'the command env carries no secret value');
  });
});

test("command_path unset: the commands and a step run under the PATH of the environment the station hands its engine, never the process's own", T, async () => {
  // the station's engine environment: mise's shims first (apps/workstation/service/src.ts withMiseShims) and its directories
  const engineEnv = { ...process.env, PATH: '/engine/mise/shims:/usr/bin:/bin', MISE_DATA_DIR: '/engine/mise' };
  await withEnv({ PATH: '/process/own/bin:' + process.env.PATH }, async () => {
    const s = source({ env: engineEnv });
    assert.equal(commandPathNow(s), engineEnv.PATH);
    assert.equal(commandEnv(s).PATH, engineEnv.PATH);
    assert.equal(commandEnv(s).MISE_DATA_DIR, '/engine/mise');
    const env = cellStepEnv(s);
    assert.equal(env.commandPath, '');
    assert.equal(await stepPath(env, 'pi'), '');
    assert.equal(await stepPathNow(s), engineEnv.PATH);
  });
});

test('TestStepEnvAsksTheLiveCellTargetsSource: the all-Cells targets come from the live source, one line per Cell', T, () => {
  const rows: CellTarget[] = [
    { profile: 'default', server: 'http://in.example:8080', deployEnv: '/cfg/deploy.env' },
    { profile: 'public', server: 'http://pub.example:8080', deployEnv: '/cfg/deploy-public.env' },
  ];
  let next = rows;
  const s = source({ cellTargets: () => next });
  const env = cellStepEnv(s);
  assert.deepEqual(env.cellTargets, rows);
  assert.equal(stepEnvVars(env)[EnvCellTargets], 'default\thttp://in.example:8080\t/cfg/deploy.env\npublic\thttp://pub.example:8080\t/cfg/deploy-public.env');
  next = rows.slice(0, 1);
  assert.deepEqual(cellStepEnv(s).cellTargets, rows.slice(0, 1));
  const bare = cellStepEnv(source());
  assert.equal(bare.cellTargets?.length ?? 0, 0);
  assert.equal(stepEnvVars(bare)[EnvCellTargets], '');
});

test('TestStepEnvCarriesCellFacts: PF_CELL, PF_CELL_SERVER and PF_DEPLOY_ENV beside the Cell file', T, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pf-e1-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cases: Array<[string, string, string, string, string]> = [
    ['named cell', 'public', join(dir, 'cli-public.toml'), 'public', join(dir, 'deploy-public.env')],
    ['default cell', '', join(dir, 'cli.toml'), 'default', join(dir, 'deploy.env')],
    ['no config path: the documented default', '', '', 'default', join(dir, 'polyforge', 'deploy.env')],
  ];
  await withEnv({ XDG_CONFIG_HOME: dir }, () => {
    for (const [name, profile, configPath, wantCell, wantEnv] of cases) {
      const env = cellStepEnv(source({ profile, server: 'http://hub.example:8080', configPath }));
      assert.deepEqual([env.cell, env.cellServer, env.deployEnv], [wantCell, 'http://hub.example:8080', wantEnv], name);
      const vars = stepEnvVars(env);
      assert.deepEqual([vars.PF_CELL, vars.PF_CELL_SERVER, vars.PF_DEPLOY_ENV], [wantCell, 'http://hub.example:8080', wantEnv], name);
    }
  });
});
