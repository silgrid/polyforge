// carries: apps/workstation/service/session-defaults.ts, apps/workstation/service/{station,settings-service,model-connections,store,host,fork}.ts
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { allowAll, presets, sameAccess } from '@polyforge/harness/access';
import type { Catalog, CatalogModel, HarnessPicks } from '@polyforge/shared';
import { claude } from '../adapters/fixtures/claude-adapter.ts';
import { pi } from '../adapters/pi.ts';
import { readConfig } from '../config.ts';
import type { Adapter } from '../adapters/types.ts';
import { createSessionDefaults } from '../session-defaults.ts';
import { createStation } from '../station.ts';
import { SESSION_RULES } from '../adapters/session-rules.ts';

const defaultsPath = '/api/settings/session-defaults';
const origin = 'https://station.test';
const noop = () => {};

async function eventually<T>(read: () => Promise<T>, matches: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 5000;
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
  const config = () => readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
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
    await copyFile(new URL(`../adapters/fixtures/${name}.mjs`, import.meta.url), path);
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

  let managedModel: CatalogModel | undefined;
  async function serve() {
    const station = createStation(config(), { pi: { ...pi, async catalog(cwd) {
      const catalog = await pi.catalog?.(cwd);
      return catalog && managedModel ? { models: [...catalog.models, managedModel], defaultModel: managedModel } : catalog ?? null;
    } }, claude });
    stations.push(station);
    station.server.listen(0, '127.0.0.1');
    await once(station.server, 'listening');
    let cookie: string | undefined;
    const send = (path: string, input?: unknown, sourceOrigin = origin) => new Promise<{ status: number; value: Record<string, any> }>((resolve, reject) => {
      const body = input === undefined ? undefined : JSON.stringify(input);
      const req = request({ hostname: '127.0.0.1', port: (station.server.address() as AddressInfo).port, path,
        method: body === undefined ? 'GET' : 'POST', headers: { host: 'station.test', origin: sourceOrigin,
          ...(cookie ? { cookie } : {}), ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) },
      }, res => {
        let data = '';
        cookie = res.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
        res.setEncoding('utf8').on('data', chunk => { data += chunk; });
        res.on('error', reject);
        res.on('end', () => {
          try { resolve({ status: res.statusCode!, value: JSON.parse(data) }); }
          catch (error) { reject(error); }
        });
      });
      req.on('error', reject);
      req.end(body);
    });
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
  const startable = (row: { permission: { presets: { id: string; available: boolean }[] } }) =>
    row.permission.presets.filter(preset => preset.available).map(preset => preset.id);
  // Pi's soft points run under the policy extension; its hard ones need the restricted Pi's prerequisites, unmet here.
  assert.deepEqual(startable(piDefaults), ['allow-all', 'ask', 'guard']);
  assert.deepEqual(startable(claudeDefaults), ['allow-all', 'ask', 'guard']);
  assert.equal((await app.send(defaultsPath, { harness: 'pi', access: { ...presets.workspace, autonomy: 'ask' } })).status, 409);
  assert.equal((await app.send(defaultsPath, { harness: 'claude', access: presets.workspace })).status, 409);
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
  // The sub-agent nesting limit every non-restricted Claude start carries (adapters/claude-subagents.ts, owner 12-02) and
  // the host's session rules (adapters/session-rules.ts, FILELINK2) sit in between.
  assert.deepEqual(log.find(row => row.kind === 'launch').args.slice(7, 17), ['--model', 'opus', '--effort', 'max',
    '--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}', '--append-system-prompt', SESSION_RULES, '--permission-mode', 'default']);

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

test('concurrent field saves compose, authorization is checked before commit and invalid state is preserved', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-state-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const model = { id: 'native-model', provider: 'fixture', name: 'Native Pi Fixture', efforts: ['high'] };
  const unsupported = { id: 'incompatible-model', provider: 'fixture', name: 'Incompatible Pi Fixture' };
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const service = createSessionDefaults({ state, cwd: state, adapters: {
    pi: { ...unstarted, catalog: async () => ({ models: [model, unsupported] }),
      // the isolated profiles but its asking one, on the supported model only
      accessCapability: async (_cwd, requested) => ({ refusal: access => sameAccess(access, allowAll) ? undefined
        : requested?.model?.id !== model.id ? 'Select a supported model' : access.autonomy === 'ask' ? 'Not here' : undefined }) },
    claude: { ...unstarted, accessCapability: async () => ({ refusal: access => access.enforce === 'hard' ? 'Not here' : undefined }) },
  } });
  const selectPi = { harness: 'pi', field: 'model', value: JSON.stringify(['fixture', 'native-model']) };
  let checks = 0;
  await assert.rejects(service.write(selectPi, () => { if (++checks === 2) throw new Error('authorization expired'); }), /authorization expired/);
  assert.deepEqual(await readdir(state), []);
  await Promise.all([service.write(selectPi, noop), service.write({ harness: 'claude', access: presets.ask }, noop)]);
  assert.deepEqual(service.initialOptions('pi')?.requested, { model: { id: 'native-model', provider: 'fixture' } });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);
  const withPiPermission = await service.write({ harness: 'pi', access: presets['read-only'] }, noop);
  assert.equal(withPiPermission.harnessDefaults[0].permission.requested.id, 'read-only');
  assert.deepEqual(service.initialOptions('pi')?.access, presets['read-only']);
  await assert.rejects(service.write({ harness: 'pi', access: { ...presets.workspace, autonomy: 'ask' } }, noop), { status: 409 });
  await assert.rejects(service.write({ harness: 'pi', field: 'model', value: JSON.stringify([unsupported.provider, unsupported.id]) }, noop),
    { status: 409, message: 'Select a supported model' });
  assert.equal(service.initialOptions('pi')?.requested?.model?.id, model.id);
  const path = join(state, 'session-defaults.json');
  assert.deepEqual(await readdir(state), ['session-defaults.json']);
  await writeFile(path, '{"pi":');
  await service.write(selectPi, noop);
  const [aside] = (await readdir(state)).filter(name => name.startsWith('session-defaults.json.damaged-'));
  assert.equal(await readFile(join(state, aside), 'utf8'), '{"pi":');
});

function damagedDefaults(t: TestContext, state: string) {
  const model = { id: 'native-model', provider: 'fixture', name: 'Native Pi Fixture', efforts: ['high'] };
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const service = createSessionDefaults({ state, cwd: state, adapters: {
    pi: { ...unstarted, catalog: async () => ({ models: [model] }) },
    claude: { ...unstarted, accessCapability: async () => ({ refusal: access => access.enforce === 'hard' ? 'Not here' : undefined }) },
  } });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  return {
    service, path: join(state, 'session-defaults.json'),
    aside: async () => (await readdir(state)).filter(name => name.startsWith('session-defaults.json.damaged-')),
    reports: () => stderr.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('session-defaults.json')),
  };
}

test('a defaults file that is not JSON is reported once, leaves new sessions without defaults and is moved aside by the next save', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-damaged-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside, reports } = damagedDefaults(t, state);
  await writeFile(path, '{"pi":');
  assert.equal(service.initialOptions('pi'), undefined);
  assert.equal(service.initialOptions('claude'), undefined);
  const { harnessDefaults: [piRow, claudeRow] } = await service.read(noop);
  assert.deepEqual([piRow.model, claudeRow.permission.requested.id], ['', 'allow-all']);
  assert.equal(await readFile(path, 'utf8'), '{"pi":');
  assert.deepEqual(await aside(), []);
  assert.equal(reports().length, 1);

  await service.write({ harness: 'claude', access: presets.ask }, noop);
  const [moved] = await aside();
  assert.equal(await readFile(join(state, moved), 'utf8'), '{"pi":');
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { claude: { access: presets.ask, permissionProfile: 'confirm' } });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);

  // Something that is not a regular file is left alone and stays unreadable.
  await rm(path);
  await mkdir(path);
  assert.throws(() => service.initialOptions('pi'), { status: 503 });
  await assert.rejects(service.read(noop), { status: 503 });
  await assert.rejects(service.write({ harness: 'claude', access: null }, noop), { status: 503 });
  assert.ok((await stat(path)).isDirectory());
});

test('a defaults row a newer version wrote counts as absent; the other row still applies and the next save keeps the file aside whole', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-newer-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside, reports } = damagedDefaults(t, state);
  const model = { id: 'native-model', provider: 'fixture' };
  const newer = JSON.stringify({ pi: { requested: { model } }, claude: { requested: { effort: 'ultra' }, permissionProfile: 'future' } }, null, 2);
  await writeFile(path, newer);
  assert.deepEqual(service.initialOptions('pi')?.requested, { model });
  assert.equal(service.initialOptions('claude'), undefined);
  const { harnessDefaults: [piRow, claudeRow] } = await service.read(noop);
  assert.deepEqual([piRow.model, claudeRow.permission.requested.id], [JSON.stringify(['fixture', 'native-model']), 'allow-all']);
  assert.equal(await readFile(path, 'utf8'), newer);
  assert.equal(reports().length, 1);

  await service.write({ harness: 'pi', field: 'effort', value: 'high' }, noop);
  const [moved] = await aside();
  assert.equal(await readFile(join(state, moved), 'utf8'), newer);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { pi: { requested: { model, effort: 'high' } } });
  // A whole file is replaced in place again.
  await service.write({ harness: 'claude', access: presets.ask }, noop);
  assert.deepEqual(await aside(), [moved]);
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);
});

test('standalone Effort follows the catalog default in settings and is checked against the active Pi model on resume', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-effort-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const standard = { id: 'shared-model', provider: 'fixture', name: 'Standard', efforts: ['off', 'high'] };
  const fast = { id: standard.id, provider: 'other-fixture', name: 'Fast', efforts: ['off'] };
  let defaultModel = standard;
  let activeModel = fast;
  const configured: HarnessPicks[] = [];
  let closed = 0;
  const adapter: Adapter = {
    available: async () => true,
    catalog: async () => ({ models: [standard, fast], defaultModel }),
    async start(input) {
      assert.equal(input.requested, undefined);
      let efforts: string[] | undefined;
      return {
        options: () => ({ model: activeModel, efforts }),
        async configure(picks) { configured.push(picks); efforts = activeModel.efforts; },
        close() { closed++; },
        async abort() {},
        async prompt() {},
      };
    },
  };
  const service = createSessionDefaults({ state, cwd: state, adapters: { pi: adapter, claude: adapter } });
  const saveEffort = (value: string) => service.write({ harness: 'pi', field: 'effort', value }, noop);
  await saveEffort('high');
  const requested = service.initialOptions('pi')?.requested;
  assert.deepEqual(requested, { effort: 'high' });
  const resume = () => service.adapters.pi.start({ id: 'existing', cwd: state, stateDir: state, requested, access: undefined, onExit: noop, onEvent: noop });
  await assert.rejects(resume(), { status: 409 });
  assert.deepEqual(configured.splice(0), [{}]);
  assert.equal(closed, 1);
  activeModel = standard;
  const runtime = await resume();
  assert.deepEqual(configured, [{}, { effort: 'high' }]);
  runtime.close();

  defaultModel = fast;
  const { harnessDefaults: [stale] } = await service.read(noop);
  assert.equal(stale.model, '');
  assert.equal(stale.effort, 'high');
  assert.deepEqual(stale.effortOptions.map(option => option.value), ['', 'off', 'high']);
  assert.match(stale.effortOptions.at(-1)!.label, /已保存，当前不可用/);
  assert.match(stale.effortDescription, /更改或清除/);
  await assert.rejects(saveEffort('high'), { status: 409 });
  await saveEffort('');
  assert.equal(service.initialOptions('pi')?.requested, undefined);
});

test('Claude rechecks saved Effort against the catalog in the session directory before launching', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-claude-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const model = { id: 'native', name: 'Native Claude Fixture', efforts: ['high'] };
  const sessionCwd = join(state, 'session');
  let sessionCatalog: Catalog | null = { defaultModel: model, models: [{ ...model, efforts: ['low'] }] };
  const launched: (HarnessPicks | undefined)[] = [];
  const adapter: Adapter = {
    available: async () => true,
    catalog: async cwd => cwd === sessionCwd ? sessionCatalog : { models: [model], defaultModel: model },
    async start(input) {
      launched.push(input.requested);
      return { close: noop, async abort() {}, async prompt() {} };
    },
  };
  const service = createSessionDefaults({ state, cwd: state, adapters: { pi: adapter, claude: adapter } });
  await service.write({ harness: 'claude', field: 'effort', value: 'high' }, noop);
  const requested = service.initialOptions('claude')?.requested;
  assert.deepEqual(requested, { effort: 'high' });
  const resume = () => service.adapters.claude.start({ id: 'existing', cwd: sessionCwd, stateDir: state, requested, access: undefined, onExit: noop, onEvent: noop });
  await assert.rejects(resume(), { status: 409 });
  sessionCatalog = null;
  await assert.rejects(resume(), { status: 409 });
  assert.deepEqual(launched, []);
  sessionCatalog = { defaultModel: { id: model.id }, models: [model] };
  await resume();
  assert.deepEqual(launched, [{ model: { id: model.id }, effort: 'high' }]);
});

test('the defaults file: dev.30 profiles read as their points, dev.31 writes the point with a projection dev.30 reads, a rollback\'s change wins', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-access-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside } = damagedDefaults(t, state);
  const piConfirm = { ...presets.workspace, autonomy: 'ask' };
  // dev.30's file: the profile only
  for (const [profile, pi, claude] of [
    [undefined, undefined, undefined], ['confirm', piConfirm, presets.ask], ['workspace', presets.workspace, presets.workspace],
    ['read-only', presets['read-only'], presets['read-only']],
  ] as const) {
    const row = profile ? { permissionProfile: profile } : {};
    await writeFile(path, JSON.stringify({ pi: row, claude: row }));
    assert.deepEqual([service.initialOptions('pi')?.access, service.initialOptions('claude')?.access], [pi, claude], String(profile));
  }
  // dev.31 writes the point and its projection; dev.30 (REL30 session-defaults.ts load) reads only the profile.
  await writeFile(path, JSON.stringify({ pi: { permissionProfile: 'confirm' }, claude: { access: presets.guard, permissionProfile: 'confirm' } }));
  await service.write({ harness: 'pi', field: 'effort', value: '' }, noop);
  assert.deepEqual(await aside(), []);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    pi: { access: piConfirm, permissionProfile: 'confirm' }, claude: { access: presets.guard, permissionProfile: 'confirm' },
  });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.guard);
  // A rollback's dev.30 rewrites the file from what it reads: the point is dropped, the stricter profile stays.
  await writeFile(path, JSON.stringify({ claude: { permissionProfile: 'confirm' } }));
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);
  // A profile dev.30 changed beside a point it kept: the profile wins.
  await writeFile(path, JSON.stringify({ claude: { access: presets.guard, permissionProfile: 'read-only' } }));
  assert.deepEqual(service.initialOptions('claude')?.access, presets['read-only']);
  // A point this version does not read makes the row unreadable (absent, moved aside on the next save).
  await writeFile(path, JSON.stringify({ claude: { access: { autonomy: 'auto' }, permissionProfile: 'confirm' } }));
  assert.equal(service.initialOptions('claude'), undefined);
});
