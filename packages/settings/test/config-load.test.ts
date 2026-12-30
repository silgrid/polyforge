import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import * as settings from '../src/index.ts';
import { tempDir } from './config-helpers.ts';

const hub = { hub: 'demo' };
const server = 'https://demo.invalid';

test('config paths use the invocation home and absolute XDG override, even for the first write', async () => {
  const home = tempDir();
  const env = { HOME: home, XDG_CONFIG_HOME: 'relative', POLYFORGE_DATA_DIR: join(home, 'data') };
  await settings.withEnv(env, async () => {
    const path = join(home, '.config/polyforge/config.toml');
    assert.equal(settings.defaultConfigPath(), path);
    const file = settings.configFile();
    assert.deepEqual(file.read(), { host: {}, hub: {}, workspace: {} });
    assert.equal(existsSync(path), false);
    await file.update('host', { socket: '~/run/demo.sock' }, file.read('host'));
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(settings.configFile('').read().host.socket, '~/run/demo.sock');
    const other = join(home, 'other');
    await settings.withEnv({ ...env, XDG_CONFIG_HOME: other }, async () => {
      assert.equal(settings.defaultConfigPath(), join(other, 'polyforge/config.toml'));
      assert.deepEqual(settings.configFile().read().host, {});
      assert.equal(settings.resolveHost({}).socket, join(home, 'data/daemon.sock'));
    });
    assert.equal(settings.resolveHost(file.read().host).socket, join(home, 'run/demo.sock'));
  });
});

test('POLYFORGE_CONFIG_DIR names the config directory itself, ahead of the XDG override', async () => {
  const home = tempDir();
  const dir = join(home, 'state/config');
  const env = { HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), POLYFORGE_CONFIG_DIR: dir };
  await settings.withEnv(env, async () => {
    assert.equal(settings.defaultConfigPath(), join(dir, 'config.toml'));
  });
});

test('host defaults use host resources and expand only home-relative paths without changing the snapshot', () => {
  const env = { HOME: '/demo', POLYFORGE_DATA_DIR: '/data' };
  const defaults = settings.resolveHost({}, env);
  assert.deepEqual(defaults, {
    socket: '/data/daemon.sock', max_jobs: settings.defaultMaxConcurrentJobs(), max_tasks: 2,
    heavy_slots: settings.defaultMaxConcurrentBars(),
    default_models: [], step_timeout: '3h', stall_window: '30m', command_path: ['/usr/local/bin', '/usr/bin', '/bin'],
    claude_bin: 'claude', agent_language: 'en', harness_root: '/data/harness', operator_agent_dir: '/demo/.pi/agent',
    transient_error_patterns: [], model_error_patterns: [], slow_model_median: '60s', slow_model_p90: '180s', container_engine: 'docker',
  });
  const raw = { harness_root: '~/worker', operator_agent_dir: '/tools', max_jobs: 1, claude_bin: '~/bin/c' };
  assert.deepEqual(settings.resolveHost(raw, env), {
    ...defaults, harness_root: '/demo/worker', operator_agent_dir: '/tools', max_jobs: 1, claude_bin: '/demo/bin/c',
  });
  assert.equal(raw.harness_root, '~/worker');
});

test('runtime connections alone carry keys; public edits retain, rotate or clear them under whole-section CAS', async () => {
  const path = join(tempDir(), 'config.toml');
  const file = settings.configFile(path);
  const initial = await file.update(hub, { server, api_key: 'dummy#1' }, file.read(hub));
  assert.deepEqual(initial.value, { server });
  const first = file.runtime();
  assert.deepEqual(first.hub.demo, { server, api_key: 'dummy#1' });
  const edited = await file.update(hub, { user_id: 'sample' }, initial);
  assert.deepEqual(edited, file.read(hub));
  assert.equal(file.runtime().hub.demo.api_key, 'dummy#1');
  const rotated = await file.update(hub, { api_key: 'dummy#2' }, edited);
  assert.notEqual(edited.cas, rotated.cas);
  assert.deepEqual(edited.value, rotated.value);
  const before = readFileSync(path);
  await assert.rejects(file.update(hub, { max_jobs: 4 }, edited), settings.ConfigConflict);
  assert.deepEqual(readFileSync(path), before);
  assert.equal(first.hub.demo.api_key, 'dummy#1');
  assert.equal(file.runtime().hub.demo.api_key, 'dummy#2');
  assert.doesNotMatch(JSON.stringify([file.read(), edited, rotated, file.read(hub)]), /api_key|dummy/);
  await file.update(hub, { api_key: null }, rotated);
  assert.deepEqual(file.runtime(), file.read());
});

test('connection selection is independent of ambient server, key and user overrides', () => {
  const path = join(tempDir(), 'config.toml');
  writeFileSync(path, `[hub.demo]\nserver = "${server}"\nuser_id = "sample"`);
  settings.withEnv({ PF_SERVER: 'https://other.invalid', PF_API_KEY: 'dummy', PF_USER_ID: 'other' }, () => {
    assert.deepEqual(settings.configFile(path).runtime().hub, { demo: { server, user_id: 'sample' } });
  });
});

test('a hub plan contains only its active mappings; cwd selection resolves links and refuses ambiguity', async () => {
  const root = tempDir();
  const path = join(root, 'config.toml');
  const file = settings.configFile(path);
  const other = { hub: 'other' };
  const ws = { workspace: join(root, 'ws') };
  const disabled = { workspace: join(root, 'disabled') };
  mkdirSync(ws.workspace);
  const alias = join(root, 'link');
  symlinkSync(ws.workspace, alias);
  await file.update(hub, { server }, file.read(hub));
  await file.update(other, { server: 'https://other.invalid' }, file.read(other));
  const prev = await file.update(ws, { name: 'main', project: { a: hub, b: other } }, file.read(ws));
  await file.update(disabled, { name: 'paused', disabled: true, project: { c: hub } }, file.read(disabled));
  const doc = file.read();
  const plan = settings.workspacePlan(doc, 'demo');
  assert.deepEqual(plan.workspaces(), [ws.workspace]);
  assert.deepEqual(plan.projects(), ['a']);
  assert.equal(plan.workspaceFor('a'), ws.workspace);
  assert.throws(() => plan.workspaceFor('c'), { name: 'UnmappedError', message: '项目 c 的工作空间「paused」停用了：去「设置 › 工作空间」启用' });
  assert.throws(() => plan.workspaceFor('b'), settings.UnmappedError);
  assert.equal(settings.workspacePlan(doc, 'missing').isEmpty(), true);
  const index = Object.keys(doc.hub).flatMap(id => settings.indexOf(id, settings.workspacePlan(doc, id)));
  assert.equal(settings.matchCwd(index, alias, 'b', ['other']), 'other');
  assert.equal(settings.matchCwd(index, ws.workspace + '-sibling', 'a', []), null);
  assert.throws(() => settings.matchCwd(index, alias, '', []), settings.AmbiguousCwdError);
  await file.update(hub, null, file.read(hub));
  assert.deepEqual(file.read(ws).value?.project, { b: other });
  assert.deepEqual(file.read(disabled).value, { name: 'paused', disabled: true });
  await assert.rejects(file.update(ws, { name: 'overwrite' }, prev), settings.ConfigConflict);
  assert.equal(plan.workspaceFor('a'), ws.workspace);
});

test('workspace and operator directories are checked only when requested, without leaving probe files', () => {
  const root = tempDir();
  const missing = join(root, 'missing');
  assert.throws(() => settings.validateWorkspaceRoot(missing), /stat/);
  assert.equal(existsSync(missing), false);
  const file = join(root, 'auth.json');
  assert.throws(() => settings.validateOperatorAgentDir(root), /auth.json/);
  writeFileSync(file, '{}');
  settings.validateOperatorAgentDir(root);
  assert.throws(() => settings.validateWorkspaceRoot(file), /not a directory/);
  settings.validateWorkspaceRoot(root);
  assert.deepEqual(readdirSync(join(root, 'capsules')), []);
});

test('durations keep compound fractions and signed stall windows; overflow and zero nanoseconds are refused', async () => {
  const path = join(tempDir(), 'config.toml');
  const file = settings.configFile(path);
  assert.equal(settings.durationMs('1h2m.25s'), 3_720_250);
  assert.equal(settings.durationMs('-1500ms'), -1500);
  assert.throws(() => settings.durationMs('not a time'));
  const saved = await file.update('host', { stall_window: '-1s', step_timeout: '1h.5m' }, file.read('host'));
  const before = readFileSync(path);
  for (const patch of [
    { stall_window: '-0.1ns' }, { step_timeout: '0.01ns' }, { slow_model_p90: '9223372036854775808ns' },
    { step_timeout: '-1h' }, { slow_model_median: '0s' }, { stall_window: '18446744073709551615s' },
  ]) {
    await assert.rejects(file.update('host', patch, saved));
    assert.deepEqual(readFileSync(path), before);
  }
  await assert.rejects(file.update(hub, { server, heartbeat_every: '0.0001ns' }, file.read(hub)));
  assert.deepEqual(file.read('host'), saved);
});

test('paths cannot introduce empty or relative PATH entries and model errors remain literal text', async () => {
  const path = join(tempDir(), 'config.toml');
  const file = settings.configFile(path);
  const patterns = ['[', 'a.*b', 'a "quote"', 'x\\d+', '#comment'];
  const saved = await file.update('host', { model_error_patterns: patterns }, file.read('host'));
  assert.deepEqual(file.read('host').value.model_error_patterns, patterns);
  for (const command_path of [[], ['/bin', 'relative'], ['/a:rel'], ['/bin:'], ['/a\0']]) {
    await assert.rejects(file.update('host', { command_path }, saved));
  }
  assert.deepEqual(file.read('host'), saved);
});
