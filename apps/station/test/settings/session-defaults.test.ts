// carries: packages/settings/src/{session-defaults,settings-service,model-connections}.ts, apps/station/src/station.ts, packages/session/src/{store,host,fork}.ts, packages/session/src/adapters/session-rules.ts
import { createHash } from 'node:crypto';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { settingsRequests } from './settings-requests.ts';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { CatalogModel } from '@polyforge/contract';
import { createClaudeAdapter, createHarnesses, createPiAdapter } from '@polyforge/session/service';
import { readConfig } from '@polyforge/settings/service';
import { createStation } from '../../src/station.ts';

const defaultsPath = '/api/settings/session-defaults';

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  do {
    const value = await read();
    if (matches(value)) return value;
    await new Promise(resolve => setTimeout(resolve, 15));
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for the fixture');
}

test('fixture HTTP defaults persist and reach both runtimes only through new session metadata', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-defaults-'));
  const workspace = join(root, 'workspace');
  const state = join(root, 'state');
  const env = {
    PF_STATION_PI: join(root, 'pi'), PF_STATION_CLAUDE: join(root, 'claude'),
    // The service and the harness fixtures read the default ~/.pi/agent and ~/.claude.
    HOME: root,
    PF_STATION_CLAUDE_FIXTURE_LOG: join(root, 'claude-log.jsonl'), PF_STATION_PI_FIXTURE_TRANSCRIPT: '1',
    PF_STATION_CLAUDE_FIXTURE_DYNAMIC_CATALOG: '1',
  };
  const before = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  const config = () => readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: 'http://127.0.0.1', PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace });
  const stations: ReturnType<typeof createStation>[] = [];
  t.after(async () => {
    await Promise.all(stations.map(s => s.close()));
    for (const [key, value] of before) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  const piDir = join(root, '.pi', 'agent');
  const claudeDir = join(root, '.claude');
  await Promise.all([workspace, piDir, claudeDir].map(dir => mkdir(dir, { recursive: true })));
  for (const [name, path] of [['pi', env.PF_STATION_PI], ['claude', env.PF_STATION_CLAUDE]]) {
    await copyFile(new URL(`../../../../packages/session/src/adapters/fixtures/${name}.mjs`, import.meta.url), path);
    await chmod(path, 0o700);
  }
  const nativePaths = [piDir, claudeDir].map(dir => join(dir, 'settings.json'));
  const native = '{\n  "unrecognizedSetting": { "visible": true }\n}\n';
  await Promise.all(nativePaths.map(path => writeFile(path, native)));
  const piAuthPath = join(piDir, 'auth.json');
  const piAuth = JSON.stringify({
    fixture: { type: 'api_key', key: '!fixture-secret-command', env: { PRIVATE: 'fixture-secret-env' } },
    'second-fixture': { type: 'oauth', access: 'fixture-secret-access', refresh: 'fixture-secret-refresh', expires: 1 },
    'no-models-yet': { type: 'other', secret: 'fixture-secret-other' },
  });
  await writeFile(piAuthPath, piAuth, { mode: 0o600 });
  Object.assign(process.env, env);

  const harnesses = createHarnesses({ workspace, state });
  const pi = createPiAdapter();
  const claude = createClaudeAdapter(() => harnesses.executable('claude'), state);
  let managedModel: CatalogModel | undefined;
  async function serve() {
    const stationConfig = config();
    const station = createStation(stationConfig, { pi: { ...pi, async catalog(cwd) {
      const catalog = await pi.catalog?.(cwd);
      return catalog && managedModel ? { models: [...catalog.models, managedModel], defaultModel: managedModel } : catalog ?? null;
    } }, claude });
    stations.push(station);
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    const request = settingsRequests(stationConfig.origin, station.server.address());
    const send = (path: string, input?: unknown, origin?: string) => request(path, input, origin ? { headers: { origin } } : {});
    assert.equal((await send(defaultsPath)).status, 401);
    assert.equal((await send('/api/settings')).status, 401);
    assert.equal((await send('/api/web-auth', { password: 'fixture only' })).status, 200);
    const ok = async (path: string, input?: unknown) => {
      const result = await send(path, input);
      assert.equal(result.status, 200, JSON.stringify(result.value));
      return result.value;
    };
    const create = async (harness: 'pi' | 'claude') => (await ok('/api/agent/new', {
      type: 'ensure_session', harness, cwd: workspace,
    })).sessionId as string;
    const options = (id: string) => ok(`/api/agent/${id}`, { type: 'get_harness_options' });
    const prompt = (id: string) => ok(`/api/agent/${id}`, { type: 'prompt', message: 'fixture default' });
    return { send, ok, create, options, prompt };
  }

  const app = await serve();
  const settings = await app.ok('/api/settings');
  const catalogIdentities = (rows: CatalogModel[]) => rows.map(({ id, name, provider }) => provider ? { id, name, provider } : { id, name });
  assert.deepEqual({ pi: catalogIdentities(settings.harnessCatalogs.pi), claude: catalogIdentities(settings.harnessCatalogs.claude) }, {
    pi: [
      { provider: 'fixture', id: 'pi-standard', name: 'Pi Standard' },
      { provider: 'fixture', id: 'pi-fast', name: 'Pi Fast' },
      { provider: 'second-fixture', id: 'pi-standard', name: 'Pi Standard on another provider' },
    ],
    claude: [
      { id: 'opus', name: 'Claude Opus Fixture' }, { id: 'sonnet', name: 'Claude Sonnet Fixture' },
      { id: 'haiku', name: 'Claude Haiku Fixture' },
    ],
  });
  assert.deepEqual(settings.piAuthorizations, [
    { provider: 'fixture', method: 'api-key' }, { provider: 'second-fixture', method: 'oauth' },
    { provider: 'no-models-yet', method: 'unknown' },
  ]);
  assert.doesNotMatch(JSON.stringify(settings), /fixture-secret|resolvedModel/);
  const gateway = JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://fixture.example', ANTHROPIC_AUTH_TOKEN: 'fixture-secret-gateway' } });
  await writeFile(nativePaths[1], gateway);
  const gatewaySettings = await app.ok('/api/settings');
  assert.deepEqual(catalogIdentities(gatewaySettings.harnessCatalogs.claude), [{ id: 'gateway-reported', name: 'Gateway Fixture' }]);
  assert.deepEqual(gatewaySettings.harnessCatalogs.pi, settings.harnessCatalogs.pi);
  assert.doesNotMatch(JSON.stringify(gatewaySettings), /fixture-secret|resolvedModel/);
  const gatewayDefaults = await app.ok(defaultsPath);
  assert.deepEqual(gatewayDefaults.harnessDefaults[1].modelOptions.find((item: { value: string }) => item.value === 'gateway-reported'),
    { value: 'gateway-reported', label: 'Gateway Fixture' });
  assert.doesNotMatch(JSON.stringify(gatewayDefaults), /fixture-secret/);
  assert.equal(await readFile(nativePaths[1], 'utf8'), gateway);
  assert.equal(await readFile(piAuthPath, 'utf8'), piAuth);
  await writeFile(nativePaths[1], native);

  const gatewayDraft = { name: '团队网关', protocol: 'openai-completions', address: 'https://fixture.example' };
  const connectionsPath = '/api/settings/connections';
  const { connections: [connection] } = await app.ok(connectionsPath, {
    action: 'add', harness: 'pi', ...gatewayDraft, models: [{ id: 'custom-model' }], apiKey: 'fixture-secret-managed-pi',
  });
  managedModel = { provider: connection.id, id: 'custom-model', name: 'Custom Model', efforts: ['off', 'low'] };
  const gatewayValue = JSON.stringify([connection.id, managedModel.id]);
  const selectGateway = { harness: 'pi', field: 'model', value: gatewayValue };
  const { harnessDefaults: [savedGateway] } = await app.ok(defaultsPath, selectGateway);
  assert.deepEqual(savedGateway.modelOptions[0], { value: '', label: '沿用原生默认值 · Custom Model · 团队网关' });
  assert.deepEqual(savedGateway.modelOptions.find((item: { value: string }) => item.value === gatewayValue),
    { value: gatewayValue, label: 'Custom Model · 团队网关' });
  const defaultsFile = join(state, 'session-defaults.json');
  assert.deepEqual(JSON.parse(await readFile(defaultsFile, 'utf8')).pi.requested, { model: { id: 'custom-model', provider: connection.id } });
  const updated = await app.ok(connectionsPath, { action: 'edit', ...gatewayDraft, name: '新网关名', id: connection.id, version: connection.version });
  assert.equal(updated.connections[0].id, connection.id);
  const findGateway = async () => {
    const { harnessDefaults: [row] } = await app.ok(defaultsPath);
    return row.modelOptions.find((item: { value: string }) => item.value === gatewayValue);
  };
  assert.deepEqual(await findGateway(), { value: gatewayValue, label: 'Custom Model · 新网关名' });
  assert.doesNotMatch(JSON.stringify(savedGateway), /fixture-secret|fixture\.example/);
  await writeFile(nativePaths[1], '{'); // A failed connection metadata read must not disable defaults.
  assert.deepEqual(await findGateway(), { value: gatewayValue, label: 'Custom Model · 第三方网关' });
  await writeFile(nativePaths[1], native);
  managedModel = undefined;
  assert.deepEqual(await findGateway(), { value: gatewayValue, label: 'custom-model · 新网关名（已保存，目录未报告）' });
  await app.ok(defaultsPath, { ...selectGateway, value: '' });

  const oldPi = await app.create('pi');
  const oldClaude = await app.create('claude');
  const { harnessDefaults: [piDefaults, claudeDefaults] } = await app.ok(defaultsPath);
  const presets = { ask: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] } };
  const startable = (row: { permission: { presets: { id: string; available: boolean }[] } }) =>
    row.permission.presets.filter(preset => preset.available).map(preset => preset.id);
  // Pi's points other than 全部放行 run under the policy extension.
  assert.deepEqual(startable(piDefaults), ['allow-all', 'ask', 'guard']);
  assert.deepEqual(startable(claudeDefaults), ['allow-all', 'ask', 'guard']);
  assert.equal((await app.send(defaultsPath, { harness: 'claude', field: 'permission', value: 'confirm' })).status, 400);
  const piValue = JSON.stringify(['fixture', 'pi-standard']);
  assert.deepEqual(piDefaults.modelOptions[0], { value: '', label: '沿用原生默认值 · Pi Standard · fixture' });
  assert.deepEqual(piDefaults.modelOptions.find((item: { value: string }) => item.value === piValue), { value: piValue, label: 'Pi Standard · fixture' });
  assert.ok(piDefaults.modelOptions.some((item: { value: string }) => item.value === JSON.stringify(['second-fixture', 'pi-standard'])));
  assert.ok(piDefaults.effortOptions.some((item: { value: string }) => item.value === 'high'));
  assert.equal((await app.send(defaultsPath, { harness: 'pi', field: 'effort', value: 'max' })).status, 409);
  assert.equal((await app.send(defaultsPath, { harness: 'claude', field: 'effort', value: 'high' })).status, 409);
  // Claude Code names no default model, so with 沿用原生默认值 its levels are unknown: the page says to pick a model first.
  assert.deepEqual(claudeDefaults.effortOptions, []);
  assert.equal(claudeDefaults.effortDescription, '默认模型为「沿用原生默认值」时无法确定可选档位；在上方选定一个模型后即可设置。');
  assert.equal((await app.send(defaultsPath, { harness: 'pi', field: 'model', value: piValue }, 'https://elsewhere.test')).status, 403);
  const save = (harness: 'pi' | 'claude', field: string, value: string) => app.ok(defaultsPath, { harness, field, value });
  const { harnessDefaults: [nativeEffort] } = await save('pi', 'effort', 'high');
  assert.equal(nativeEffort.model, '');
  assert.equal(nativeEffort.effort, 'high');
  assert.deepEqual(JSON.parse(await readFile(defaultsFile, 'utf8')).pi.requested, { effort: 'high' });
  assert.equal((await app.ok(defaultsPath)).harnessDefaults[0].effort, 'high');
  const nativePi = await app.create('pi');
  assert.deepEqual((await app.options(nativePi)).requested, { effort: 'high' });
  await app.prompt(nativePi);
  const nativeRuntime = await eventually(() => app.options(nativePi), value => !value.locked && value.runtime.effort === 'high');
  assert.deepEqual(nativeRuntime.runtime.model, { id: 'pi-standard', provider: 'fixture' });
  assert.equal((await save('pi', 'model', piValue)).harnessDefaults[0].effort, 'high');
  assert.equal((await save('pi', 'model', '')).harnessDefaults[0].effort, 'high');
  await save('pi', 'model', piValue);
  assert.deepEqual((await save('pi', 'effort', 'xhigh')).saved, { harness: 'pi', field: 'effort', value: 'xhigh' });
  const { harnessDefaults: [, claudeModel] } = await save('claude', 'model', 'opus');
  assert.deepEqual(claudeModel.effortOptions.map((item: { value: string }) => item.value), ['', 'low', 'medium', 'high', 'xhigh', 'max']);
  await save('claude', 'effort', 'max');
  assert.deepEqual((await app.ok(defaultsPath, { harness: 'claude', access: presets.ask })).saved, { harness: 'claude', access: presets.ask });

  assert.deepEqual((await app.options(oldPi)).requested, {});
  assert.deepEqual((await app.options(oldClaude)).requested, {});
  assert.equal((await app.ok(`/api/sessions/${oldClaude}/permissions`)).requested.id, 'allow-all');
  const newPi = await app.create('pi');
  const model = { provider: 'fixture', id: 'pi-standard' };
  assert.deepEqual(await app.options(newPi), { requested: { model, effort: 'xhigh' }, runtime: {}, locked: false });
  await app.prompt(newPi);
  await eventually(() => app.options(newPi), value => !value.locked && value.runtime.effort === 'high');
  const { harnessDefaults: [afterModel] } = await save('pi', 'model', JSON.stringify(['fixture', 'pi-fast']));
  assert.equal(afterModel.effort, '');
  assert.equal((await app.send(defaultsPath, { harness: 'pi', field: 'effort', value: 'high' })).status, 409);
  const { context } = await app.ok(`/api/sessions/${newPi}`);
  const { sessionId: child } = await app.ok(`/api/agent/${newPi}`, { type: 'fork', entryId: context.entryIds[0] });
  assert.deepEqual((await app.options(child)).requested, { model, effort: 'xhigh' });
  assert.deepEqual((await app.options(newPi)).requested, { model, effort: 'xhigh' });

  const newClaude = await app.create('claude');
  const permissions = () => app.ok(`/api/sessions/${newClaude}/permissions`);
  assert.equal((await permissions()).requested.id, 'ask');
  assert.equal((await permissions()).active, null);
  await app.prompt(newClaude);
  const runtime = await eventually(() => app.options(newClaude), value => !value.locked && value.runtime.model?.id === 'fixture-opus');
  assert.deepEqual(runtime.requested, { model: { id: 'opus' }, effort: 'max' });
  assert.equal(runtime.runtime.effort, undefined);
  assert.equal((await permissions()).active.id, 'ask');
  const log = (await readFile(env.PF_STATION_CLAUDE_FIXTURE_LOG, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  // The sub-agent nesting limit every Claude start carries (adapters/claude-subagents.ts) and the host's session
  // rules (adapters/session-rules.ts) sit in between.
  const launch = log.find(row => row.kind === 'launch').args.slice(7, 17);
  const rules = createHash('sha256').update(launch[7]).digest('hex');
  assert.deepEqual(launch.with(7, rules), ['--model', 'opus', '--effort', 'max',
    '--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}', '--append-system-prompt', '55e8b193a74cefe76fca1a981d39486b5d138977f379e4ea7796556cffa43442', '--permission-mode', 'default']);

  await stations[0].close();
  const restarted = await serve();
  assert.deepEqual((await restarted.options(await restarted.create('pi'))).requested, { model: { id: 'pi-fast', provider: 'fixture' } });
  assert.deepEqual((await restarted.options(newPi)).requested, { model, effort: 'xhigh' });
  assert.equal((await restarted.ok(defaultsPath)).harnessDefaults[1].permission.requested.id, 'ask');
  const restored = await restarted.ok(defaultsPath, { harness: 'claude', access: null });
  assert.equal(restored.harnessDefaults[1].permission.requested.id, 'allow-all');
  assert.equal((await restarted.ok(`/api/sessions/${await restarted.create('claude')}/permissions`)).requested.id, 'allow-all');
  assert.equal((await restarted.ok(`/api/sessions/${newClaude}/permissions`)).requested.id, 'ask');
  assert.deepEqual(await Promise.all(nativePaths.map(path => readFile(path, 'utf8'))), [native, native]);
});
