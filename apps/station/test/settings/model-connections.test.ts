// carries: packages/settings/src/model-connections.ts, apps/station/src/settings/settings-service.ts, apps/station/src/faces/settings.ts, packages/host/src/harnesses.ts, packages/session/src/adapters/pi.ts, packages/session/src/adapters/claude.ts
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { createHarnesses, minimumHarnessVersions } from '@polyforge/host/host';
import { createClaudeAdapter, createPiAdapter } from '@polyforge/session/host';
import { createModelConnections, readConfig, type ModelConnection } from '@polyforge/settings/host';
import { createSettingsService } from '../../src/settings/settings-service.ts';
import { PfError } from '@polyforge/kernel';
import { createStation } from '../../src/station.ts';
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { settingsStation } from './settings-station.ts';

const pi = createPiAdapter();

const chatModel = 'fixture/team-chat';
const authDraft = { action: 'add', harness: 'pi', protocol: 'openai-completions', name: '团队网关',
  address: 'https://gateway.example.invalid/v1', apiKey: 'synthetic-model-key' };
const draft = { ...authDraft, models: [{ id: chatModel }] };
const status = (expected: number) => (error: unknown): error is PfError =>
  error instanceof PfError && error.httpStatus === expected && !error.message.includes(draft.apiKey);
const failure = (expected: number, message: string | RegExp) => (error: unknown) => status(expected)(error) &&
  (typeof message === 'string' ? error.detail === message : message.test(error.detail));
const secretBlind = (input: unknown) => assert.doesNotMatch(JSON.stringify(input), /synthetic-(?:model|replacement)-key|"apiKey"/);
const ref = ({ id, version }: { id: string; version: string }) => ({ id, version });
const modelRow = (id: string) => ({ id, name: id, enabled: true });
const piDefaultEfforts = ['off', 'minimal', 'low', 'medium', 'high'];
const renewKey = '请重新输入 API Key。';

async function isolated(t: TestContext, runtime?: 'pi' | 'claude') {
  const root = await mkdtemp(join(tmpdir(), 'pf-model-connections-'));
  const cwd = join(root, 'workspace');
  const state = join(root, 'state');
  const home = join(root, 'home');
  const piDir = join(home, '.pi', 'agent');
  const claudeDir = join(home, '.claude');
  const piBin = join(root, 'pi-fixture');
  const claudeBin = join(root, 'claude-fixture');
  const versions = join(root, 'claude-version');
  const piVersion = join(root, 'pi-version');
  const env: Record<string, string | undefined> = {
    HOME: home,
    PF_STATION_PI: runtime === 'pi' ? process.env.PF_STATION_PI_TEST_BIN || 'pi' : piBin,
    PF_STATION_CLAUDE: runtime === 'claude' ? process.env.PF_STATION_CLAUDE_TEST_BIN || 'claude' : claudeBin,
    XDG_CACHE_HOME: join(root, 'cache'), PI_TELEMETRY: '0',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1',
    HTTP_PROXY: 'http://127.0.0.1:1', HTTPS_PROXY: 'http://127.0.0.1:1', NO_PROXY: '127.0.0.1',
    http_proxy: undefined, https_proxy: undefined, no_proxy: undefined, ALL_PROXY: undefined, all_proxy: undefined,
    ANTHROPIC_AUTH_TOKEN: undefined, ANTHROPIC_API_KEY: undefined, ANTHROPIC_BASE_URL: undefined,
    CLAUDE_CODE_OAUTH_TOKEN: undefined, ANTHROPIC_CUSTOM_HEADERS: undefined, CLAUDE_CODE_USE_BEDROCK: undefined,
    CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined,
  };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const setEnv = (entries: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  setEnv(env);
  t.after(async () => { setEnv(old); await rm(root, { recursive: true, force: true }); });
  await Promise.all([cwd, state, piDir, claudeDir].map(path => mkdir(path, { recursive: true, mode: 0o700 })));
  for (const [path, versionFile, version] of [[piBin, piVersion, '1.4.0'], [claudeBin, versions, '2.1.326 (Claude Code)']]) {
    await writeFile(versionFile, version);
    await writeFile(path, `#!/usr/bin/env node\nif(process.argv.at(-1)!=='--version') process.exit(7);\n` +
      `import('node:fs').then(fs=>console.log(fs.readFileSync(${JSON.stringify(versionFile)},'utf8')));\n`, { mode: 0o700 });
  }
  const modelReferences = async (_provider: string, modelIds: readonly string[]) =>
    new Map(modelIds.map(id => [id, [] as { kind: 'chain' | 'workflow'; label: string }[]] as const));
  const { executable, ready } = createHarnesses({ workspace: cwd, state });
  return { root, state, cwd, piDir, claudeDir, piVersion, versions, models: join(piDir, 'models.json'), settings: join(claudeDir, 'settings.json'),
    modelReferences, executable, ready, minimumHarnessVersions };
}

type GatewayAnswer = { status?: number; body?: unknown; raw?: string; location?: string; hang?: boolean; drop?: boolean };
type GatewayRequest = { path: string; authorization?: string; apiKey?: string; version?: string };

async function fakeGateway(t: TestContext) {
  const requests: GatewayRequest[] = [];
  let answer: (path: string) => GatewayAnswer = () => ({ body: { data: [{ id: 'fixture/listed' }] } });
  const server = createServer((req, res) => {
    const header = (name: string) => typeof req.headers[name] === 'string' ? req.headers[name] as string : undefined;
    const path = req.url ?? '';
    requests.push({ path, authorization: header('authorization'), apiKey: header('x-api-key'), version: header('anthropic-version') });
    const reply = answer(path);
    if (reply.hang) return;
    if (reply.drop) return req.socket.destroy();
    res.writeHead(reply.status ?? 200, { 'content-type': 'application/json', ...(reply.location ? { location: reply.location } : {}) });
    res.end(reply.raw ?? JSON.stringify(reply.body ?? {}));
  });
  const origin = await loopback(t, server);
  return { origin, requests,
    reply: (next: GatewayAnswer | ((path: string) => GatewayAnswer)) => { answer = typeof next === 'function' ? next : () => next; } };
}

test('Pi native config is private, atomic, versioned and preserves bypass providers', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const address = `${gateway.origin}/v1`;
  const target = join(fx.root, 'dotfiles-models.json');
  await writeFile(target, '\uFEFF{\n// preserve config\n"providers":{"openai":{"apiKey":"$UNMANAGED_KEY"},},"other":{"value":12,},\n}');
  await symlink(target, fx.models);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  assert.deepEqual(service.read(), { connections: [] });
  const result = await service.write({ ...draft, address });
  secretBlind(result);
  const [first] = result.connections;
  assert.match(first.id, /^polyforge-/);
  assert.equal(first.hasApiKey, true);
  assert.equal(first.harness, 'pi');
  assert.equal(first.protocol, draft.protocol);
  assert.deepEqual(first.models, [modelRow(chatModel)]);
  assert.equal(await readFile(fx.models, 'utf8'), await readFile(target, 'utf8'));
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.ok((await lstat(fx.models)).isSymbolicLink());
  const stored = JSON.parse(await readFile(target, 'utf8'));
  assert.equal(stored.providers[first.id].apiKey, draft.apiKey);
  assert.equal(stored.providers[first.id].api, draft.protocol);
  assert.equal(stored.providers[first.id].baseUrl, address);
  assert.deepEqual(stored.providers.openai, { apiKey: '$UNMANAGED_KEY' });
  assert.deepEqual(stored.other, { value: 12 });
  secretBlind(createModelConnections({ ...fx, localFixtureOrigin: gateway.origin }).read());

  const check = { action: 'test', id: first.id, version: first.version };
  await assert.rejects(service.write({ ...check, address }), status(400));
  const checked = await service.write(check);
  assert.ok(checked.connections[0].lastCheck);
  await service.write(check);
  assert.equal((await stat(join(fx.state, 'model-connections'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(fx.state, 'model-connections', 'checks.json'))).mode & 0o777, 0o600);
  secretBlind(checked);

  const edit = { action: 'edit', id: first.id, version: first.version, name: '改名网关', protocol: draft.protocol, address };
  await assert.rejects(service.write({ ...edit, address: 'https://replacement.example.invalid/v1' }), status(400));
  await assert.rejects(service.write({ ...edit, protocol: 'claude-native' }), status(400));
  await assert.rejects(service.write({ ...edit, name: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...edit, modelId: chatModel }), status(400));
  await assert.rejects(service.write({ ...edit, models: [{ id: chatModel }] }), status(400));
  const renamed = (await service.write(edit)).connections[0];
  assert.equal(renamed.name, edit.name);
  assert.equal(renamed.lastCheck, undefined);
  assert.deepEqual(renamed.models, [modelRow(chatModel)]);
  assert.equal(JSON.parse(await readFile(target, 'utf8')).providers[first.id].apiKey, draft.apiKey);
  await assert.rejects(service.write(edit), status(409));
  await assert.rejects(service.write(check), status(409));

  const concurrent = await Promise.allSettled(['并发甲', '并发乙'].map(name =>
    service.write({ ...edit, version: renamed.version, name })));
  const winners = concurrent.filter(result => result.status === 'fulfilled');
  const [loser] = concurrent.filter(result => result.status === 'rejected');
  assert.equal(winners.length, 1);
  assert.ok(status(409)(loser?.reason));
  const current = service.read().connections[0];
  assert.ok(['并发甲', '并发乙'].includes(current.name));

  const old = await readFile(target, 'utf8');
  await writeFile(fx.piVersion, '9.0.0');
  await assert.rejects(service.write({ ...edit, version: current.version }), status(409));
  assert.equal(await readFile(target, 'utf8'), old);
  await writeFile(fx.piVersion, '1.4.0');
  await writeFile(target, '["unrecognized"]');
  await assert.rejects(service.write(draft), status(409));
  assert.equal(await readFile(target, 'utf8'), '["unrecognized"]');
});

test('Pi auth can be added, read, checked and edited without a model', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const [saved] = (await service.write({ ...authDraft, address: `${gateway.origin}/v1` })).connections;
  assert.deepEqual(saved.models, []);
  assert.equal(saved.hasApiKey, true);
  assert.equal(saved.status.tone, 'green');
  assert.deepEqual(createModelConnections({ ...fx, localFixtureOrigin: gateway.origin }).read().connections, [saved]);
  const [checked] = (await service.write({ action: 'test', ...ref(saved) })).connections;
  assert.ok(checked.lastCheck);
  assert.deepEqual(checked.models, []);
  const edit = { action: 'edit', ...ref(saved), protocol: saved.protocol, address: saved.address, name: '改名网关' };
  const [renamed] = (await service.write(edit)).connections;
  assert.deepEqual(renamed.models, []);
  assert.equal(renamed.name, edit.name);
  assert.equal(renamed.lastCheck, undefined);
  assert.equal(renamed.status.tone, 'green');
  secretBlind([saved, checked, renamed]);
  const provider = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id];
  assert.deepEqual(provider.models, []);
  assert.deepEqual(provider.polyforgeConnection, { name: edit.name, address: edit.address, modelIds: [] });
  assert.equal(provider.apiKey, draft.apiKey);
});

test('Pi connections save each protocol as provider.api with picked models; Claude takes anthropic-messages only', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const picks = [{ id: 'fixture/vision', contextTokens: 200_000, imageInput: true }, { id: 'fixture/text', imageInput: false },
    { id: 'fixture/plain' }, { id: 'fixture/vision', contextTokens: 1 }];
  const protocols = ['openai-completions', 'openai-responses', 'anthropic-messages'];
  for (const protocol of protocols) await service.write({ ...authDraft, protocol, name: protocol, models: picks });
  const { connections } = service.read();
  assert.deepEqual(connections.map(row => [row.name, row.harness, row.protocol, row.status.tone]),
    protocols.map(protocol => [protocol, 'pi', protocol, 'green']));
  const providers = JSON.parse(await readFile(fx.models, 'utf8')).providers;
  for (const row of connections) {
    assert.equal(providers[row.id].api, row.protocol);
    assert.deepEqual(providers[row.id].models, [{ id: 'fixture/vision', contextWindow: 200_000, input: ['text', 'image'] },
      { id: 'fixture/text', input: ['text'] }, { id: 'fixture/plain' }]);
    assert.deepEqual(row.models, [{ ...modelRow('fixture/vision'), contextTokens: 200_000, imageInput: true },
      { ...modelRow('fixture/text'), imageInput: false }, modelRow('fixture/plain')]);
  }
  secretBlind(connections);

  const [completions] = connections;
  const edit = { action: 'edit', ...ref(completions), name: completions.name, address: completions.address };
  await assert.rejects(service.write({ ...edit, protocol: 'openai' }), status(400));
  const changed = (await service.write({ ...edit, protocol: 'anthropic-messages' })).connections.find(row => row.id === completions.id)!;
  assert.equal(changed.protocol, 'anthropic-messages');
  assert.equal(changed.status.tone, 'green');
  assert.deepEqual(changed.models, completions.models);
  const rewritten = JSON.parse(await readFile(fx.models, 'utf8')).providers[completions.id];
  assert.equal(rewritten.api, 'anthropic-messages');
  assert.equal(rewritten.apiKey, draft.apiKey);

  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  native.providers[completions.id].api = 'google-generative-ai';
  await writeFile(fx.models, JSON.stringify(native));
  const foreign = service.read().connections.find(row => row.id === completions.id)!;
  assert.deepEqual([foreign.protocol, foreign.status.tone], ['openai-completions', 'amber']);

  const claudeDraft = { ...authDraft, harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关', address: 'https://claude.example.invalid' };
  for (const protocol of ['openai-completions', 'openai-responses']) await assert.rejects(service.write({ ...claudeDraft, protocol }), status(400));
  await assert.rejects(service.write({ ...claudeDraft, models: [{ id: 'fixture/plain' }] }), status(400));
  await assert.rejects(service.write({ ...claudeDraft, models: [] }), status(400));
  await assert.rejects(service.write({ ...claudeDraft, harness: 'codex' }), status(400));
  await assert.rejects(service.write({ ...claudeDraft, harness: undefined }), status(400));
  const gateway = (await service.write(claudeDraft)).connections.find(row => row.harness === 'claude')!;
  assert.equal(gateway.protocol, 'anthropic-messages');
  const claudeEdit = { action: 'edit', ...ref(gateway), name: gateway.name, address: gateway.address };
  await assert.rejects(service.write({ ...claudeEdit, protocol: 'openai-responses' }), status(400));
  await assert.rejects(service.write({ action: 'set-models', ...ref(gateway), add: [{ id: 'fixture/plain' }] }), status(400));
  const [renamed] = (await service.write({ ...claudeEdit, protocol: 'anthropic-messages', name: 'Claude 网关二' })).connections
    .filter(row => row.harness === 'claude');
  assert.equal(renamed.name, 'Claude 网关二');
});

test('a connection saved with the single modelId is not listed and stays in the file as it is', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [original] = (await service.write(draft)).connections;
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  const provider = native.providers[original.id];
  provider.polyforgeConnection = { name: original.name, address: original.address, modelId: chatModel };
  const bytes = JSON.stringify(native);
  await writeFile(fx.models, bytes);
  assert.deepEqual(service.read(), { connections: [] });
  assert.equal(await readFile(fx.models, 'utf8'), bytes);
  const [again] = (await service.write(draft)).connections;
  assert.notEqual(again.id, original.id);
  assert.deepEqual(JSON.parse(await readFile(fx.models, 'utf8')).providers[original.id], provider);
});

test('Pi set-models adds and removes in one write and rejects stale writes', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [original] = (await service.write(draft)).connections;
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  const provider = native.providers[original.id];
  const chat = { id: chatModel, name: 'Team Chat', reasoning: true, input: ['text', 'image'], contextWindow: 100_000 };
  provider.models = [chat];
  await writeFile(fx.models, JSON.stringify(native));
  const [saved] = service.read().connections;
  const chatRow = { ...modelRow(chatModel), reasoning: true, efforts: piDefaultEfforts, contextTokens: 100_000, imageInput: true };
  assert.deepEqual(saved.models, [chatRow]);
  assert.equal(saved.status.tone, 'green');
  const set = { action: 'set-models', ...ref(saved) };
  await assert.rejects(service.write(set), status(400));
  await assert.rejects(service.write({ ...set, add: [], remove: [] }), status(400));
  for (const invalid of [{ add: 'fixture/second' }, { add: [{ id: 'bad model' }] }, { add: [{ id: draft.apiKey }] },
    { add: [{ id: 'fixture/second', reasoning: true }] }, { add: [{ id: 'fixture/second', contextTokens: 0 }] },
    { add: [{ id: 'fixture/second', imageInput: 'yes' }] }, { remove: [chatModel, 1] }, { remove: chatModel },
    { add: [{ id: chatModel }], remove: [chatModel] }, { add: Array.from({ length: 501 }, (_, index) => ({ id: `fixture/m${index}` })) },
    { add: [{ id: 'fixture/second' }], apiKey: draft.apiKey }, { add: [{ id: 'fixture/second' }], modelId: 'fixture/second' }]) {
    await assert.rejects(service.write({ ...set, ...invalid }), status(400));
  }
  await assert.rejects(service.write({ ...set, id: `polyforge-${randomUUID()}`, add: [{ id: 'fixture/second' }] }), status(409));
  await assert.rejects(service.write({ action: 'add-model', ...ref(saved), modelId: 'fixture/second' }), status(400));

  const concurrent = await Promise.allSettled(['fixture/second', 'fixture/third'].map(id => service.write({ ...set, add: [{ id }] })));
  const winners = concurrent.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const [loser] = concurrent.filter(result => result.status === 'rejected');
  assert.ok(status(409)(loser?.reason));
  const [appended] = winners[0].value.connections;
  const addedId = appended.models[1].id;
  assert.ok(['fixture/second', 'fixture/third'].includes(addedId));
  assert.deepEqual(appended.models, [chatRow, modelRow(addedId)]);
  assert.deepEqual(createModelConnections(fx).read().connections, [appended]);
  const bytes = await readFile(fx.models, 'utf8');
  const savedProvider = JSON.parse(bytes).providers[saved.id];
  assert.deepEqual(savedProvider.models, [chat, { id: addedId }]);
  assert.deepEqual(savedProvider.polyforgeConnection, { name: original.name, address: original.address, modelIds: [chatModel, addedId] });
  assert.equal(savedProvider.apiKey, draft.apiKey);
  assert.deepEqual((await service.write({ ...set, ...ref(appended), add: [{ id: addedId }], remove: ['fixture/absent'] })).connections, [appended]);
  assert.equal(await readFile(fx.models, 'utf8'), bytes);
  await assert.rejects(service.write({ ...set, add: [{ id: addedId }] }), status(409));

  const [batch] = (await service.write({ ...set, ...ref(appended), remove: [addedId, 'fixture/absent'],
    add: [{ id: 'fixture/fourth', contextTokens: 32_000 }, { id: 'fixture/fifth', imageInput: false }, { id: 'fixture/fourth' }] })).connections;
  assert.deepEqual(batch.models, [chatRow, { ...modelRow('fixture/fourth'), contextTokens: 32_000 }, { ...modelRow('fixture/fifth'), imageInput: false }]);
  assert.deepEqual(JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].models,
    [chat, { id: 'fixture/fourth', contextWindow: 32_000 }, { id: 'fixture/fifth', input: ['text'] }]);

  const edit = { action: 'edit', ...ref(batch), protocol: batch.protocol, address: batch.address, name: '新网关' };
  const [edited] = (await service.write({ ...edit, apiKey: 'synthetic-replacement-key' })).connections;
  assert.deepEqual(edited.models, batch.models);
  assert.equal(JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].apiKey, 'synthetic-replacement-key');
  secretBlind([appended, batch, edited]);
});

test('Pi set-models refuses removing the default or a referenced model by name and drops disabled models directly', async t => {
  const fx = await isolated(t);
  const asked: string[][] = [];
  let references: readonly { kind: 'chain' | 'workflow'; label: string }[] | undefined = [];
  const service = createModelConnections({ ...fx, modelReferences: async (provider, modelIds) => {
    asked.push([provider, ...modelIds]);
    const named = references;
    return named && new Map(modelIds.map(id => [id, named] as const));
  } });
  const [saved] = (await service.write({ ...draft, models: [{ id: chatModel }, { id: 'fixture/peer' }, { id: 'fixture/parked' }] })).connections;
  const [parked] = (await service.write({ action: 'set-model-enabled', ...ref(saved), modelId: 'fixture/parked', enabled: false })).connections;
  const set = { action: 'set-models', ...ref(parked) };
  const before = await readFile(fx.models, 'utf8');
  const defaults = join(fx.state, 'session-defaults.json');
  await writeFile(defaults, JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: chatModel } } } }));
  await assert.rejects(service.write({ ...set, remove: ['fixture/peer', chatModel] }),
    (error: unknown) => failure(409, `模型「${chatModel}」是新会话默认值，请先在「默认值」中改用其他模型。`)(error) &&
      JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('defaults'));
  await rm(defaults);
  references = [{ kind: 'chain', label: '主机默认回退链' }];
  await assert.rejects(service.write({ ...set, remove: ['fixture/peer'] }),
    (error: unknown) => failure(409, '模型「fixture/peer」仍被引用：主机默认回退链。请先改用其他模型。')(error) &&
      JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('chain'));
  references = undefined;
  await assert.rejects(service.write({ ...set, remove: ['fixture/peer'] }), failure(409, /无法读取主机默认回退链与工作流的模型引用/));
  assert.equal(await readFile(fx.models, 'utf8'), before);

  references = [];
  asked.length = 0;
  const [changed] = (await service.write({ ...set, remove: ['fixture/peer', 'fixture/parked'],
    add: [{ id: 'fixture/new', contextTokens: 8_000, imageInput: true }] })).connections;
  assert.deepEqual(asked, [[saved.id, 'fixture/peer']]);
  assert.deepEqual(changed.models, [modelRow(chatModel), { ...modelRow('fixture/new'), contextTokens: 8_000, imageInput: true }]);
  const stored = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id];
  assert.deepEqual(stored.models, [{ id: chatModel }, { id: 'fixture/new', contextWindow: 8_000, input: ['text', 'image'] }]);
  assert.deepEqual(stored.polyforgeConnection.modelIds, [chatModel, 'fixture/new']);
  assert.equal(stored.polyforgeConnection.disabledModels, undefined);
});

test('one set-models write reads pf once however many models it removes, and a referenced one still refuses the whole write', async t => {
  const fx = await isolated(t);
  const station = settingsStation(fx.cwd, join(fx.root, 'config'));
  const configHome = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = join(fx.root, 'config');
  t.after(() => {
    if (configHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = configHome;
  });
  const settings = createSettingsService({ pf: station.pf, cwd: fx.cwd, state: fx.cwd, selectPi: () => undefined });
  const service = createModelConnections({ ...fx, modelReferences: (provider, modelIds) => settings.modelReferences(provider, modelIds) });
  const pfCalls = async () => [...station.seen].sort();
  const removed = Array.from({ length: 20 }, (_, index) => `fixture/m${index}`);
  const [saved] = (await service.write({ ...draft, models: [{ id: chatModel }, ...removed.map(id => ({ id }))] })).connections;
  const set = { action: 'set-models', ...ref(saved), remove: removed };

  station.state({ limit: 2, tiers: { default: [`pi:${saved.id}/fixture/m12:high`] } });
  const before = await readFile(fx.models, 'utf8');
  await assert.rejects(service.write(set), failure(409, '模型「fixture/m12」仍被引用：主机默认回退链。请先改用其他模型。'));
  assert.deepEqual(await pfCalls(), ['|GET /status']);
  assert.equal(await readFile(fx.models, 'utf8'), before);

  station.state({ limit: 2 });
  station.reset();
  const [trimmed] = (await service.write(set)).connections;
  assert.deepEqual(trimmed.models, [modelRow(chatModel)]);
  assert.deepEqual(await pfCalls(), ['|GET /status']);
});

test('Pi set-models refuses removing a model referenced only by a project in another registered workspace', async t => {
  const fx = await isolated(t);
  const wsA = join(fx.root, 'wsA');
  const wsB = join(fx.root, 'wsB');
  await Promise.all([wsA, wsB].map(dir => mkdir(dir, { recursive: true })));
  const configHome = join(fx.root, 'config');
  const station = settingsStation(wsA, configHome);
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  t.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
  });
  const settings = createSettingsService({ pf: station.pf, cwd: wsA, state: fx.state, selectPi: () => undefined });
  const service = createModelConnections({ ...fx, modelReferences: (provider, modelIds) => settings.modelReferences(provider, modelIds) });
  const [saved] = (await service.write({ ...draft, models: [{ id: chatModel }, { id: 'fixture/other-ws' }] })).connections;
  station.state({ limit: 2, workspaces: { [wsA]: ['alpha'], [wsB]: ['beta'] } });
  writeProjectSettings(join(station.configDir, 'config.toml'), 'default', 'beta', {
    workflows: { develop: { step: { build: { models: [`pi:${saved.id}/fixture/other-ws`] } } } },
  });
  const before = await readFile(fx.models, 'utf8');
  await assert.rejects(
    service.write({ action: 'set-models', ...ref(saved), remove: ['fixture/other-ws'] }),
    failure(409, '模型「fixture/other-ws」仍被引用：项目 beta · Workflow develop · 步骤 build。请先改用其他模型。'),
  );
  assert.equal(await readFile(fx.models, 'utf8'), before);
});

test('Pi model metadata maps to native models.json fields and preserves the rest under the revision guard', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [saved] = (await service.write(draft)).connections;
  const peerId = 'fixture/peer';
  const [appended] = (await service.write({ action: 'set-models', ...ref(saved), add: [{ id: peerId }] })).connections;
  const peerRow = modelRow(peerId);
  assert.deepEqual(appended.models, [modelRow(chatModel), peerRow]);
  const original = JSON.parse(await readFile(fx.models, 'utf8'));
  const provider = original.providers[saved.id];
  Object.assign(provider.models[0], { thinkingLevelMap: { xhigh: 'extra', custom: 'keep' }, name: 'Native label',
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } });
  provider.polyforgeConnection.note = 'preserve marker metadata';
  await writeFile(fx.models, JSON.stringify(original));
  const [current] = service.read().connections;
  assert.deepEqual(current.models[0], { ...modelRow(chatModel), inputPrice: 1, outputPrice: 2 });
  const change = { action: 'set-model-metadata', ...ref(current), modelId: chatModel };
  await assert.rejects(service.write(change), status(400));
  for (const invalid of [{ contextTokens: 0 }, { contextTokens: 1.5 }, { contextTokens: '1000' }, { imageInput: 'yes' },
    { efforts: ['turbo'] }, { efforts: ['low', 'low'] }, { efforts: 'high' }, { inputPrice: -1 }, { outputPrice: Number.NaN },
    { reasoning: true }, { enabled: false }]) {
    await assert.rejects(service.write({ ...change, ...invalid }), status(400));
  }
  await assert.rejects(service.write({ ...change, efforts: [], apiKey: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...change, efforts: [], modelId: 'missing' }), status(409));
  const races = await Promise.allSettled([128_000, 64_000].map(contextTokens => service.write({ ...change, contextTokens })));
  assert.equal(races.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(status(409)(races.find(result => result.status === 'rejected')?.reason));
  const [first] = service.read().connections;
  const metadata = { contextTokens: 200_000, imageInput: true, efforts: ['low', 'high', 'max'], inputPrice: 3, outputPrice: null };
  const [changed] = (await service.write({ ...change, ...ref(first), ...metadata })).connections;
  assert.deepEqual(changed.models, [{ ...modelRow(chatModel), reasoning: true, efforts: ['low', 'high', 'max'],
    contextTokens: 200_000, imageInput: true, inputPrice: 3, outputPrice: 0 }, peerRow]);
  const stored = JSON.parse(await readFile(fx.models, 'utf8'));
  assert.deepEqual(stored.providers[saved.id].models[0], { id: chatModel, name: 'Native label', reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, medium: null, max: 'max', custom: 'keep' }, contextWindow: 200_000,
    input: ['text', 'image'], cost: { input: 3, output: 0, cacheRead: 0.5, cacheWrite: 0 } });
  assert.equal(stored.providers[saved.id].polyforgeConnection.note, 'preserve marker metadata');
  assert.equal(stored.providers[saved.id].apiKey, draft.apiKey);
  const before = await readFile(fx.models, 'utf8');
  assert.deepEqual((await service.write({ ...change, ...ref(changed), contextTokens: 200_000 })).connections, [changed]);
  assert.equal(await readFile(fx.models, 'utf8'), before);
  const reset = { contextTokens: null, imageInput: false, efforts: null, inputPrice: null };
  const [cleared] = (await service.write({ ...change, ...ref(changed), ...reset })).connections;
  assert.deepEqual(cleared.models[0], { ...modelRow(chatModel), imageInput: false, inputPrice: 0, outputPrice: 0 });
  const native = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].models[0];
  assert.deepEqual(native, { id: chatModel, name: 'Native label', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0.5, cacheWrite: 0 } });
  const [none] = (await service.write({ ...change, ...ref(cleared), efforts: [] })).connections;
  assert.deepEqual(none.models[0].efforts, []);
  assert.equal(none.models[0].reasoning, false);
  secretBlind([appended, first, changed, cleared, none]);
});

test('Pi models can be disabled and enabled again without losing metadata, except the new-session default', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [saved] = (await service.write(draft)).connections;
  const peerId = 'fixture/peer';
  const [added] = (await service.write({ action: 'set-models', ...ref(saved), add: [{ id: peerId }] })).connections;
  const [two] = (await service.write({ action: 'set-model-metadata', ...ref(added), modelId: peerId, efforts: piDefaultEfforts })).connections;
  const toggle = { action: 'set-model-enabled', modelId: peerId };
  await assert.rejects(service.write({ ...toggle, ...ref(two) }), status(400));
  await assert.rejects(service.write({ ...toggle, ...ref(two), enabled: 'false' }), status(400));
  await assert.rejects(service.write({ ...toggle, ...ref(two), enabled: false, modelId: 'missing' }), status(409));
  const [disabled] = (await service.write({ ...toggle, ...ref(two), enabled: false })).connections;
  assert.deepEqual(disabled.models, [modelRow(chatModel), { ...modelRow(peerId), enabled: false, reasoning: true, efforts: piDefaultEfforts }]);
  assert.equal(disabled.status.tone, 'green');
  const stored = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id];
  assert.deepEqual(stored.models, [{ id: chatModel }]);
  assert.deepEqual(stored.polyforgeConnection.modelIds, [chatModel]);
  assert.deepEqual(stored.polyforgeConnection.disabledModels, [{ id: peerId, reasoning: true }]);
  assert.deepEqual(createModelConnections(fx).read().connections, [disabled]);
  assert.deepEqual((await service.write({ ...toggle, ...ref(disabled), enabled: false })).connections, [disabled]);
  await assert.rejects(service.write({ action: 'set-model-metadata', ...ref(disabled), modelId: peerId, contextTokens: 1 }), status(409));

  await writeFile(join(fx.piDir, 'settings.json'), JSON.stringify({ defaultProvider: saved.id, defaultModel: chatModel }));
  const off = { ...toggle, ...ref(disabled), modelId: chatModel, enabled: false };
  await assert.rejects(service.write(off), status(409));
  await writeFile(join(fx.state, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: peerId } } } }));
  const [nativeDefaultFree] = (await service.write(off)).connections;
  assert.deepEqual(nativeDefaultFree.models.map(model => [model.id, model.enabled]), [[peerId, false], [chatModel, false]]);
  await writeFile(join(fx.state, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: chatModel } } } }));
  const [restored] = (await service.write({ ...toggle, ...ref(nativeDefaultFree), modelId: chatModel, enabled: true })).connections;
  await assert.rejects(service.write({ ...toggle, ...ref(restored), modelId: chatModel, enabled: false }), status(409));
  await writeFile(join(fx.state, 'session-defaults.json'), '{');
  await assert.rejects(service.write({ ...toggle, ...ref(restored), modelId: chatModel, enabled: false }), status(409));
  const [readded] = (await service.write({ action: 'set-models', ...ref(restored), add: [{ id: peerId, contextTokens: 8_000 }] })).connections;
  assert.deepEqual(readded.models, [modelRow(chatModel), { ...modelRow(peerId), reasoning: true, efforts: piDefaultEfforts }]);
  assert.equal(JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].polyforgeConnection.disabledModels, undefined);

  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  native.providers[saved.id].polyforgeConnection.disabledModels = [{ id: chatModel }];
  await writeFile(fx.models, JSON.stringify(native));
  const [tampered] = service.read().connections;
  assert.equal(tampered.status.tone, 'amber');
  await assert.rejects(service.write({ ...toggle, ...ref(tampered), enabled: false }), status(409));
  await assert.rejects(service.write({ action: 'set-models', ...ref(tampered), add: [{ id: 'fixture/new' }] }), status(409));
  secretBlind([disabled, nativeDefaultFree, restored, readded, tampered]);
});

test('Pi models named by the host default chain or a lane step cannot be disabled, and unknown references refuse too', async t => {
  const fx = await isolated(t);
  const asked: string[][] = [];
  let references: readonly { kind: 'chain' | 'workflow'; label: string }[] | undefined = [
    { kind: 'chain', label: '主机默认回退链' },
    { kind: 'workflow', label: 'Workflow develop · 步骤 build' },
  ];
  const service = createModelConnections({ ...fx, modelReferences: async (provider, modelIds) => {
    asked.push([provider, ...modelIds]);
    const named = references;
    return named && new Map(modelIds.map(id => [id, named] as const));
  } });
  const [saved] = (await service.write(draft)).connections;
  const off = { action: 'set-model-enabled', ...ref(saved), modelId: chatModel, enabled: false };
  const before = await readFile(fx.models, 'utf8');
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) &&
    error.detail === '此模型仍被引用：主机默认回退链、Workflow develop · 步骤 build。请先改用其他模型。' &&
    JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('chain'));
  assert.deepEqual(asked, [[saved.id, chatModel]]);
  references = Array.from({ length: 7 }, (_, index) => ({ kind: 'workflow' as const, label: `Workflow develop · 步骤 s${index}` }));
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) && /步骤 s4 等 7 处。/.test((error as Error).message) &&
    !(error as Error).message.includes('s5') &&
    !JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('chain'));
  references = undefined;
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) && /无法读取主机默认回退链与工作流的模型引用/.test((error as Error).message));
  assert.equal(await readFile(fx.models, 'utf8'), before);
  references = [];
  const [disabled] = (await service.write(off)).connections;
  assert.deepEqual(disabled.models.map(model => [model.id, model.enabled]), [[chatModel, false]]);
  asked.length = 0;
  references = [{ kind: 'chain', label: '主机默认回退链' }];
  assert.deepEqual((await service.write({ ...off, ...ref(disabled) })).connections, [disabled]);
  const [enabled] = (await service.write({ ...off, ...ref(disabled), enabled: true })).connections;
  assert.equal(enabled.models[0].enabled, true);
  assert.deepEqual(asked, []);
});

test('a check reads the model list with the saved key as each protocol sends it and records only a readable list', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const key = draft.apiKey;
  for (const [protocol, address] of [['openai-completions', `${gateway.origin}/v1`], ['openai-responses', `${gateway.origin}/v1`],
    ['anthropic-messages', gateway.origin]]) await service.write({ ...authDraft, protocol, name: protocol, address });
  await service.write({ ...authDraft, harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关', address: `${gateway.origin}/claude` });
  const check = async (row: { id: string; version: string }) =>
    (await service.write({ action: 'test', ...ref(row) })).connections.find(next => next.id === row.id)!;
  const rows = service.read().connections;
  assert.deepEqual(rows.map(row => [row.harness, row.protocol]), [['pi', 'openai-completions'], ['pi', 'openai-responses'],
    ['pi', 'anthropic-messages'], ['claude', 'anthropic-messages']]);

  const [completions] = rows;
  const refused = async (answer: GatewayAnswer, message: string | RegExp) => {
    gateway.reply(answer);
    await assert.rejects(check(completions), failure(502, message));
  };
  await refused({ status: 401 }, '网关拒绝了 API Key（HTTP 401）。');
  await refused({ status: 403 }, '网关拒绝了 API Key（HTTP 403）。');
  await refused({ status: 404 }, '网关没有模型列表接口（HTTP 404），请检查地址与协议。');
  await refused({ status: 500 }, '网关返回了 HTTP 500。');
  await refused({ raw: '<html>gateway</html>' }, '网关返回的模型列表无法识别。');
  await refused({ body: { models: [] } }, '网关返回的模型列表无法识别。');
  await refused({ status: 302, location: `${gateway.origin}/elsewhere` }, '无法连接网关：网关要求重定向，请填写最终的接口地址。');
  await refused({ drop: true }, /^无法连接网关：.+。$/);
  await refused({ status: 401, raw: JSON.stringify({ error: `bad key ${key}` }) }, '网关拒绝了 API Key（HTTP 401）。');
  assert.equal(service.read().connections[0].lastCheck, undefined);

  gateway.reply({ body: { data: [{ id: 'fixture/listed' }] } });
  gateway.requests.length = 0;
  for (const row of rows) assert.ok((await check(row)).lastCheck);
  assert.deepEqual(gateway.requests, [
    { path: '/v1/models', authorization: `Bearer ${key}`, apiKey: undefined, version: undefined },
    { path: '/v1/models', authorization: `Bearer ${key}`, apiKey: undefined, version: undefined },
    { path: '/v1/models', authorization: undefined, apiKey: key, version: '2023-06-01' },
    { path: '/claude/v1/models', authorization: `Bearer ${key}`, apiKey: undefined, version: '2023-06-01' },
  ]);
  secretBlind(service.read());
});

test('a check gives up on a gateway that does not answer within 15 seconds', { timeout: 30_000 }, async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const [row] = (await service.write({ ...authDraft, address: `${gateway.origin}/v1` })).connections;
  gateway.reply({ hang: true });
  const started = Date.now();
  await assert.rejects(service.write({ action: 'test', ...ref(row) }), failure(502, '网关 15 秒内未响应。'));
  assert.ok(Date.now() - started >= 14_000);
  assert.equal(service.read().connections[0].lastCheck, undefined);
});

test('a probe lists a new gateway once and its key handle stands in for the key on the add', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const address = `${gateway.origin}/v1`;
  gateway.reply({ body: { data: [{ id: 'fixture/b' }, { id: 'fixture/a' }] } });
  const probe = { protocol: 'openai-completions', address, apiKey: draft.apiKey };
  for (const invalid of [{ protocol: 'codex' }, { address: 'http://10.0.0.1/v1' }, { apiKey: '$HOME' }, { apiKey: undefined },
    { harness: 'pi' }, { address: `${gateway.origin}/${draft.apiKey}` }]) {
    await assert.rejects(service.probe({ ...probe, ...invalid }), status(400));
  }
  assert.equal(gateway.requests.length, 0);
  const listed = await service.probe(probe);
  secretBlind(listed);
  assert.deepEqual(listed.models, [{ id: 'fixture/a' }, { id: 'fixture/b' }]);
  assert.match(listed.keyRef!, /^[0-9a-f-]{36}$/);
  assert.deepEqual(gateway.requests.map(request => [request.path, request.authorization]), [['/v1/models', `Bearer ${draft.apiKey}`]]);
  assert.deepEqual(service.read(), { connections: [] });

  const { apiKey: _key, ...keyless } = authDraft;
  const add = { ...keyless, address, keyRef: listed.keyRef, models: listed.models.map(({ id }) => ({ id })) };
  await assert.rejects(service.write({ ...add, apiKey: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...add, address: `${gateway.origin}/other` }), failure(400, renewKey));
  await assert.rejects(service.write({ ...add, keyRef: randomUUID() }), failure(400, renewKey));
  await assert.rejects(service.write({ ...add, keyRef: 7 }), failure(400, renewKey));
  const [saved] = (await service.write(add)).connections;
  assert.deepEqual(saved.models, [modelRow('fixture/a'), modelRow('fixture/b')]);
  assert.equal(JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].apiKey, draft.apiKey);
  secretBlind(saved);
  await assert.rejects(service.write({ ...add, name: '再次添加' }), failure(400, renewKey));

  gateway.reply({ status: 401 });
  await assert.rejects(service.probe(probe), failure(502, '网关拒绝了 API Key（HTTP 401）。'));
  gateway.reply({ body: { data: [] } });
  const oldest = (await service.probe(probe)).keyRef;
  for (let index = 0; index < 32; index++) await service.probe(probe);
  await assert.rejects(service.write({ ...add, keyRef: oldest }), failure(400, renewKey));
  const stale = (await service.probe(probe)).keyRef;
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 15 * 60_000 + 1000 });
  await assert.rejects(service.write({ ...add, keyRef: stale }), failure(400, renewKey));
  t.mock.timers.reset();
  assert.equal(service.read().connections.length, 1);
});

test('a probe of a saved Pi connection uses its saved key and never sends it to another address', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const [saved] = (await service.write({ ...authDraft, address: `${gateway.origin}/v1` })).connections;
  const probe = ref(saved);
  const listed = await service.probe(probe);
  assert.deepEqual(listed, { models: [{ id: 'fixture/listed' }] });
  assert.deepEqual(await service.probe({ ...probe, address: `${gateway.origin}/v1/` }), listed);
  await service.probe({ ...probe, protocol: 'anthropic-messages' });
  assert.deepEqual(gateway.requests, [
    { path: '/v1/models', authorization: `Bearer ${draft.apiKey}`, apiKey: undefined, version: undefined },
    { path: '/v1/models', authorization: `Bearer ${draft.apiKey}`, apiKey: undefined, version: undefined },
    { path: '/v1/v1/models', authorization: undefined, apiKey: draft.apiKey, version: '2023-06-01' },
  ]);
  await assert.rejects(service.probe({ ...probe, address: `${gateway.origin}/v2` }), failure(400, '更换接口地址后请重新输入 API Key。'));
  await assert.rejects(service.probe({ ...probe, apiKey: draft.apiKey }), status(400));
  await assert.rejects(service.probe({ ...probe, protocol: 'codex' }), status(400));
  await assert.rejects(service.probe({ ...probe, version: 'stale' }), status(409));
  await assert.rejects(service.probe({ id: `polyforge-${randomUUID()}`, version: saved.version }), status(409));
  await assert.rejects(service.probe({ id: 'claude-gateway', version: saved.version }), status(400));
  assert.equal(gateway.requests.length, 3);
});

test('gateway lists prefill OpenRouter and Anthropic metadata, drop unusable IDs and follow Anthropic pages', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const probe = { protocol: 'openai-completions', address: `${gateway.origin}/api/v1`, apiKey: draft.apiKey };
  gateway.reply({ body: { data: [
    { id: 'z/vision', name: 'Vision', context_length: 128_000, architecture: { input_modalities: ['text', 'image'] } },
    { id: 'a/text', display_name: 'Text', context_window: 32_000, input_modalities: ['text'] },
    { id: 'm/top', top_provider: { context_length: 64_000 }, modalities: { input: ['image'] } },
    { id: 'm/max', max_input_tokens: 200_000, context_length: 0 },
    { id: 'bad id' }, { id: 7 }, 'junk', null, { id: 'a/text', name: 'duplicate' },
  ] } });
  assert.deepEqual((await service.probe(probe)).models, [
    { id: 'a/text', name: 'Text', contextTokens: 32_000, imageInput: false },
    { id: 'm/max', contextTokens: 200_000 },
    { id: 'm/top', contextTokens: 64_000, imageInput: true },
    { id: 'z/vision', name: 'Vision', contextTokens: 128_000, imageInput: true },
  ]);
  gateway.reply({ body: [{ id: 'bare/list' }] });
  assert.deepEqual((await service.probe(probe)).models, [{ id: 'bare/list' }]);

  gateway.requests.length = 0;
  gateway.reply(path => path.includes('after_id=')
    ? { body: { data: [{ id: 'claude-b', display_name: 'B', type: 'model' }], has_more: false, first_id: 'claude-b', last_id: 'claude-b' } }
    : { body: { data: [{ id: 'claude-a', type: 'model' }], has_more: true, first_id: 'claude-a', last_id: 'claude-a' } });
  const anthropic = { protocol: 'anthropic-messages', address: gateway.origin, apiKey: draft.apiKey };
  assert.deepEqual((await service.probe(anthropic)).models, [{ id: 'claude-a' }, { id: 'claude-b', name: 'B' }]);
  assert.deepEqual(gateway.requests.map(request => [request.path, request.apiKey, request.version]), [
    ['/v1/models', draft.apiKey, '2023-06-01'], ['/v1/models?after_id=claude-a&limit=1000', draft.apiKey, '2023-06-01']]);
  let page = 0;
  gateway.requests.length = 0;
  gateway.reply(() => ({ body: { data: [{ id: `page-${++page}` }], has_more: true, last_id: `page-${page}` } }));
  assert.equal((await service.probe(anthropic)).models.length, 10);
  assert.equal(gateway.requests.length, 10);
});

test('Pi preset provider keys are written to native auth.json without echoing the key', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const auth = join(fx.piDir, 'auth.json');
  const key = { action: 'set-provider-key', provider: 'deepseek', apiKey: 'synthetic-model-key' };
  for (const invalid of [{ provider: 'polyforge-x' }, { provider: 'Deep Seek' }, { provider: '' }, { apiKey: '!command' },
    { apiKey: '$HOME' }, { apiKey: '' }, { id: 'x' }]) {
    await assert.rejects(service.write({ ...key, ...invalid }), status(400));
  }
  await assert.rejects(readFile(auth), { code: 'ENOENT' });
  const result = await service.write(key);
  secretBlind(result);
  assert.deepEqual(result, { connections: [] });
  assert.deepEqual(JSON.parse(await readFile(auth, 'utf8')), { deepseek: { type: 'api_key', key: draft.apiKey } });
  assert.equal((await stat(auth)).mode & 0o777, 0o600);
  const oauth = { type: 'oauth', access: 'a', refresh: 'r', expires: 1 };
  await writeFile(auth, JSON.stringify({ deepseek: { type: 'api_key', key: 'old', env: { X: 'y' } }, anthropic: oauth, other: { keep: true } }));
  await service.write({ ...key, apiKey: 'synthetic-replacement-key' });
  assert.deepEqual(JSON.parse(await readFile(auth, 'utf8')), { deepseek: { type: 'api_key', key: 'synthetic-replacement-key' },
    anthropic: oauth, other: { keep: true } });
  const before = await readFile(auth, 'utf8');
  await assert.rejects(service.write({ ...key, provider: 'anthropic' }), status(409));
  await mkdir(`${auth}.lock`);
  await assert.rejects(service.write(key), status(409));
  await rm(`${auth}.lock`, { recursive: true });
  await writeFile(fx.piVersion, '9.0.0');
  await assert.rejects(service.write(key), status(409));
  assert.equal(await readFile(auth, 'utf8'), before);
});

test('a connection write needs the oldest supported Pi or Claude Code release; a removal needs neither', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const piGateway = { ...authDraft };
  const claudeGateway = { action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关',
    address: 'https://claude.example.invalid', apiKey: draft.apiKey };
  const providerKey = { action: 'set-provider-key', provider: 'deepseek', apiKey: draft.apiKey };
  const auth = join(fx.piDir, 'auth.json');
  const oldPi = failure(409, '保存连接需要 Pi 1.x（不低于 1.4.0）。');
  const oldClaude = failure(409, '保存网关需要 Claude Code 2.x（不低于 2.1.326）。');
  await writeFile(fx.piVersion, '1.3.9');
  await writeFile(fx.versions, '2.1.325 (Claude Code)');
  await assert.rejects(service.write(piGateway), oldPi);
  await assert.rejects(service.write(providerKey), oldPi);
  await assert.rejects(service.write(claudeGateway), oldClaude);
  for (const path of [fx.models, auth, fx.settings]) await assert.rejects(readFile(path), { code: 'ENOENT' });
  await writeFile(fx.piVersion, '1.4.0');
  await writeFile(fx.versions, '2.1.326 (Claude Code)');
  const [pi] = (await service.write(piGateway)).connections;
  const [, claude] = (await service.write(claudeGateway)).connections;
  assert.deepEqual([pi.harness, claude.harness], ['pi', 'claude']);
  await writeFile(fx.piVersion, '1.3.9');
  await writeFile(fx.versions, '2.1.325 (Claude Code)');
  await assert.rejects(service.write({ action: 'test', ...ref(pi) }), oldPi);
  await assert.rejects(service.write({ action: 'set-models', ...ref(pi), add: [{ id: 'fixture/other' }] }), oldPi);
  await assert.rejects(service.write({ action: 'edit', ...ref(claude), name: '改名', protocol: claude.protocol, address: claude.address }), oldClaude);
  assert.deepEqual((await service.write({ action: 'remove', ...ref(claude) })).connections.map(row => row.id), [pi.id]);
  assert.deepEqual((await service.write({ action: 'remove', ...ref(pi) })).connections, []);
});

test('a host whose folder is the user\'s home does not take the gateway it wrote for somebody else\'s sign-in', async t => {
  const fx = await isolated(t);
  const fake = await fakeGateway(t);
  const home = join(fx.root, 'home');
  const service = createModelConnections({ ...fx, cwd: home, localFixtureOrigin: fake.origin });
  const [row] = (await service.write({ action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关',
    address: fake.origin, apiKey: draft.apiKey })).connections;
  const [tested] = (await service.write({ action: 'test', ...ref(row!) })).connections;
  assert.ok(tested!.lastCheck);
  const edit = { action: 'edit', name: '改名', protocol: 'anthropic-messages', address: fake.origin };
  const [edited] = (await service.write({ ...edit, ...ref(tested!) })).connections;
  assert.equal(edited!.name, '改名');
  await writeFile(join(home, '.claude', 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'unmanaged' } }));
  await assert.rejects(service.write({ action: 'test', ...ref(edited!) }), status(409));
});

test('Claude gateway writes the native env pair and preserves unrelated settings', async t => {
  const fx = await isolated(t);
  const fake = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: fake.origin });
  const gateway = { action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关', address: fake.origin, apiKey: draft.apiKey };
  const bypass = { env: { UNRELATED: 'keep-me' }, permissions: { defaultMode: 'default' }, hooks: {} };
  await writeFile(fx.settings, JSON.stringify(bypass));
  await writeFile(fx.versions, '3.0.0 (Claude Code)');
  await assert.rejects(service.write(gateway), status(409));
  await writeFile(fx.versions, '2.1.326 (Claude Code)');
  const shadow = join(fx.cwd, '.claude');
  await mkdir(shadow);
  for (const file of ['settings.json', 'settings.local.json']) {
    await writeFile(join(shadow, file), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'unmanaged' } }));
    await assert.rejects(service.write(gateway), status(409), file);
    await rm(join(shadow, file));
  }
  await rm(shadow, { recursive: true });
  const local = { ...bypass, env: { ...bypass.env, ANTHROPIC_AUTH_TOKEN: 'unmanaged' } };
  await writeFile(fx.settings, JSON.stringify(local));
  await assert.rejects(service.write(gateway), status(409));
  assert.deepEqual(JSON.parse(await readFile(fx.settings, 'utf8')), local);
  await writeFile(fx.settings, JSON.stringify(bypass));
  const response = await service.write(gateway);
  secretBlind(response);
  const [row] = response.connections;
  assert.equal(row.harness, 'claude');
  assert.equal(row.protocol, 'anthropic-messages');
  assert.equal(row.hasApiKey, true);
  assert.deepEqual(row.models, []);
  await assert.rejects(service.write({ action: 'set-models', ...ref(row), add: [{ id: chatModel }] }), status(400));
  await assert.rejects(service.write({ action: 'set-model-metadata', ...ref(row), modelId: chatModel, efforts: [] }), status(400));
  await assert.rejects(service.write({ action: 'set-model-enabled', ...ref(row), modelId: chatModel, enabled: false }), status(400));
  assert.equal((await stat(fx.settings)).mode & 0o777, 0o600);
  const { env, permissions, hooks } = JSON.parse(await readFile(fx.settings, 'utf8'));
  assert.deepEqual(env, { ...bypass.env, ANTHROPIC_BASE_URL: gateway.address, ANTHROPIC_AUTH_TOKEN: gateway.apiKey });
  assert.deepEqual(permissions, bypass.permissions);
  assert.deepEqual(hooks, bypass.hooks);
  await assert.rejects(service.write(gateway), status(409));
  assert.ok((await service.write({ action: 'test', id: row.id, version: row.version })).connections[0].lastCheck);
  assert.deepEqual(fake.requests, [{ path: '/v1/models', authorization: `Bearer ${draft.apiKey}`, apiKey: undefined, version: '2023-06-01' }]);
  const edit = { action: 'edit', id: row.id, version: row.version, name: row.name, protocol: row.protocol, address: row.address };
  await assert.rejects(service.write({ ...edit, address: 'https://claude.example.invalid:8080' }), status(400));
  await assert.rejects(service.write({ ...edit, protocol: 'openai-completions' }), status(400));
  await assert.rejects(service.write({ ...edit, name: draft.apiKey }), status(400));
  const tampered = JSON.parse(await readFile(fx.settings, 'utf8'));
  tampered.polyforgeConnection.name = draft.apiKey;
  await writeFile(fx.settings, JSON.stringify(tampered));
  assert.deepEqual(service.read(), { connections: [] });
});

test('editing a connection whose native config changed: Pi asks for the fix in Pi, a Claude gateway for its key again', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const [saved] = (await service.write({ ...authDraft, address: `${gateway.origin}/v1` })).connections;
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  native.providers[saved.id].headers = { 'x-team': 'set in Pi' };
  await writeFile(fx.models, JSON.stringify(native));
  const [amber] = service.read().connections;
  assert.equal(amber.status.tone, 'amber');
  const edit = { action: 'edit', ...ref(amber), protocol: amber.protocol, address: amber.address, name: amber.name };
  const fixInPi = '此连接已在 Pi 配置中被改动，请先修复。';
  await assert.rejects(service.write(edit), failure(409, fixInPi));
  await assert.rejects(service.write({ ...edit, apiKey: 'synthetic-replacement-key' }), failure(409, fixInPi));
  await service.write({ action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关', address: gateway.origin,
    apiKey: draft.apiKey });
  const settings = JSON.parse(await readFile(fx.settings, 'utf8'));
  settings.env.ANTHROPIC_BASE_URL = 'https://elsewhere.example.invalid';
  await writeFile(fx.settings, JSON.stringify(settings));
  const claudeRow = service.read().connections.find(row => row.harness === 'claude')!;
  assert.equal(claudeRow.status.tone, 'amber');
  const claudeEdit = { action: 'edit', ...ref(claudeRow), protocol: claudeRow.protocol, address: claudeRow.address, name: claudeRow.name };
  await assert.rejects(service.write(claudeEdit), failure(400, '更换接口地址或修复原生配置时，请重新输入 API Key。'));
  const fixed = (await service.write({ ...claudeEdit, apiKey: 'synthetic-replacement-key' })).connections.find(row => row.harness === 'claude');
  assert.equal(fixed?.status.tone, 'green');
});

test('removing a Pi connection drops its provider entry, unless one of its models is the default or still named', async t => {
  const fx = await isolated(t);
  let references: readonly { kind: 'chain' | 'workflow'; label: string }[] | undefined = [];
  const service = createModelConnections({ ...fx, modelReferences: async (_provider, modelIds) => {
    const named = references;
    return named && new Map(modelIds.map(id => [id, named] as const));
  } });
  await writeFile(fx.models, JSON.stringify({ providers: { openai: { apiKey: '$UNMANAGED_KEY' } }, other: { value: 12 } }));
  const [saved] = (await service.write({ ...draft, models: [{ id: chatModel }, { id: 'fixture/peer' }] })).connections;
  const remove = { action: 'remove', ...ref(saved) };
  await assert.rejects(service.write({ ...remove, extra: 1 }), status(400));
  await assert.rejects(service.write({ ...remove, version: 'stale' }), status(409));
  const defaults = join(fx.state, 'session-defaults.json');
  await writeFile(defaults, JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: chatModel } } } }));
  await assert.rejects(service.write(remove),
    (error: unknown) => failure(409, `模型「${chatModel}」是新会话默认值，请先在「默认值」中改用其他模型。`)(error) &&
      JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('defaults'));
  await rm(defaults);
  references = [{ kind: 'chain', label: '主机默认回退链' }];
  await assert.rejects(service.write(remove),
    (error: unknown) => failure(409, `模型「${chatModel}」仍被引用：主机默认回退链。请先改用其他模型。`)(error) &&
      JSON.parse((error as { extra?: { text: string } }).extra?.text ?? '{}').referenceKinds?.includes('chain'));
  references = undefined;
  await assert.rejects(service.write(remove), failure(409, /无法读取主机默认回退链与工作流的模型引用/));
  references = [];
  assert.deepEqual((await service.write(remove)).connections, []);
  assert.deepEqual(JSON.parse(await readFile(fx.models, 'utf8')), { providers: { openai: { apiKey: '$UNMANAGED_KEY' } }, other: { value: 12 } });
  assert.equal((await stat(fx.models)).mode & 0o777, 0o600);
});

test('an amber Pi connection, which only Pi could repair, can be removed, and so can a Claude gateway', async t => {
  const fx = await isolated(t);
  const gateway = await fakeGateway(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: gateway.origin });
  const [saved] = (await service.write({ ...authDraft, address: `${gateway.origin}/v1` })).connections;
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  native.providers[saved.id].headers = { 'x-team': 'set in Pi' };
  await writeFile(fx.models, JSON.stringify(native));
  const [amber] = service.read().connections;
  assert.equal(amber.status.tone, 'amber');
  assert.deepEqual((await service.write({ action: 'remove', ...ref(amber) })).connections, []);
  assert.deepEqual(JSON.parse(await readFile(fx.models, 'utf8')), { providers: {} });
  const bypass = { env: { UNRELATED: 'keep-me' }, permissions: { defaultMode: 'default' } };
  await writeFile(fx.settings, JSON.stringify(bypass));
  const [claudeRow] = (await service.write({ action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关',
    address: gateway.origin, apiKey: draft.apiKey })).connections;
  assert.deepEqual((await service.write({ action: 'remove', ...ref(claudeRow) })).connections, []);
  assert.deepEqual(JSON.parse(await readFile(fx.settings, 'utf8')), bypass);
  await writeFile(fx.settings, JSON.stringify({ permissions: {} }));
  const [alone] = (await service.write({ action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: 'Claude 网关',
    address: gateway.origin, apiKey: draft.apiKey })).connections;
  await service.write({ action: 'remove', ...ref(alone) });
  assert.deepEqual(JSON.parse(await readFile(fx.settings, 'utf8')), { permissions: {} });
});

test('public HTTP and HTTPS gateways retain their scheme, path and custom port in the native config', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const address = 'http://1.1.1.1:8080';
  const [original] = (await service.write({ ...draft, address: `${address}/` })).connections;
  assert.equal(original.address, address);
  assert.equal(original.status.tone, 'green');
  const edit = { action: 'edit', id: original.id, version: original.version, name: draft.name, protocol: draft.protocol,
    address: 'http://1.1.1.1:8181/v1' };
  await assert.rejects(service.write(edit), status(400));
  const [edited] = (await service.write({ ...edit, apiKey: 'synthetic-replacement-key' })).connections;
  assert.equal(edited.address, edit.address);
  const variants = ['https://gateway.example.invalid:8443/v1', 'http://[2606:4700:4700::1111]:8080/v1'];
  for (const address of variants) await service.write({ ...draft, address });
  const { connections } = createModelConnections(fx).read();
  assert.deepEqual(connections.map(row => row.address), [edit.address, ...variants]);
  secretBlind(connections);
  assert.doesNotMatch(JSON.stringify(connections), /synthetic-replacement-key/);
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  assert.equal(native.providers[original.id].baseUrl, edit.address);
  assert.equal(native.providers[original.id].apiKey, 'synthetic-replacement-key');
  native.providers[original.id].baseUrl = 'http://127.0.0.1:8181';
  await writeFile(fx.models, JSON.stringify(native));
  const [mismatched] = service.read().connections;
  assert.equal(mismatched.address, edit.address);
  assert.equal(mismatched.status.tone, 'amber');
  await assert.rejects(service.write({ action: 'test', id: original.id, version: mismatched.version }), status(409));
  await assert.rejects(service.probe(ref(mismatched)), status(409));
});

test('invalid destinations, unsupported dialects and credential expressions are refused before writing', async t => {
  const fx = await isolated(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: 'http://127.0.0.1:38321' });
  const destinations = ['http://127.0.0.1:38322', 'http://localhost:38321', 'http://127.1:38321',
    'https://127.0.0.1', 'https://[::1]', 'https://router.local', 'http://metadata.google.internal:8080',
    'http://10.0.0.1:8080', 'http://169.254.169.254:8080', 'http://192.168.1.1:8080', 'http://[::ffff:127.0.0.1]:8080',
    'http://[fd00::1]:8080', 'http://0x01010101:8080', 'http://gateway.example.invalid:0', 'http://gateway.example.invalid:65536',
    'http://user:password@gateway.example.invalid:8080', 'http://gateway.example.invalid:8080/v1?key=x',
    'http://gateway.example.invalid:8080/v1#key', 'https://gateway.example.invalid/v1/%2f',
    'https:///gateway.example.invalid', 'ftp://gateway.example.invalid/v1'];
  for (const address of destinations) {
    await assert.rejects(service.write({ ...draft, address }), status(400));
    await assert.rejects(service.probe({ protocol: draft.protocol, address, apiKey: draft.apiKey }), status(400));
  }
  for (const apiKey of ['!command', '$HOME', '${SECRET}', 'a$$b', 'a$!b', 'fixture\nkey']) {
    await assert.rejects(service.write({ ...draft, apiKey }), status(400));
  }
  for (const protocol of ['openai', 'codex', 'claude-native']) await assert.rejects(service.write({ ...draft, protocol }), status(400));
  await assert.rejects(service.write({ ...draft, headers: { 'X-Test': 'bad' } }), status(400));
  await assert.rejects(service.write({ ...draft, modelId: chatModel }), status(400));
  await assert.rejects(service.write({ ...draft, name: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...draft, models: [{ id: draft.apiKey }] }), status(400));
  await assert.rejects(service.write({ ...draft, models: Array.from({ length: 501 }, (_, index) => ({ id: `fixture/m${index}` })) }), status(400));
  assert.deepEqual(service.read(), { connections: [] });
});

async function loopback(t: TestContext, server: ReturnType<typeof createServer>): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(done => server.close(() => done())); });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return `http://127.0.0.1:${addr.port}`;
}

test('station requires login for model writes and probes and serves the updated Pi connection', async t => {
  const fx = await isolated(t);
  const password = 'synthetic workstation password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: fx.state, PF_STATION_WORKSPACE: fx.cwd });
  const station = createStation({ config, adapters: { pi, claude: createClaudeAdapter(() => fx.executable('claude'), fx.state) } });
  station.server.listen(0, '127.0.0.1');
  t.after(() => station.close());
  await once(station.server, 'listening');
  const bound = station.server.address();
  assert.ok(bound && typeof bound === 'object');
  config.origin.port = String(bound.port);
  const url = new URL('/api/settings/connections', config.origin);
  const post = (body: object, session?: string, target = url) => fetch(target, { method: 'POST',
    headers: { 'content-type': 'application/json', ...(session ? { cookie: session } : {}) }, body: JSON.stringify(body) });
  const login = await post({ password }, undefined, new URL('/api/web-auth', config.origin));
  assert.equal(login.status, 200);
  const session = login.headers.get('set-cookie')?.split(';')[0];
  assert.ok(session);
  const saved = await post(authDraft, session);
  assert.equal(saved.status, 200);
  const { connections: [row] } = await saved.json() as { connections: ModelConnection[] };
  assert.deepEqual(row.models, []);
  const add = { action: 'set-models', ...ref(row), add: [{ id: chatModel }] };
  assert.equal((await post(add)).status, 401);
  const added = await post(add, session);
  assert.equal(added.status, 200);
  const projection = await added.json() as { connections: ModelConnection[] };
  assert.deepEqual(projection.connections[0].models, [modelRow(chatModel)]);
  assert.deepEqual(await (await fetch(url, { headers: { cookie: session } })).json(), projection);
  secretBlind(projection);
  const stale = await post(add, session);
  assert.equal(stale.status, 409);
  secretBlind(await stale.json());
  const setMetadata = { action: 'set-model-metadata', ...ref(projection.connections[0]), modelId: chatModel, efforts: piDefaultEfforts };
  assert.equal((await post(setMetadata)).status, 401);
  const updated = await post(setMetadata, session);
  assert.equal(updated.status, 200);
  const updatedProjection = await updated.json() as { connections: ModelConnection[] };
  assert.deepEqual(updatedProjection.connections[0].models, [{ ...modelRow(chatModel), reasoning: true, efforts: piDefaultEfforts }]);
  assert.deepEqual(await (await fetch(url, { headers: { cookie: session } })).json(), updatedProjection);
  secretBlind(updatedProjection);

  const models = new URL('/api/settings/connections/models', config.origin);
  const probe = { protocol: 'openai-completions', address: 'http://127.0.0.1:9/v1', apiKey: draft.apiKey };
  assert.equal((await post(probe, undefined, models)).status, 401);
  assert.equal((await fetch(models, { headers: { cookie: session } })).status, 405);
  assert.equal((await post(probe, session, new URL('?id=x', models))).status, 400);
  const local = await post(probe, session, models);
  assert.equal(local.status, 400);
  secretBlind(await local.json());
  assert.equal((await post({ ...probe, padding: 'x'.repeat(9 * 1024) }, session, models)).status, 413);
});

test('a real Pi CLI accepts empty auth and Pi RPC uses the appended model against a loopback fixture', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 20_000,
}, async t => {
  const fx = await isolated(t, 'pi');
  const requests: { url?: string; authorization?: string; model: string }[] = [];
  const server = createServer(async (req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ object: 'list', data: [{ id: chatModel }] }));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, authorization: req.headers.authorization, model });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const choice of [{ delta: { role: 'assistant', content: 'fixture reply' }, finish_reason: null }, { delta: {}, finish_reason: 'stop' }]) {
      res.write(`data: ${JSON.stringify({ id: 'fixture', object: 'chat.completion.chunk', created: 1, model,
        choices: [{ index: 0, ...choice }] })}\n\n`);
    }
    res.end('data: [DONE]\n\n');
  });
  const localFixtureOrigin = await loopback(t, server);
  const service = createModelConnections({ ...fx, localFixtureOrigin });
  const sentinelModel = 'sentinel/pi-model-config-loaded';
  await writeFile(fx.models, JSON.stringify({ providers: { sentinel: {
    baseUrl: `${localFixtureOrigin}/v1`, api: draft.protocol, apiKey: 'synthetic-sentinel-key', models: [{ id: sentinelModel }],
  } } }));
  const [connection] = (await service.write({ ...authDraft, address: `${localFixtureOrigin}/v1` })).connections;
  assert.deepEqual(connection.models, []);
  await service.write({ action: 'test', ...ref(connection) });
  const list = async () => {
    const { stdout, stderr } = await promisify(execFile)(process.env.PF_STATION_PI!, ['--offline', '--list-models'], { cwd: fx.cwd });
    assert.doesNotMatch(stderr, /models\.json/i);
    return stdout;
  };
  const emptyCatalog = await list();
  assert.ok(emptyCatalog.includes(sentinelModel));
  assert.ok(!emptyCatalog.includes(connection.id));
  const [withModel] = (await service.write({ action: 'set-models', ...ref(connection), add: [{ id: chatModel }] })).connections;
  assert.deepEqual(withModel.models, [modelRow(chatModel)]);
  const listed = await list();
  assert.ok(listed.includes(connection.id) && listed.includes(chatModel));
  const available = async () => (await pi.catalog!(fx.cwd))?.models.find(model => model.provider === connection.id && model.id === chatModel);
  assert.deepEqual((await available())?.efforts, ['off']);
  await service.write({ action: 'set-model-metadata', ...ref(withModel), modelId: chatModel, efforts: ['low', 'high', 'xhigh'] });
  assert.deepEqual((await available())?.efforts, ['low', 'high', 'xhigh']);
  const [enabled] = service.read().connections;
  await service.write({ action: 'set-model-enabled', ...ref(enabled), modelId: chatModel, enabled: false });
  assert.equal(await available(), undefined);
  assert.ok(!(await list()).includes(chatModel));
  const [parked] = service.read().connections;
  await service.write({ action: 'set-model-enabled', ...ref(parked), modelId: chatModel, enabled: true });
  assert.deepEqual((await available())?.efforts, ['low', 'high', 'xhigh']);
  assert.deepEqual(requests, []);
  const events: Record<string, unknown>[] = [];
  const stateDir = join(fx.state, 'runtime');
  await mkdir(stateDir);
  const done = Promise.withResolvers<void>();
  const runtime = await pi.start({ id: randomUUID(), cwd: fx.cwd, stateDir, access: undefined, requested: { model: { provider: connection.id, id: chatModel } },
    onEvent: event => { events.push(event); if (event.type === 'prompt_done') done.resolve(); }, onExit: () => done.resolve() });
  t.after(() => runtime.close());
  await runtime.prompt('fixture text');
  await done.promise;
  assert.deepEqual(requests, [{ url: '/v1/chat/completions', authorization: `Bearer ${draft.apiKey}`, model: chatModel }]);
  assert.ok(JSON.stringify(events).includes('fixture reply'));
});

test('a real Claude conversation uses the saved Bearer gateway on a loopback custom port', {
  skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 20_000,
}, async t => {
  const fx = await isolated(t, 'claude');
  const model = 'claude-sonnet-4-6';
  const requests: { path?: string; authenticated: boolean; model: string }[] = [];
  const server = createServer(async (req, res) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.method === 'GET' && path === '/gateway/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ data: [{ id: model, type: 'model' }], has_more: false, first_id: model, last_id: model }));
    }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    requests.push({ path, authenticated: req.headers.authorization === `Bearer ${draft.apiKey}`, model: body.model });
    if (requests.at(-1)?.path !== '/gateway/v1/messages') return res.writeHead(404).end();
    const usage = { input_tokens: 4, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 };
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, fields: Record<string, unknown> = {}) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`);
    send('message_start', { message: { id: 'msg_fixture', type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage } });
    send('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'fixture reply' } });
    send('content_block_stop', { index: 0 });
    send('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } });
    send('message_stop');
    res.end();
  });
  const localFixtureOrigin = await loopback(t, server);
  const service = createModelConnections({ ...fx, localFixtureOrigin });
  const [row] = (await service.write({ action: 'add', harness: 'claude', protocol: 'anthropic-messages', name: draft.name,
    address: `${localFixtureOrigin}/gateway`, apiKey: draft.apiKey })).connections;
  await service.write({ action: 'test', id: row.id, version: row.version });
  assert.deepEqual(requests, []);
  const events: Record<string, unknown>[] = [];
  const stateDir = join(fx.state, 'runtime');
  await mkdir(stateDir);
  const done = Promise.withResolvers<void>();
  const runtime = await createClaudeAdapter(() => fx.executable('claude'), fx.state).start({ id: randomUUID(), cwd: fx.cwd, stateDir, requested: { model: { id: model } }, access: { autonomy: 'ask', files: 'any', network: 'open', confirm: [], deny: [] },
    onEvent: event => { events.push(event); if (event.type === 'agent_settled') done.resolve(); }, onExit: () => done.resolve() });
  t.after(() => runtime.close());
  await runtime.prompt('fixture text');
  await done.promise;
  assert.deepEqual(requests, [{ path: '/gateway/v1/messages', authenticated: true, model }]);
  assert.ok(JSON.stringify(events).includes('fixture reply'));
});
