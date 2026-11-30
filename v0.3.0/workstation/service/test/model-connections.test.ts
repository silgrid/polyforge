import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { promisify } from 'node:util';
import { claude } from '../adapters/claude.ts';
import { pi } from '../adapters/pi.ts';
import { readConfig } from '../config.ts';
import { createModelConnections } from '../model-connections.ts';
import { HttpError } from '../http.ts';
import { createStation } from '../station.ts';

const draft = { action: 'add', protocol: 'openai-completions', name: '团队网关', address: 'https://gateway.example.invalid/v1',
  modelId: 'fixture/team-chat', apiKey: 'synthetic-model-key' };
const status = (expected: number) => (error: unknown) => error instanceof HttpError && error.status === expected && !error.message.includes(draft.apiKey);
const secretBlind = (input: unknown) => assert.doesNotMatch(JSON.stringify(input), /synthetic-(?:model|replacement)-key|"apiKey"/);
const { modelId: legacyModelId, ...authDraft } = draft;
const ref = ({ id, version }: { id: string; version: string }) => ({ id, version });
const modelRow = (id: string) => ({ id, name: id, enabled: true });
const piDefaultEfforts = ['off', 'minimal', 'low', 'medium', 'high'];

async function isolated(t: TestContext, runtime?: 'pi' | 'claude') {
  const root = await mkdtemp(join(tmpdir(), 'pf-model-connections-'));
  const cwd = join(root, 'workspace');
  const state = join(root, 'state');
  // Pi and Claude keep their configuration in the default ~/.pi/agent and ~/.claude of the station's HOME.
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
  for (const [path, versionFile, version] of [[piBin, piVersion, '1.4.0'], [claudeBin, versions, '2.1.322 (Claude Code)']]) {
    await writeFile(versionFile, version);
    await writeFile(path, `#!/usr/bin/env node\nif(process.argv[2]!=='--version') process.exit(7);\n` +
      `import('node:fs').then(fs=>console.log(fs.readFileSync(${JSON.stringify(versionFile)},'utf8')));\n`, { mode: 0o700 });
  }
  // No capability tier or lane step names a model unless a test says so.
  const modelReferences = async (_provider: string, _modelId: string): Promise<readonly string[] | undefined> => [];
  return { root, state, cwd, piDir, claudeDir, piVersion, versions, models: join(piDir, 'models.json'), settings: join(claudeDir, 'settings.json'),
    modelReferences };
}

test('Pi native config is private, atomic, versioned and preserves bypass providers', async t => {
  const fx = await isolated(t);
  const target = join(fx.root, 'dotfiles-models.json');
  await writeFile(target, '\uFEFF{\n// preserve config\n"providers":{"openai":{"apiKey":"$UNMANAGED_KEY"},},"other":{"value":12,},\n}');
  await symlink(target, fx.models);
  const service = createModelConnections(fx);
  assert.deepEqual(service.read(), { connections: [] });
  const result = await service.write(draft);
  secretBlind(result);
  const [first] = result.connections;
  assert.match(first.id, /^polyforge-/);
  assert.equal(first.hasApiKey, true);
  assert.equal(first.models[0].id, draft.modelId);
  assert.equal(await readFile(fx.models, 'utf8'), await readFile(target, 'utf8'));
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.ok((await lstat(fx.models)).isSymbolicLink());
  const stored = JSON.parse(await readFile(target, 'utf8'));
  assert.equal(stored.providers[first.id].apiKey, draft.apiKey);
  assert.equal(stored.providers[first.id].api, draft.protocol);
  assert.equal(stored.providers[first.id].baseUrl, draft.address);
  assert.deepEqual(stored.providers.openai, { apiKey: '$UNMANAGED_KEY' });
  assert.deepEqual(stored.other, { value: 12 });
  secretBlind(createModelConnections(fx).read());

  const check = { action: 'test', id: first.id, version: first.version };
  await assert.rejects(service.write({ ...check, address: draft.address }), status(400));
  const checked = await service.write(check);
  assert.ok(checked.connections[0].lastCheck);
  await service.write(check);
  assert.equal((await stat(join(fx.state, 'model-connections'))).mode & 0o777, 0o700);
  assert.equal((await stat(join(fx.state, 'model-connections', 'checks.json'))).mode & 0o777, 0o600);
  secretBlind(checked);

  const edit = { action: 'edit', id: first.id, version: first.version, name: '改名网关', protocol: draft.protocol,
    address: draft.address, modelId: draft.modelId };
  await assert.rejects(service.write({ ...edit, address: 'https://replacement.example.invalid/v1' }), status(400));
  await assert.rejects(service.write({ ...edit, protocol: 'anthropic-messages' }), status(400));
  await assert.rejects(service.write({ ...edit, name: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...edit, modelId: draft.apiKey }), status(400));
  const renamed = (await service.write(edit)).connections[0];
  assert.equal(renamed.name, edit.name);
  assert.equal(renamed.lastCheck, undefined);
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
  const service = createModelConnections(fx);
  const [saved] = (await service.write(authDraft)).connections;
  assert.deepEqual(saved.models, []);
  assert.equal(saved.hasApiKey, true);
  assert.equal(saved.status.tone, 'green');
  assert.deepEqual(createModelConnections(fx).read().connections, [saved]);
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

test('Pi appends models from a legacy marker, rejects stale writes and retains native metadata', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [original] = (await service.write(draft)).connections;
  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  const provider = native.providers[original.id];
  const legacyModel = { id: legacyModelId, name: 'Team Chat', reasoning: true, input: ['text', 'image'], contextWindow: 100_000 };
  provider.models = [legacyModel];
  provider.polyforgeConnection = { name: original.name, address: original.address, modelId: legacyModelId };
  await writeFile(fx.models, JSON.stringify(native));
  const [legacy] = service.read().connections;
  const legacyRow = { ...modelRow(legacyModelId), reasoning: true, efforts: piDefaultEfforts, contextTokens: 100_000, imageInput: true };
  assert.deepEqual(legacy.models, [legacyRow]);
  assert.equal(legacy.status.tone, 'green');
  const add = { action: 'add-model', ...ref(legacy) };
  await assert.rejects(service.write(add), status(400));
  await assert.rejects(service.write({ ...add, modelId: 'bad model' }), status(400));
  await assert.rejects(service.write({ ...add, modelId: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...add, modelId: 'fixture/second', apiKey: draft.apiKey }), status(400));
  await assert.rejects(service.write({ ...add, id: `polyforge-${randomUUID()}`, modelId: 'fixture/second' }), status(409));

  const concurrent = await Promise.allSettled(['fixture/second', 'fixture/third'].map(modelId => service.write({ ...add, modelId })));
  const winners = concurrent.filter(result => result.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const [loser] = concurrent.filter(result => result.status === 'rejected');
  assert.ok(status(409)(loser?.reason));
  const [appended] = winners[0].value.connections;
  const addedId = appended.models[1].id;
  assert.ok(['fixture/second', 'fixture/third'].includes(addedId));
  assert.deepEqual(appended.models, [legacyRow, modelRow(addedId)]);
  assert.deepEqual(createModelConnections(fx).read().connections, [appended]);
  const bytes = await readFile(fx.models, 'utf8');
  const savedProvider = JSON.parse(bytes).providers[legacy.id];
  assert.deepEqual(savedProvider.models, [legacyModel, { id: addedId }]);
  assert.deepEqual(savedProvider.polyforgeConnection.modelIds, [legacyModelId, addedId]);
  assert.equal(savedProvider.apiKey, draft.apiKey);
  assert.deepEqual((await service.write({ ...add, ...ref(appended), modelId: addedId })).connections, [appended]);
  assert.equal(await readFile(fx.models, 'utf8'), bytes);
  await assert.rejects(service.write({ ...add, modelId: addedId }), status(409));

  const edit = { action: 'edit', ...ref(appended), protocol: appended.protocol, address: appended.address, name: '新网关' };
  const [edited] = (await service.write({ ...edit, apiKey: 'synthetic-replacement-key' })).connections;
  assert.deepEqual(edited.models, appended.models);
  const editedProvider = JSON.parse(await readFile(fx.models, 'utf8')).providers[legacy.id];
  assert.deepEqual(editedProvider.models, savedProvider.models);
  assert.equal(editedProvider.apiKey, 'synthetic-replacement-key');
  const [replaced] = (await service.write({ ...edit, ...ref(edited), modelId: 'fixture/replacement' })).connections;
  assert.deepEqual(replaced.models, [modelRow('fixture/replacement'), modelRow(addedId)]);
  const [deduped] = (await service.write({ ...edit, ...ref(replaced), modelId: addedId })).connections;
  assert.deepEqual(deduped.models, [modelRow(addedId)]);
  secretBlind([appended, edited, replaced, deduped]);
});

test('Pi model metadata maps to native models.json fields and preserves the rest under the revision guard', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const [saved] = (await service.write(draft)).connections;
  const peerId = 'fixture/peer';
  await assert.rejects(service.write({ action: 'add-model', ...ref(saved), modelId: peerId, reasoning: null }), status(400));
  const [appended] = (await service.write({ action: 'add-model', ...ref(saved), modelId: peerId, reasoning: false })).connections;
  const peerRow = { ...modelRow(peerId), reasoning: false, efforts: [] };
  assert.deepEqual(appended.models, [modelRow(legacyModelId), peerRow]);
  const original = JSON.parse(await readFile(fx.models, 'utf8'));
  const provider = original.providers[saved.id];
  Object.assign(provider.models[0], { thinkingLevelMap: { xhigh: 'extra', custom: 'keep' }, name: 'Native label',
    cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } });
  provider.polyforgeConnection.note = 'preserve marker metadata';
  await writeFile(fx.models, JSON.stringify(original));
  const [current] = service.read().connections;
  assert.deepEqual(current.models[0], { ...modelRow(legacyModelId), inputPrice: 1, outputPrice: 2 });
  const change = { action: 'set-model-metadata', ...ref(current), modelId: legacyModelId };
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
  assert.deepEqual(changed.models, [{ ...modelRow(legacyModelId), reasoning: true, efforts: ['low', 'high', 'max'],
    contextTokens: 200_000, imageInput: true, inputPrice: 3, outputPrice: 0 }, peerRow]);
  const stored = JSON.parse(await readFile(fx.models, 'utf8'));
  assert.deepEqual(stored.providers[saved.id].models[0], { id: legacyModelId, name: 'Native label', reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, medium: null, max: 'max', custom: 'keep' }, contextWindow: 200_000,
    input: ['text', 'image'], cost: { input: 3, output: 0, cacheRead: 0.5, cacheWrite: 0 } });
  assert.equal(stored.providers[saved.id].polyforgeConnection.note, 'preserve marker metadata');
  assert.equal(stored.providers[saved.id].apiKey, draft.apiKey);
  const before = await readFile(fx.models, 'utf8');
  assert.deepEqual((await service.write({ ...change, ...ref(changed), contextTokens: 200_000 })).connections, [changed]);
  assert.equal(await readFile(fx.models, 'utf8'), before);
  const reset = { contextTokens: null, imageInput: false, efforts: null, inputPrice: null };
  const [cleared] = (await service.write({ ...change, ...ref(changed), ...reset })).connections;
  assert.deepEqual(cleared.models[0], { ...modelRow(legacyModelId), imageInput: false, inputPrice: 0, outputPrice: 0 });
  const native = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].models[0];
  assert.deepEqual(native, { id: legacyModelId, name: 'Native label', input: ['text'], cost: { input: 0, output: 0, cacheRead: 0.5, cacheWrite: 0 } });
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
  const [two] = (await service.write({ action: 'add-model', ...ref(saved), modelId: peerId, reasoning: true })).connections;
  const toggle = { action: 'set-model-enabled', modelId: peerId };
  await assert.rejects(service.write({ ...toggle, ...ref(two) }), status(400));
  await assert.rejects(service.write({ ...toggle, ...ref(two), enabled: 'false' }), status(400));
  await assert.rejects(service.write({ ...toggle, ...ref(two), enabled: false, modelId: 'missing' }), status(409));
  const [disabled] = (await service.write({ ...toggle, ...ref(two), enabled: false })).connections;
  assert.deepEqual(disabled.models, [modelRow(legacyModelId), { ...modelRow(peerId), enabled: false, reasoning: true, efforts: piDefaultEfforts }]);
  assert.equal(disabled.status.tone, 'green');
  const stored = JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id];
  assert.deepEqual(stored.models, [{ id: legacyModelId }]);
  assert.deepEqual(stored.polyforgeConnection.modelIds, [legacyModelId]);
  assert.deepEqual(stored.polyforgeConnection.disabledModels, [{ id: peerId, reasoning: true }]);
  assert.deepEqual(createModelConnections(fx).read().connections, [disabled]);
  assert.deepEqual((await service.write({ ...toggle, ...ref(disabled), enabled: false })).connections, [disabled]);
  await assert.rejects(service.write({ action: 'set-model-metadata', ...ref(disabled), modelId: peerId, contextTokens: 1 }), status(409));

  await writeFile(join(fx.piDir, 'settings.json'), JSON.stringify({ defaultProvider: saved.id, defaultModel: legacyModelId }));
  const off = { ...toggle, ...ref(disabled), modelId: legacyModelId, enabled: false };
  await assert.rejects(service.write(off), status(409));
  await writeFile(join(fx.state, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: peerId } } } }));
  const [nativeDefaultFree] = (await service.write(off)).connections;
  assert.deepEqual(nativeDefaultFree.models.map(model => [model.id, model.enabled]), [[peerId, false], [legacyModelId, false]]);
  await writeFile(join(fx.state, 'session-defaults.json'), JSON.stringify({ pi: { requested: { model: { provider: saved.id, id: legacyModelId } } } }));
  const [restored] = (await service.write({ ...toggle, ...ref(nativeDefaultFree), modelId: legacyModelId, enabled: true })).connections;
  await assert.rejects(service.write({ ...toggle, ...ref(restored), modelId: legacyModelId, enabled: false }), status(409));
  await writeFile(join(fx.state, 'session-defaults.json'), '{');
  await assert.rejects(service.write({ ...toggle, ...ref(restored), modelId: legacyModelId, enabled: false }), status(409));
  const [readded] = (await service.write({ action: 'add-model', ...ref(restored), modelId: peerId })).connections;
  assert.deepEqual(readded.models, [modelRow(legacyModelId), { ...modelRow(peerId), reasoning: true, efforts: piDefaultEfforts }]);
  assert.equal(JSON.parse(await readFile(fx.models, 'utf8')).providers[saved.id].polyforgeConnection.disabledModels, undefined);

  const native = JSON.parse(await readFile(fx.models, 'utf8'));
  native.providers[saved.id].polyforgeConnection.disabledModels = [{ id: legacyModelId }];
  await writeFile(fx.models, JSON.stringify(native));
  const [tampered] = service.read().connections;
  assert.equal(tampered.status.tone, 'amber');
  await assert.rejects(service.write({ ...toggle, ...ref(tampered), enabled: false }), status(409));
  secretBlind([disabled, nativeDefaultFree, restored, readded, tampered]);
});

test('Pi models named by a capability tier or a lane step cannot be disabled, and unknown references refuse too', async t => {
  const fx = await isolated(t);
  const asked: string[][] = [];
  let references: readonly string[] | undefined = ['能力档 strong', 'Workflow develop · 步骤 build'];
  const service = createModelConnections({ ...fx, modelReferences: async (provider, modelId) => {
    asked.push([provider, modelId]);
    return references;
  } });
  const [saved] = (await service.write(draft)).connections;
  const off = { action: 'set-model-enabled', ...ref(saved), modelId: legacyModelId, enabled: false };
  const before = await readFile(fx.models, 'utf8');
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) &&
    (error as Error).message === '此模型仍被以下位置引用：能力档 strong、Workflow develop · 步骤 build。请先在这些位置改用其他模型，再停用。');
  assert.deepEqual(asked, [[saved.id, legacyModelId]]);
  references = Array.from({ length: 7 }, (_, index) => `Workflow develop · 步骤 s${index}`);
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) && /步骤 s4 等 7 处。/.test((error as Error).message) &&
    !(error as Error).message.includes('s5'));
  references = undefined;
  await assert.rejects(service.write(off), (error: unknown) => status(409)(error) && /无法读取能力档与 Workflow 的模型引用/.test((error as Error).message));
  assert.equal(await readFile(fx.models, 'utf8'), before);
  references = [];
  const [disabled] = (await service.write(off)).connections;
  assert.deepEqual(disabled.models.map(model => [model.id, model.enabled]), [[legacyModelId, false]]);
  // Enabling again and repeating a disable that is already in place do not ask pf.
  asked.length = 0;
  references = ['能力档 strong'];
  assert.deepEqual((await service.write({ ...off, ...ref(disabled) })).connections, [disabled]);
  const [enabled] = (await service.write({ ...off, ...ref(disabled), enabled: true })).connections;
  assert.equal(enabled.models[0].enabled, true);
  assert.deepEqual(asked, []);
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

test('Claude gateway writes the native env pair and preserves unrelated settings', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const gateway = { action: 'add', protocol: 'anthropic-messages', name: 'Claude 网关', address: 'http://claude.example.invalid:8080', apiKey: draft.apiKey };
  const bypass = { env: { UNRELATED: 'keep-me' }, permissions: { defaultMode: 'default' }, hooks: {} };
  await writeFile(fx.settings, JSON.stringify(bypass));
  await writeFile(fx.versions, '3.0.0 (Claude Code)');
  await assert.rejects(service.write(gateway), status(409));
  await writeFile(fx.versions, '2.1.322 (Claude Code)');
  const shadow = join(fx.cwd, '.claude');
  await mkdir(shadow);
  await writeFile(join(shadow, 'settings.local.json'), JSON.stringify({ env: { ANTHROPIC_API_KEY: 'unmanaged' } }));
  await assert.rejects(service.write(gateway), status(409));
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
  assert.equal(row.hasApiKey, true);
  assert.deepEqual(row.models, []);
  await assert.rejects(service.write({ action: 'add-model', ...ref(row), modelId: legacyModelId }), status(400));
  await assert.rejects(service.write({ action: 'set-model-metadata', ...ref(row), modelId: legacyModelId, efforts: [] }), status(400));
  await assert.rejects(service.write({ action: 'set-model-enabled', ...ref(row), modelId: legacyModelId, enabled: false }), status(400));
  assert.equal((await stat(fx.settings)).mode & 0o777, 0o600);
  const { env, permissions, hooks } = JSON.parse(await readFile(fx.settings, 'utf8'));
  assert.deepEqual(env, { ...bypass.env, ANTHROPIC_BASE_URL: gateway.address, ANTHROPIC_AUTH_TOKEN: gateway.apiKey });
  assert.deepEqual(permissions, bypass.permissions);
  assert.deepEqual(hooks, bypass.hooks);
  await assert.rejects(service.write(gateway), status(409));
  assert.ok((await service.write({ action: 'test', id: row.id, version: row.version })).connections[0].lastCheck);
  const edit = { action: 'edit', id: row.id, version: row.version, name: row.name, protocol: row.protocol, address: row.address };
  await assert.rejects(service.write({ ...edit, address: 'https://claude.example.invalid:8080' }), status(400));
  await assert.rejects(service.write({ ...edit, protocol: draft.protocol, modelId: draft.modelId }), status(400));
  await assert.rejects(service.write({ ...edit, name: draft.apiKey }), status(400));
  const tampered = JSON.parse(await readFile(fx.settings, 'utf8'));
  tampered.polyforgeConnection.name = draft.apiKey;
  await writeFile(fx.settings, JSON.stringify(tampered));
  assert.deepEqual(service.read(), { connections: [] });
});

test('public HTTP and HTTPS gateways retain their scheme, path and custom port in the native config', async t => {
  const fx = await isolated(t);
  const service = createModelConnections(fx);
  const address = 'http://35.200.57.238:8080';
  const [original] = (await service.write({ ...draft, address: `${address}/` })).connections;
  assert.equal(original.address, address);
  assert.equal(original.status.tone, 'green');
  assert.ok((await service.write({ action: 'test', id: original.id, version: original.version })).connections[0].lastCheck);
  const edit = { action: 'edit', id: original.id, version: original.version, name: draft.name, protocol: draft.protocol,
    modelId: draft.modelId, address: 'http://35.200.57.238:8181/v1' };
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
});

test('invalid destinations, unsupported dialects and credential expressions are refused before writing', async t => {
  const fx = await isolated(t);
  const service = createModelConnections({ ...fx, localFixtureOrigin: 'http://127.0.0.1:38321' });
  const destinations = ['http://127.0.0.1:38322', 'http://localhost:38321', 'http://127.1:38321',
    'https://127.0.0.1', 'https://[::1]', 'https://router.local', 'http://metadata.google.internal:8080',
    'http://10.0.0.1:8080', 'http://169.254.169.254:8080', 'http://192.168.1.1:8080', 'http://[::ffff:127.0.0.1]:8080',
    'http://[fd00::1]:8080', 'http://0x23c839ee:8080', 'http://gateway.example.invalid:0', 'http://gateway.example.invalid:65536',
    'http://user:password@gateway.example.invalid:8080', 'http://gateway.example.invalid:8080/v1?key=x',
    'http://gateway.example.invalid:8080/v1#key', 'https://gateway.example.invalid/v1/%2f',
    'https:///gateway.example.invalid', 'ftp://gateway.example.invalid/v1'];
  for (const address of destinations) await assert.rejects(service.write({ ...draft, address }), status(400));
  for (const apiKey of ['!command', '$HOME', '${SECRET}', 'a$$b', 'a$!b', 'fixture\nkey']) {
    await assert.rejects(service.write({ ...draft, apiKey }), status(400));
  }
  for (const protocol of ['openai-responses', 'codex', 'claude-native']) await assert.rejects(service.write({ ...draft, protocol }), status(400));
  await assert.rejects(service.write({ ...draft, headers: { 'X-Test': 'bad' } }), status(400));
  await assert.rejects(service.write({ ...draft, modelId: undefined }), status(400));
  await assert.rejects(service.write({ ...draft, name: draft.apiKey }), status(400));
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

test('station requires login for model writes and serves the updated Pi connection', async t => {
  const fx = await isolated(t);
  const password = 'synthetic workstation password';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: 'http://127.0.0.1',
    PF_STATION_STATE: fx.state, PF_STATION_WORKSPACE: fx.cwd });
  const station = createStation(config, { pi, claude });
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
  const { connections: [row] } = await saved.json();
  assert.deepEqual(row.models, []);
  const add = { action: 'add-model', ...ref(row), modelId: legacyModelId };
  assert.equal((await post(add)).status, 401);
  const added = await post(add, session);
  assert.equal(added.status, 200);
  const projection = await added.json();
  assert.deepEqual(projection.connections[0].models, [modelRow(legacyModelId)]);
  assert.deepEqual(await (await fetch(url, { headers: { cookie: session } })).json(), projection);
  secretBlind(projection);
  const stale = await post(add, session);
  assert.equal(stale.status, 409);
  secretBlind(await stale.json());
  const setMetadata = { action: 'set-model-metadata', ...ref(projection.connections[0]), modelId: legacyModelId, efforts: piDefaultEfforts };
  assert.equal((await post(setMetadata)).status, 401);
  const updated = await post(setMetadata, session);
  assert.equal(updated.status, 200);
  const updatedProjection = await updated.json();
  assert.deepEqual(updatedProjection.connections[0].models, [{ ...modelRow(legacyModelId), reasoning: true, efforts: piDefaultEfforts }]);
  assert.deepEqual(await (await fetch(url, { headers: { cookie: session } })).json(), updatedProjection);
  secretBlind(updatedProjection);
});

test('a real Pi CLI accepts empty auth and Pi RPC uses the appended model against a loopback fixture', {
  skip: process.env.PF_STATION_PI_TEST_REAL !== '1', timeout: 20_000,
}, async t => {
  const fx = await isolated(t, 'pi');
  const requests: { url?: string; authorization?: string; model: string }[] = [];
  const server = createServer(async (req, res) => {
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
  const [withModel] = (await service.write({ action: 'add-model', ...ref(connection), modelId: legacyModelId })).connections;
  assert.deepEqual(withModel.models, [modelRow(legacyModelId)]);
  const listed = await list();
  assert.ok(listed.includes(connection.id) && listed.includes(legacyModelId));
  const available = async () => (await pi.catalog!(fx.cwd))?.models.find(model => model.provider === connection.id && model.id === draft.modelId);
  assert.deepEqual((await available())?.efforts, ['off']);
  await service.write({ action: 'set-model-metadata', ...ref(withModel), modelId: legacyModelId, efforts: ['low', 'high', 'xhigh'] });
  assert.deepEqual((await available())?.efforts, ['low', 'high', 'xhigh']);
  const [enabled] = service.read().connections;
  await service.write({ action: 'set-model-enabled', ...ref(enabled), modelId: legacyModelId, enabled: false });
  assert.equal(await available(), undefined);
  assert.ok(!(await list()).includes(legacyModelId));
  const [parked] = service.read().connections;
  await service.write({ action: 'set-model-enabled', ...ref(parked), modelId: legacyModelId, enabled: true });
  assert.deepEqual((await available())?.efforts, ['low', 'high', 'xhigh']);
  assert.deepEqual(requests, []);
  const events: Record<string, unknown>[] = [];
  const stateDir = join(fx.state, 'runtime');
  await mkdir(stateDir);
  const done = Promise.withResolvers<void>();
  const runtime = await pi.start({ id: randomUUID(), cwd: fx.cwd, stateDir, requested: { model: { provider: connection.id, id: draft.modelId } },
    onEvent: event => { events.push(event); if (event.type === 'prompt_done') done.resolve(); }, onExit: () => done.resolve() });
  t.after(() => runtime.close());
  await runtime.prompt('fixture text');
  await done.promise;
  assert.deepEqual(requests, [{ url: '/v1/chat/completions', authorization: `Bearer ${draft.apiKey}`, model: draft.modelId }]);
  assert.ok(JSON.stringify(events).includes('fixture reply'));
});

test('a real Claude conversation uses the saved Bearer gateway on a loopback custom port', {
  skip: process.env.PF_STATION_CLAUDE_TEST_REAL !== '1', timeout: 20_000,
}, async t => {
  const fx = await isolated(t, 'claude');
  const model = 'claude-sonnet-4-6';
  const requests: { path?: string; authenticated: boolean; model: string }[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    requests.push({ path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
      authenticated: req.headers.authorization === `Bearer ${draft.apiKey}`, model: body.model });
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
  const [row] = (await service.write({ action: 'add', protocol: 'anthropic-messages', name: draft.name,
    address: `${localFixtureOrigin}/gateway`, apiKey: draft.apiKey })).connections;
  await service.write({ action: 'test', id: row.id, version: row.version });
  assert.deepEqual(requests, []);
  const events: Record<string, unknown>[] = [];
  const stateDir = join(fx.state, 'runtime');
  await mkdir(stateDir);
  const done = Promise.withResolvers<void>();
  const runtime = await claude.start({ id: randomUUID(), cwd: fx.cwd, stateDir, requested: { model: { id: model } }, permissionProfile: 'confirm',
    onEvent: event => { events.push(event); if (event.type === 'agent_settled') done.resolve(); }, onExit: () => done.resolve() });
  t.after(() => runtime.close());
  await runtime.prompt('fixture text');
  await done.promise;
  assert.deepEqual(requests, [{ path: '/gateway/v1/messages', authenticated: true, model }]);
  assert.ok(JSON.stringify(events).includes('fixture reply'));
});
