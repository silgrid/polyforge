// carries: packages/session/src/harnesses.ts
// set/unset and present/absent only, never a value.
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { cli, marshal } from '../../contract/index.ts';
import { claudeVersionAtLeast, createHarnesses, minimumHarnessVersions, type HarnessCell } from '../src/harnesses.ts';
import { pathWithout } from '../../../test/ts/path.mts';

const timeout = 60_000;
const minimum = minimumHarnessVersions.claude;
const refusedSuffix = ' — claude steps are refused until it is fixed';

async function tempDir(t: TestContext, prefix = 'pf-hf-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t: TestContext, vars: Record<string, string | undefined>) {
  for (const [name, value] of Object.entries(vars)) {
    const old = process.env[name];
    t.after(() => { if (old === undefined) delete process.env[name]; else process.env[name] = old; });
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
}

/** claudeConfigDir() follows process.env.HOME. */
async function tempHome(t: TestContext) {
  const home = await tempDir(t, 'pf-hf-home-');
  const ccDir = join(home, '.claude');
  await mkdir(ccDir, { recursive: true });
  setEnv(t, { HOME: home });
  return { home, ccDir, writeSettings: (body: string) => writeFile(join(ccDir, 'settings.json'), body, { mode: 0o600 }) };
}

async function harnessesFor(t: TestContext) {
  const harnesses = createHarnesses({ workspace: await tempDir(t, 'pf-hf-ws-') }, undefined, undefined, undefined,
    { env: { ...process.env, PATH: pathWithout('agy') } });
  t.after(() => harnesses.close());
  return harnesses;
}

const cellOf = (over: Partial<HarnessCell>): HarnessCell => ({
  piBin: '/nonexistent/pi', claudeBin: '/nonexistent/claude', harnessRoot: '/nonexistent/root',
  profile: '', ...over,
});

/** Appends one line to `count` per run. */
async function fakeClaude(dir: string, name: string, line: string, count: string) {
  const bin = join(dir, name);
  await writeFile(bin, `#!/bin/sh\necho x >> '${count}'\necho '${line}'\n`, { mode: 0o755 });
  return bin;
}

const runs = async (count: string) => (await readFile(count, 'utf8').catch(() => '')).split('\n').filter(Boolean).length;

/** Equal only when no key is unknown or zero-but-set. */
function assertWireShape(status: cli.HarnessStatus) {
  assert.deepEqual(JSON.parse(marshal(cli.HarnessStatus, status)), JSON.parse(JSON.stringify(status)));
}

test('TestHarnessStatusesNeverCarryValues: claude found and verified, set/unset only, --version once per binary revision', { timeout }, async t => {
  const dir = await tempDir(t);
  const count = join(dir, 'count');
  const bin = await fakeClaude(dir, 'claude', `${minimum} (Claude Code)`, count);
  await tempHome(t);
  setEnv(t, { ANTHROPIC_API_KEY: undefined, ANTHROPIC_AUTH_TOKEN: 'env-SENTINEL', ANTHROPIC_BASE_URL: undefined });
  const harnesses = await harnessesFor(t);
  const cell = cellOf({ claudeBin: bin, harnessRoot: dir });

  const [hs] = await Promise.all([harnesses.statuses(cell), harnesses.statuses(cell)]);
  const cl = hs.claude;
  assert.equal(cl.found, true);
  assert.equal(cl.path, bin);
  assert.equal(cl.version, minimum);
  assert.equal(cl.min_version, minimum);
  assert.equal(cl.verified, true);
  assert.equal(cl.version_error, undefined);
  assert.equal(cl.auth_token_env, 'set');
  assert.equal(cl.api_key_env, 'unset');
  assert.equal(cl.base_url_env, 'unset');
  assert.equal(cl.background_tasks, 'on for steps (the step waits for them), disabled for tasks (CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1)');
  assert.equal(hs.pi.found, false, 'a missing pi binary reported found');
  assert.equal(hs.pi.bin, '/nonexistent/pi');
  assert.equal(hs.antigravity.found, false, 'a missing agy binary reported found');
  assert.equal(hs.antigravity.bin, 'agy');
  assert.equal(cl.settings_env, undefined, 'no settings.json: the entry should be shapeless');
  assert.ok(!JSON.stringify(hs).includes('SENTINEL'), 'status carries a credential value');
  assertWireShape(hs.pi);
  assertWireShape(hs.antigravity);
  assertWireShape(cl);

  await harnesses.statuses(cell);
  assert.equal(await runs(count), 1);

  // A new mtime/ctime is probed again; one older than the minimum is found, not verified.
  await new Promise(resolve => setTimeout(resolve, 20));
  await fakeClaude(dir, 'claude', '2.1.325 (Claude Code)', count);
  const older = (await harnesses.statuses(cell)).claude;
  assert.equal(await runs(count), 2);
  assert.equal(older.version, '2.1.325');
  assert.equal(older.min_version, minimum);
  assert.equal(older.verified, undefined, 'verified is omitted when false (Go omitempty)');
  assertWireShape(older);

  const broken = join(dir, 'broken');
  await writeFile(broken, '#!/bin/sh\nexit 3\n', { mode: 0o755 });
  const failed = (await harnesses.statuses(cellOf({ claudeBin: broken, harnessRoot: dir }))).claude;
  assert.equal(failed.found, true);
  assert.equal(failed.version, undefined);
  assert.equal(failed.version_error, 'claude --version: exit status 3');
  assert.equal(failed.verified, undefined);

  const missing = (await harnesses.statuses(cellOf({ claudeBin: '/nonexistent/claude' }))).claude;
  assert.equal(missing.found, false, 'a missing claude binary reported found');
  assert.equal(missing.version, undefined);
  assert.equal(missing.min_version, undefined);
});

test('statuses: the binaries resolve on PATH as exec.LookPath does (bare name searched, empty names default)', { timeout }, async t => {
  const dir = await tempDir(t);
  const count = join(dir, 'count');
  const bin = await fakeClaude(dir, 'claude', `${minimum} (Claude Code)`, count);
  const notExecutable = join(dir, 'pi');
  await writeFile(notExecutable, '#!/bin/sh\n', { mode: 0o644 });
  await tempHome(t);
  setEnv(t, { PATH: `relative-dir:${dir}` });
  const harnesses = await harnessesFor(t);
  const hs = await harnesses.statuses(cellOf({ piBin: '', claudeBin: '', harnessRoot: dir }));
  assert.equal(hs.claude.bin, 'claude');
  assert.equal(hs.claude.found, true);
  assert.equal(hs.claude.path, bin);
  assert.equal(hs.pi.bin, 'pi');
  assert.equal(hs.pi.found, false, 'a file without the execute bit is not found');
  assert.equal(hs.pi.path, undefined);
});

test('TestClaudeConfigFacts: the operator settings.json env facts, harness dirs, warnings and rule counts, never a value', { timeout }, async t => {
  const root = await tempDir(t);
  const { ccDir, writeSettings } = await tempHome(t);
  const settings = join(ccDir, 'settings.json');
  setEnv(t, { ANTHROPIC_AUTH_TOKEN: undefined });
  const harnesses = await harnessesFor(t);
  const probe = async () => (await harnesses.statuses(cellOf({ harnessRoot: root }))).claude;

  let cl = await probe();
  assert.equal(cl.settings_env, undefined);
  assert.equal(cl.settings_warning, undefined);
  assert.equal(cl.settings_permissions, undefined);
  assert.deepEqual(cl.harness_dirs, {
    step_agent: { path: join(root, 'step-agent'), exists: false },
    step_agent_sessions: { path: join(root, 'step-agent-sessions'), exists: false },
    claude_config: { path: ccDir, exists: true },
  });

  const token = 'sk-ant-oat01-SENTINEL-171';
  await writeSettings(JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: 'https://gw.example' } }));
  cl = await probe();
  assert.deepEqual(cl.settings_env, {
    ANTHROPIC_AUTH_TOKEN: 'set', ANTHROPIC_API_KEY: 'unset', ANTHROPIC_BASE_URL: 'set', CLAUDE_CODE_OAUTH_TOKEN: 'unset',
    CLAUDE_CONFIG_DIR: 'unset', BASH_DEFAULT_TIMEOUT_MS: 'unset', BASH_MAX_TIMEOUT_MS: 'unset',
  });
  assert.equal(cl.settings_warning, 'OAuth token (sk-ant-oat01-, a `claude setup-token` mint) paired with a gateway BASE_URL — ' +
    'that combination is rejected by Claude Code: use either the official API with no BASE_URL, or a gateway token; ' +
    "this is the doctor's pairing clause");
  assert.deepEqual(cl.settings_permissions, { deny: 0, ask: 0 });
  assert.ok(!JSON.stringify(cl).includes('SENTINEL'), 'the facts carry the token value');
  assertWireShape(cl);

  // The official pair: an oat token, no BASE_URL.
  await writeSettings(JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: token } }));
  assert.equal((await probe()).settings_warning, undefined);

  // A CLAUDE_CONFIG_DIR in the env block would move the steps' sessions.
  await writeSettings('{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CONFIG_DIR":"/cfg"}}');
  const configDirWarning = `the env block of ${settings} sets CLAUDE_CONFIG_DIR: remove it — claude steps run on ${ccDir} ` +
    'and the daemon reads their sessions there, while the env block value would move them';
  assert.equal((await probe()).settings_warning, configDirWarning);

  await writeSettings(JSON.stringify({ env: { ANTHROPIC_AUTH_TOKEN: token, ANTHROPIC_BASE_URL: 'https://gw', CLAUDE_CONFIG_DIR: '/cfg' } }));
  const both = (await probe()).settings_warning ?? '';
  assert.ok(both.includes('rejected') && both.includes(`; ${configDirWarning}`), both);

  // The adapter's own switches: the same value is harmless.
  await writeSettings('{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC":"1","DISABLE_AUTOUPDATER":"1"}}');
  assert.equal((await probe()).settings_warning, undefined);
  await writeSettings('{"env":{"ANTHROPIC_AUTH_TOKEN":"tok-SENTINEL","CLAUDE_CODE_ENABLE_TASKS":"true","CLAUDE_CODE_HARBOR_KITE":"1",' +
    '"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"3","CLAUDE_CODE_STARTUP_FAILURE_RESULTS":"0"}}');
  // In the adapter's order, never their values.
  assert.equal((await probe()).settings_warning, `the env block of ${settings} sets CLAUDE_CODE_HARBOR_KITE, ` +
    'CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH, CLAUDE_CODE_STARTUP_FAILURE_RESULTS, CLAUDE_CODE_ENABLE_TASKS to another value ' +
    "than the claude adapter's: the env block wins over the step's environment, so claude steps lose that switch — " +
    "remove the key or give it the adapter's value");

  await writeSettings('{"env":{"BASH_DEFAULT_TIMEOUT_MS":"900000"},"permissions":{"allow":["Bash"],' +
    '"deny":["Read(**/.env)","WebFetch"],"ask":["Bash(git push:*)"]},"sandbox":{"enabled":true}}');
  cl = await probe();
  assert.equal(cl.settings_env?.BASH_DEFAULT_TIMEOUT_MS, 'set');
  assert.equal(cl.settings_env?.BASH_MAX_TIMEOUT_MS, 'unset');
  assert.deepEqual(cl.settings_permissions, { deny: 2, ask: 1 });
  assert.equal(cl.settings_warning, `${settings} turns sandbox.enabled on: claude steps' Bash then runs in Claude Code's ` +
    "sandbox too, which may refuse a step's writes or network");
  assertWireShape(cl);

  await writeSettings('{"env":{},"permissions":{"deny":"Read","ask":["x"]},"sandbox":true}');
  cl = await probe();
  assert.deepEqual(cl.settings_permissions, { deny: 0, ask: 1 });
  assert.equal(cl.settings_warning, undefined);

  await writeSettings('{not json');
  cl = await probe();
  assert.equal(cl.settings_env, undefined);
  assert.equal(cl.settings_permissions, undefined);
  const torn = cl.settings_warning ?? '';
  assert.ok(torn.startsWith('the claude settings.json ') && torn.includes('does not parse') && torn.endsWith(refusedSuffix), torn);

  await writeSettings('{"model":"x"}');
  cl = await probe();
  assert.equal(cl.settings_env?.ANTHROPIC_AUTH_TOKEN, 'unset');
  assert.equal(cl.settings_warning, undefined);

  await writeSettings('{"env":{"ANTHROPIC_AUTH_TOKEN":"eyJ-SENTINEL-NOT-oat01"}}');
  cl = await probe();
  assert.equal(cl.settings_env?.ANTHROPIC_AUTH_TOKEN, 'set');
  assert.equal(cl.settings_warning, undefined);
  assert.ok(!JSON.stringify(cl).includes('SENTINEL'));

  await mkdir(join(root, 'step-agent'));
  assert.equal((await probe()).harness_dirs?.step_agent?.exists, true, 'the created step-agent dir is reported missing');
});

test('TestClaudeVersionAtLeast: a minimum, not an allowlist — re-based on the one Claude minimum', { timeout }, () => {
  assert.equal(minimum, '2.1.326');
  const table: Record<string, boolean> = {
    '2.1.326': true, '2.1.327': true, '2.2.0': true, '3.0.0': true, '2.1.326.1': true, '10.0.0': true,
    '2.1.325': false, '2.1.296': false, '2.0.999': false, '1.9.999': false, '2.1': false,
    '': false, abc: false, '2.1.x': false, 'v2.1.326': false, '2..1': false,
  };
  for (const [v, want] of Object.entries(table)) assert.equal(claudeVersionAtLeast(v, minimum), want, `claudeVersionAtLeast(${JSON.stringify(v)})`);
  // Shorter versions are padded with zeros.
  assert.equal(claudeVersionAtLeast('2.1.326', 'x'), false);
  assert.equal(claudeVersionAtLeast('2.1', '2.1.0'), true);
});

test('TestW85HarnessCellFacts: pi credential set/unset, config roots, no per-Cell credential source, claude login present/absent', { timeout }, async t => {
  const root = await tempDir(t);
  const { ccDir } = await tempHome(t);
  await mkdir(join(root, 'step-agent'));
  const auth = join(root, 'step-agent', 'auth.json');
  await writeFile(auth, '{"sub2api":{"key":"sk-SENTINEL-W85"}}', { mode: 0o600 });
  const harnesses = await harnessesFor(t);
  const cell = cellOf({ harnessRoot: root });

  let hs = await harnesses.statuses(cell);
  assert.equal(hs.pi.config_root, join(root, 'step-agent'));
  assert.equal(hs.pi.credential, 'set');
  assert.equal(hs.claude.config_root, ccDir);
  assert.equal(hs.claude.credentials_file, 'absent');

  await unlink(auth);
  assert.equal((await harnesses.statuses(cell)).pi.credential, 'unset');

  await writeFile(join(ccDir, '.credentials.json'), '{"claudeAiOauth":{"accessToken":"sk-SENTINEL-W85-cred"}}', { mode: 0o600 });
  hs = await harnesses.statuses(cell);
  assert.equal(hs.claude.credentials_file, 'present');
  assert.ok(!JSON.stringify(hs).includes('SENTINEL'), 'the harness facts carry a credential value');

  // Every Cell uses the Settings › Harness credentials.
  const named = await harnesses.statuses(cellOf({ harnessRoot: root, profile: 'beta' }));
  for (const h of [named.pi, named.claude]) {
    assert.ok(!('source' in h) && !('source_kind' in h), JSON.stringify(h));
    assertWireShape(h);
  }
  assert.deepEqual([named.claude.config_root, named.claude.credentials_file], [ccDir, 'present']);
});

test('TestW41ReloadedClaudeBinReachesBothDaemonConsumers (the harness-view half): each read takes the Cell\'s claude_bin now', { timeout }, async t => {
  const dir = await tempDir(t);
  const count = join(dir, 'count');
  const a = await fakeClaude(dir, 'claude-a', 'claude-a', count);
  const b = await fakeClaude(dir, 'claude-b', 'claude-b', count);
  await tempHome(t);
  const harnesses = await harnessesFor(t);
  const cell = cellOf({ claudeBin: a, harnessRoot: dir });
  let cl = (await harnesses.statuses(cell)).claude;
  assert.deepEqual([cl.bin, cl.path, cl.version], [a, a, 'claude-a']);
  cell.claudeBin = b;
  cl = (await harnesses.statuses(cell)).claude;
  assert.deepEqual([cl.bin, cl.path, cl.version, cl.verified], [b, b, 'claude-b', undefined]);
  assert.equal(await runs(count), 2);
});
