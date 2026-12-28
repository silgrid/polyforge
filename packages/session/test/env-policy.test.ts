import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { agyCommandEnv, agyManagedEnv } from '@polyforge/contract';
import { claudeDispatch, launchEnvironment, piDispatch } from '../src/driver.ts';
import { registerPolicy, type PolicyPi } from '../src/pi-extensions/policy/index.ts';
import { childArgs } from '../src/pi-extensions/subagents/runtime.ts';
import { daemonEnvAllowed } from '../src/runtime/proc/env.ts';
import { BUILTIN_PROFILES, loadProfiles } from '../src/pi-extensions/subagents/profiles.ts';

const step = { kind: 'step', env: { PF_STEP: 'verify' }, secrets: ['excluded'] } as const;

test('only interactive profiles inherit unlisted variables and the two harnesses keep their own exclusions', () => {
  const base = { HOME: '/tmp', CUSTOM: 'local', PF_STATION_PASSWORD: 'test', LANG: 'excluded', NODE_ENV: 'test', PI_CODING_AGENT_DIR: 'local' };
  const interactive = { kind: 'interactive' } as const;
  assert.deepEqual(launchEnvironment('claude', interactive, base), { HOME: '/tmp', LANG: 'excluded', CUSTOM: 'local' });
  assert.equal(launchEnvironment('pi', interactive, base).NODE_ENV, 'test');
  assert.deepEqual(launchEnvironment('pi', step, base, { PI_LOCAL: 'yes', PF_STEP: 'no' }), { HOME: '/tmp', PI_LOCAL: 'yes', PF_STEP: 'verify' });
  assert.deepEqual(launchEnvironment('claude', step, base), { HOME: '/tmp', PF_STEP: 'verify' });
  const withWorkspaces = { HOME: '/tmp', PF_STATION_WORKSPACES: '["/stale"]' };
  assert.deepEqual(launchEnvironment('pi', step, withWorkspaces), { HOME: '/tmp', PF_STEP: 'verify' });
  assert.deepEqual(launchEnvironment('pi', { ...step, env: { PF_STEP: 'verify', PF_STATION_WORKSPACES: '["/workspace/osp-ws"]' } }, withWorkspaces),
    { HOME: '/tmp', PF_STEP: 'verify', PF_STATION_WORKSPACES: '["/workspace/osp-ws"]' });
  assert.throws(() => launchEnvironment('pi', { ...step, env: { PF_UNLISTED: 'no' } }, base));
});

test('step profiles share the policy but allow evidence outside read-only repositories', async t => {
  const root = mkdtempSync(join(tmpdir(), 'session-policy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'repos'));
  const restricted = { ...step, access: { files: 'read-only', network: 'open' } } as const;
  const launch = piDispatch(restricted, root);
  const handlers = new Map<string, Function>();
  registerPolicy({ on: (event: string, fn: Function) => handlers.set(event, fn) } as unknown as PolicyPi, launch.env, root);
  const write = (path: string) => handlers.get('tool_call')!({ toolName: 'write', input: { path } }, { cwd: root });
  assert.equal((await write('repos/change'))?.block, true);
  assert.equal(await write('evidence'), undefined);
  assert.ok(claudeDispatch(restricted, root).some(arg => arg.includes('WebFetch')));
});

test('step subagents load only builtins and keep context-file flags off', () => {
  const catalog = loadProfiles('/unused', true);
  assert.deepEqual(catalog.profiles, BUILTIN_PROFILES);
  assert.equal(catalog.dir, '');
  const args = childArgs({ sessionDir: '/unused', agentId: 'a', profile: BUILTIN_PROFILES.get('general-purpose')! });
  assert.equal(args.includes('--no-context-files'), false);
  for (const flag of ['--no-extensions', '--no-skills', '--offline']) assert.ok(args.includes(flag), flag);
});

test('managed agy launches append both switches without changing Pi/Claude or widening the step allow-list', () => {
  const base = {
    HOME: '/tmp/home', PATH: '/usr/bin', CUSTOM: 'local', PF_STATION_PASSWORD: 'station-secret',
    PI_WEB_PASSWORD: 'web-secret', CLAUDECODE: '1', AIHUB_API_KEY: 'hub-secret', RENAMED: 'hub-secret',
  };
  const forced = { ...base, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0', AGY_CLI_DISABLE_AUTO_UPDATE: '0' };
  const switches = (env: Record<string, unknown>) => [env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, env.AGY_CLI_DISABLE_AUTO_UPDATE];
  assert.deepEqual(agyManagedEnv, { AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '1' });
  assert.equal(daemonEnvAllowed('AGY_CLI_FORCE_FILE_TOKEN_STORAGE'), false);
  assert.equal(daemonEnvAllowed('AGY_CLI_DISABLE_AUTO_UPDATE'), false);

  const piInteractive = launchEnvironment('pi', { kind: 'interactive' }, base);
  const claudeInteractive = launchEnvironment('claude', { kind: 'interactive' }, base);
  for (const env of [piInteractive, claudeInteractive]) {
    assert.equal(env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE, undefined);
    assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
  }
  const agyInteractive = launchEnvironment('antigravity',
    { kind: 'interactive', env: { PF_BUTLER_TOKEN: 'butler-token', AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '0' } }, forced);
  assert.deepEqual(switches(agyInteractive), ['1', '1']);
  assert.equal(agyInteractive.PF_BUTLER_TOKEN, 'butler-token');
  assert.equal(agyInteractive.PF_STATION_PASSWORD, undefined);
  assert.equal(agyInteractive.PI_WEB_PASSWORD, undefined);
  assert.equal(agyInteractive.HOME, '/tmp/home');

  const agyStep = launchEnvironment('antigravity',
    { kind: 'step', env: { PF_STEP: 'verify', PF_STEP_TOKEN: 'pfst_fixture' }, secrets: ['hub-secret'] }, forced, { PF_UNLISTED: 'no' });
  assert.deepEqual(switches(agyStep), ['1', '1']);
  assert.deepEqual(Object.keys(agyStep).sort(), ['AGY_CLI_DISABLE_AUTO_UPDATE', 'AGY_CLI_FORCE_FILE_TOKEN_STORAGE', 'HOME', 'PATH', 'PF_STEP', 'PF_STEP_TOKEN']);
  assert.equal('AIHUB_API_KEY' in agyStep, false);
  assert.equal('RENAMED' in agyStep, false);
  assert.equal('CUSTOM' in agyStep, false);

  const agyTask = launchEnvironment('antigravity', { kind: 'task', env: { PF_TASK_ID: 'task_1' }, secrets: ['hub-secret'] }, forced);
  assert.deepEqual(switches(agyTask), ['1', '1']);
  assert.equal('PF_TASK_ID' in agyTask, true);
  assert.equal('AIHUB_API_KEY' in agyTask, false);

  const direct = agyCommandEnv(forced, { LC_ALL: 'C' });
  assert.deepEqual(switches(direct), ['1', '1']);
  assert.equal(direct.HOME, '/tmp/home');
  assert.equal(direct.PF_STATION_PASSWORD, undefined);
  assert.equal(direct.PI_WEB_PASSWORD, undefined);
  assert.equal(direct.CLAUDECODE, undefined);
  assert.equal(direct.LC_ALL, 'C');
});
