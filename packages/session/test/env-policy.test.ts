import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeDispatch, launchEnvironment, piDispatch } from '../src/driver.ts';
import { registerPolicy, type PolicyPi } from '../src/pi-extensions/policy/index.ts';
import { childArgs } from '../src/pi-extensions/subagents/runtime.ts';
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
