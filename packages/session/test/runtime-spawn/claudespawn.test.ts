import { ClaudeNoInbox, claudeIsolationEnv, claudeStepEnv } from '@polyforge/contract/host';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  claudeBashTimeouts, claudeBashTimeoutEnv, claudeIsolationArgs,
  claudeToolArgs, withEnv,
} from '../../src/runtime/spawn/index.ts';
import { readClaudeSettingsEnv } from '@polyforge/settings/service';
import { claudeHome, setEnv, tempDir } from './helpers.ts';
import { launchEnvironment } from '../../src/driver.ts';

const T = { timeout: 30_000 };
function clearBashTimeoutEnv(t: TestContext): void {
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: undefined, BASH_MAX_TIMEOUT_MS: undefined });
}

test('command_path unset: a claude step\'s PATH is that of the environment the station hands the runtime', T, async (t) => {
  await claudeHome(t);
  const baseEnv = { ...process.env, PATH: `/fake/home/.local/bin:${process.env.PATH ?? ''}`, CLAUDECODE: '1' };
  const cmd = { env: launchEnvironment('claude', { kind: 'step', env: claudeStepEnv() }, baseEnv) };
  assert.equal(cmd.env.PATH, baseEnv.PATH);
  assert.equal('CLAUDECODE' in cmd.env, false, 'the claude rule still drops the inherited marker');
});

test('TestClaudeEnvStripsInheritedClaudeCode: markers, switches and CLAUDE_CONFIG_DIR never inherited; the adapter own once', T, async (t) => {
  await claudeHome(t);
  setEnv(t, {
    CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1', CLAUDE_CODE_SSE_PORT: '1234',
    CLAUDE_CONFIG_DIR: '/cfg', ANTHROPIC_BASE_URL: 'http://x',
  });
  const cmd = { env: launchEnvironment('claude', { kind: 'step', env: claudeStepEnv() }, process.env) };
  for (const gone of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_DISABLE_BACKGROUND_TASKS', 'CLAUDE_CODE_SSE_PORT',
    'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL']) {
    assert.equal(gone in cmd.env, false, gone);
  }
  assert.equal(cmd.env.HOME, process.env.HOME);
  assert.equal(cmd.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
  assert.equal(cmd.env.CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, '1');
  assert.equal(cmd.env.CLAUDE_CODE_STARTUP_FAILURE_RESULTS, '1');
});

test('TestClaudeBashTimeoutsInjectedWhenSettingsLacksThem: 10m / window−1m, once, an inherited copy stripped', T, async (t) => {
  clearBashTimeoutEnv(t);
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '2' });
  const ccDir = await claudeHome(t);
  await mkdir(ccDir, { recursive: true });
  const settings = join(ccDir, 'settings.json');
  for (const [name, body] of [
    ['no settings.json', ''],
    ['empty env block', '{"env":{}}'],
    ['token, no timeout keys', '{"env":{"ANTHROPIC_AUTH_TOKEN":"tok","BASH_MAX_OUTPUT_LENGTH":"1"}}'],
    ['near-miss key names differ', '{"env":{"BASH_DEFAULT_TIMEOUT":"5","bash_max_timeout_ms":"5"}}'],
  ] as const) {
    await rm(settings, { force: true });
    if (body !== '') await writeFile(settings, body, { mode: 0o600 });
    for (const resume of [false, true]) {
      const env = claudeBashTimeoutEnv(await readClaudeSettingsEnv(ccDir), 0, false);
      const cmd = { env: launchEnvironment('claude', { kind: 'step', env }, process.env) };
      assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, '600000', name);
      assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, '1740000', name);
    }
  }
});

test('TestClaudeBashTimeoutsFollowToolWindow: max = Y−1m (half below 2m, ≥ 1ms), default 10m clamped', T, async (t) => {
  clearBashTimeoutEnv(t);
  await claudeHome(t);
  for (const [windowMs, def, max] of [
    [0, '600000', '1740000'], [-60_000, '600000', '1740000'], [30 * 60_000, '600000', '1740000'],
    [60 * 60_000, '600000', '3540000'], [20 * 60_000, '600000', '1140000'], [11 * 60_000, '600000', '600000'],
    [10 * 60_000 + 30_000, '570000', '570000'], [10 * 60_000, '540000', '540000'], [5 * 60_000, '240000', '240000'],
    [2 * 60_000, '60000', '60000'], [90_000, '45000', '45000'], [0.000001, '1', '1'],
  ] as const) {
    const cmd = { env: claudeBashTimeoutEnv(null, windowMs, false) };
    assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, def, `window ${windowMs}`);
    assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, max, `window ${windowMs}`);
  }
});

test('TestClaudeBashTimeoutsSettingsOverrideWins: the settings key wins key by key; a default clamps to its max', T, async (t) => {
  clearBashTimeoutEnv(t);
  setEnv(t, { BASH_DEFAULT_TIMEOUT_MS: '1', BASH_MAX_TIMEOUT_MS: '2' });
  const ccDir = await claudeHome(t);
  await mkdir(ccDir, { recursive: true });
  const settings = join(ccDir, 'settings.json');
  for (const [name, body, def, max] of [
    ['both keys', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000","BASH_MAX_TIMEOUT_MS":"3600000"}}', undefined, undefined],
    ['both keys, empty values', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"","BASH_MAX_TIMEOUT_MS":""}}', undefined, undefined],
    ['default only', '{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000"}}', undefined, '1740000'],
    ['max only, below 10m', '{"env":{"BASH_MAX_TIMEOUT_MS":"300000"}}', '300000', undefined],
    ['max only, above 10m', '{"env":{"BASH_MAX_TIMEOUT_MS":"7200000"}}', '600000', undefined],
    ['max only, not a number', '{"env":{"BASH_MAX_TIMEOUT_MS":"soon"}}', '600000', undefined],
    ['max only, zero', '{"env":{"BASH_MAX_TIMEOUT_MS":"0"}}', '600000', undefined],
  ] as const) {
    await writeFile(settings, body, { mode: 0o600 });
    const env = claudeBashTimeoutEnv(await readClaudeSettingsEnv(ccDir), 30 * 60_000, false);
    const cmd = { env: launchEnvironment('claude', { kind: 'step', env }, process.env) };
    assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, def, name);
    assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, max, name);
  }
});

test('stepenv TestClaudeBashDefaultEqualsMaxForDeclaredToolWindow: a declared window gives default = max', T, async (t) => {
  clearBashTimeoutEnv(t);
  await claudeHome(t);
  const cmd = { env: launchEnvironment('claude', { kind: 'step', env: { PF_TOOL_WINDOW_MS: '7200000', ...claudeBashTimeoutEnv(null, 120 * 60_000, true) } }, process.env) };
  assert.equal(cmd.env.BASH_DEFAULT_TIMEOUT_MS, '7140000');
  assert.equal(cmd.env.BASH_MAX_TIMEOUT_MS, '7140000');
  assert.equal(cmd.env.PF_TOOL_WINDOW_MS, '7200000', 'TestToolWindowEnvFollowsDeclaredWindow (claude half)');
  assert.deepEqual(claudeBashTimeouts(120 * 60_000, true), [7_140_000, 7_140_000]);
  assert.deepEqual(claudeBashTimeouts(120 * 60_000, false), [600_000, 7_140_000]);
});

test('the shared isolation profile: args, env switches, withEnv replaces each added name once', T, () => {
  assert.deepEqual(claudeIsolationArgs(), ['--safe-mode', '--setting-sources', 'user', '--settings', '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false}}']);
  assert.deepEqual(claudeToolArgs('Read'), ['--tools', 'Read', '--allowedTools', 'Read', '--permission-mode', 'dontAsk',
    '--permission-prompts', 'none', '--strict-mcp-config', '--disable-slash-commands']);
  const shared = { CLAUDE_CODE_HARBOR_KITE: '0', DISABLE_AUTOUPDATER: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' };
  assert.deepEqual(claudeIsolationEnv(), { ...shared, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
  assert.deepEqual(claudeStepEnv(), { ...shared, CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_STARTUP_FAILURE_RESULTS: '1', CLAUDE_CODE_ENABLE_TASKS: 'false' });
  assert.deepEqual(ClaudeNoInbox, { CLAUDE_CODE_HARBOR_KITE: '0' });
  assert.deepEqual(withEnv({ A: '1', DISABLE_AUTOUPDATER: '0', B: '2' }, { DISABLE_AUTOUPDATER: '1' }), { A: '1', B: '2', DISABLE_AUTOUPDATER: '1' });
  assert.deepEqual(Object.keys(withEnv({ A: '1', DISABLE_AUTOUPDATER: '0', B: '2' }, { DISABLE_AUTOUPDATER: '1' })), ['A', 'B', 'DISABLE_AUTOUPDATER']);
});

test('readClaudeSettingsEnv: "" and an absent file are null; no env key is {}; a null value reads ""', T, async (t) => {
  assert.equal(await readClaudeSettingsEnv(''), null);
  const dir = await tempDir(t);
  assert.equal(await readClaudeSettingsEnv(dir), null);
  await writeFile(join(dir, 'settings.json'), '{"model":"x"}');
  assert.deepEqual(await readClaudeSettingsEnv(dir), {});
  await writeFile(join(dir, 'settings.json'), 'null');
  assert.deepEqual(await readClaudeSettingsEnv(dir), {});
  await writeFile(join(dir, 'settings.json'), '{"env":{"A":"1","B":null}}');
  assert.deepEqual(await readClaudeSettingsEnv(dir), { A: '1', B: '' });
});
