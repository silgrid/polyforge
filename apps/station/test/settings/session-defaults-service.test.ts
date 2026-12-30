// carries: packages/settings/src/session-defaults.ts, packages/session/src/session-defaults.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { isDeepStrictEqual as sameAccess } from 'node:util';
import { harnessFacts, type Catalog, type HarnessPicks } from '@polyforge/contract';
import { createSessionDefaults, SessionStore } from '@polyforge/session/host';

const allowAll = { autonomy: 'full', files: 'any', network: 'open', confirm: [], deny: [] };
const presets = {
  ask: { ...allowAll, autonomy: 'ask' },
  guard: { ...allowAll, files: 'workspace', confirm: ['push', 'destructive'] },
};
type Adapter = Parameters<typeof createSessionDefaults>[0]['adapters']['pi'];
const noop = () => {};

test('concurrent field saves compose, authorization is checked before commit and invalid state is preserved', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-state-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const model = { id: 'native-model', provider: 'fixture', name: 'Native Pi Fixture', efforts: ['high'] };
  const unsupported = { id: 'incompatible-model', provider: 'fixture', name: 'Incompatible Pi Fixture' };
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const service = createSessionDefaults({ state, cwd: state, adapters: {
    pi: { ...unstarted, catalog: async () => ({ models: [model, unsupported] }),
      accessCapability: async (_cwd, requested) => ({ refusal: access => sameAccess(access, allowAll) ? undefined
        : requested?.model?.id !== model.id ? 'Select a supported model' : access.autonomy === 'ask' ? 'Not here' : undefined }) },
    claude: { ...unstarted, accessCapability: async () => ({ refusal: () => undefined }) },
  } });
  const selectPi = { harness: 'pi', field: 'model', value: JSON.stringify(['fixture', 'native-model']) };
  let checks = 0;
  await assert.rejects(service.write(selectPi, () => { if (++checks === 2) throw new Error('authorization expired'); }), /authorization expired/);
  assert.deepEqual(await readdir(state), []);
  await Promise.all([service.write(selectPi, noop), service.write({ harness: 'claude', access: presets.ask }, noop)]);
  assert.deepEqual(service.initialOptions('pi')?.requested, { model: { id: 'native-model', provider: 'fixture' } });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);
  const withPiPermission = await service.write({ harness: 'pi', access: presets.guard }, noop);
  assert.equal(withPiPermission.harnessDefaults[0].permission.requested.id, 'guard');
  assert.deepEqual(service.initialOptions('pi')?.access, presets.guard);
  await assert.rejects(service.write({ harness: 'pi', access: presets.ask }, noop), { httpStatus: 409 });
  await assert.rejects(service.write({ harness: 'pi', field: 'model', value: JSON.stringify([unsupported.provider, unsupported.id]) }, noop),
    { httpStatus: 409, detail: 'Select a supported model' });
  assert.equal(service.initialOptions('pi')?.requested?.model?.id, model.id);
  const path = join(state, 'session-defaults.json');
  assert.deepEqual(await readdir(state), ['session-defaults.json']);
  await writeFile(path, '{"pi":');
  await service.write(selectPi, noop);
  assert.deepEqual(await readdir(state), ['session-defaults.json']);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { pi: { requested: { model: { id: 'native-model', provider: 'fixture' } } } });
});

function notedService(t: TestContext, state: string) {
  const model = { id: 'native-model', provider: 'fixture', name: 'Native Pi Fixture', efforts: ['high'] };
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const service = createSessionDefaults({ state, cwd: state, adapters: {
    pi: { ...unstarted, catalog: async () => ({ models: [model] }) },
    claude: { ...unstarted, accessCapability: async () => ({ refusal: () => undefined }) },
  } });
  const stderr = t.mock.method(process.stderr, 'write', () => true);
  return {
    service, path: join(state, 'session-defaults.json'),
    aside: async () => (await readdir(state)).filter(name => name.startsWith('session-defaults.json.damaged-')),
    reports: () => stderr.mock.calls.map(call => String(call.arguments[0])).filter(line => line.includes('session-defaults.json')),
  };
}

test('a defaults file that is not JSON reads as absent, without a note, and is overwritten by the next save', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-damaged-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside, reports } = notedService(t, state);
  await writeFile(path, '{"pi":');
  assert.equal(service.initialOptions('pi'), undefined);
  assert.equal(service.initialOptions('claude'), undefined);
  const { harnessDefaults: [piRow, claudeRow] } = await service.read(noop);
  assert.deepEqual([piRow.model, claudeRow.permission.requested.id], ['', 'allow-all']);
  assert.equal(await readFile(path, 'utf8'), '{"pi":');
  assert.deepEqual(await aside(), []);
  assert.equal(reports().length, 0);

  await service.write({ harness: 'claude', access: presets.ask }, noop);
  assert.deepEqual(await aside(), []);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { claude: { access: presets.ask } });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);

  await rm(path);
  await mkdir(path);
  assert.equal(service.initialOptions('pi'), undefined);
  await assert.rejects(service.write({ harness: 'claude', access: null }, noop), { httpStatus: 503 });
  assert.ok((await stat(path)).isDirectory());
});

test('a defaults row a newer version wrote makes the whole file read as absent, and the next save replaces it', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-newer-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside, reports } = notedService(t, state);
  const model = { id: 'native-model', provider: 'fixture' };
  const newer = JSON.stringify({ pi: { requested: { model } }, claude: { requested: { effort: 'ultra' } } }, null, 2);
  await writeFile(path, newer);
  assert.equal(service.initialOptions('pi'), undefined);
  assert.equal(service.initialOptions('claude'), undefined);
  const { harnessDefaults: [piRow, claudeRow] } = await service.read(noop);
  assert.deepEqual([piRow.model, claudeRow.permission.requested.id], ['', 'allow-all']);
  assert.equal(await readFile(path, 'utf8'), newer);
  assert.equal(reports().length, 0);

  await service.write({ harness: 'pi', field: 'model', value: JSON.stringify(['fixture', 'native-model']) }, noop);
  assert.deepEqual(await aside(), []);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { pi: { requested: { model } } });
  assert.deepEqual(service.initialOptions('pi')?.requested, { model });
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
  await assert.rejects(resume(), { httpStatus: 409, code: 'HTTP-409' });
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
  await assert.rejects(saveEffort('high'), { httpStatus: 409, code: 'HTTP-409' });
  await saveEffort('');
  assert.equal(service.initialOptions('pi')?.requested, undefined);
});

test('ultra and persistent are offered to agents, not saved as a default', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-codex-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const astra = { id: 'astra', name: 'Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'] };
  const adapter: Adapter = { available: async () => true, start: async () => assert.fail('defaults must not start a session'),
    catalog: async () => ({ models: [astra], defaultModel: { id: astra.id } }) };
  const service = createSessionDefaults({ state, cwd: state, adapters: { pi: adapter, claude: adapter, codex: adapter } });
  const save = (value: string) => service.write({ harness: 'codex', field: 'effort', value }, noop);
  for (const effort of ['ultra', 'persistent']) await assert.rejects(save(effort), { httpStatus: 409, code: 'HTTP-409' });
  await save('max');
  const row = (await service.read(noop)).harnessDefaults.find(({ harness }) => harness === 'codex')!;
  assert.deepEqual([row.effort, row.effortOptions.map(({ value }) => value)], ['max', ['', ...astra.efforts]]);
});

test("Codex's context limit is kept beside its other defaults", async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-context-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const model = { id: 'astra', name: 'Astra', efforts: ['high'] };
  const adapter: Adapter = { available: async () => true, start: async () => assert.fail('defaults must not start a session'),
    catalog: async () => ({ models: [model], defaultModel: { id: model.id } }), accessCapability: async () => ({ refusal: () => undefined }) };
  const open = () => createSessionDefaults({ state, cwd: state, adapters: { pi: adapter, claude: adapter, codex: adapter } });
  let service = open();
  const context = async () => Object.fromEntries((await service.read(noop)).harnessDefaults.map(row => [row.harness, row.context]));
  const kept = async () => JSON.parse(await readFile(join(state, 'session-defaults.json'), 'utf8')).codex;
  const follows = { pi: undefined, claude: undefined, antigravity: undefined, codex: '' };
  assert.deepEqual(await context(), follows);
  const { saved } = await service.write({ harness: 'codex', field: 'context', value: 'max' }, noop);
  assert.deepEqual(saved, { harness: 'codex', field: 'context', value: 'max' });
  service = open();
  assert.deepEqual(await context(), { ...follows, codex: 'max' });
  for (const change of [{ field: 'model', value: 'astra' }, { field: 'effort', value: 'high' }, { access: presets.ask }]) {
    await service.write({ harness: 'codex', ...change }, noop);
    assert.equal((await kept()).context, 'max', JSON.stringify(change));
  }
  const session = new SessionStore(state).create('codex', state, service.initialOptions('codex'));
  assert.equal(JSON.parse(await readFile(join(state, 'sessions', session.id, 'meta.json'), 'utf8')).context, undefined);
  for (const wrong of [{ harness: 'codex', value: '400000' }, { harness: 'claude', value: 'max' }, { harness: 'pi', value: '' }]) {
    await assert.rejects(service.write({ field: 'context', ...wrong }, noop), { httpStatus: 400 }, JSON.stringify(wrong));
  }
  await service.write({ harness: 'codex', field: 'context', value: '' }, noop);
  assert.deepEqual(await context(), follows);
  assert.deepEqual(await kept(), { requested: { model: { id: 'astra' }, effort: 'high' }, access: presets.ask });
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
  await assert.rejects(resume(), { httpStatus: 409, code: 'HTTP-409' });
  sessionCatalog = null;
  await assert.rejects(resume(), { httpStatus: 409, code: 'HTTP-409' });
  assert.deepEqual(launched, []);
  sessionCatalog = { defaultModel: { id: model.id }, models: [model] };
  await resume();
  assert.deepEqual(launched, [{ model: { id: model.id }, effort: 'high' }]);
});

test('the defaults file keeps each row\'s point alone; a point this version cannot read reads as 按需确认 and keeps its row', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-access-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const { service, path, aside } = notedService(t, state);
  await service.write({ harness: 'claude', access: presets.guard }, noop);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { claude: { access: presets.guard } });
  const model = { id: 'native-model', provider: 'fixture' };
  await writeFile(path, JSON.stringify({
    pi: { requested: { model }, access: { autonomy: 'full', files: 'workspace', network: 'off', confirm: [], deny: [], enforce: 'hard' } },
    claude: { access: { ...presets.guard, enforce: 'soft' }, permissionProfile: 'confirm' },
  }));
  assert.deepEqual(service.initialOptions('pi'), { requested: { model }, access: presets.ask });
  assert.deepEqual(service.initialOptions('claude')?.access, presets.ask);
  await service.write({ harness: 'pi', field: 'effort', value: 'high' }, noop);
  assert.deepEqual(await aside(), []);
  assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), {
    pi: { requested: { model, effort: 'high' }, access: presets.ask }, claude: { access: presets.ask },
  });
});

test('fixed harness facts injected into session defaults drive an empty Effort capability', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-injected-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const model = { id: 'native-model', provider: 'fixture', name: 'Native', efforts: ['low', 'high'] };
  const facts = { ...harnessFacts, pi: { ...harnessFacts.pi, efforts: [], effortFlag: null } };
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const catalog = async () => ({ models: [model], defaultModel: model });
  const service = createSessionDefaults({ state, cwd: state, facts,
    adapters: { pi: { ...unstarted, catalog }, claude: { ...unstarted, catalog } } });
  await assert.rejects(service.write({ harness: 'pi', field: 'effort', value: 'high' }, noop), { httpStatus: 409 });
  const { harnessDefaults } = await service.read(noop);
  const pi = harnessDefaults.find(row => row.harness === 'pi')!;
  assert.deepEqual(pi.effortOptions, []);
  assert.equal(pi.effortDescription, '目录未报告当前模型的可用 Effort。');
  await service.write({ harness: 'claude', field: 'effort', value: 'high' }, noop);
  assert.deepEqual(service.initialOptions('claude')?.requested, { effort: 'high' });
});

test('Antigravity saves a model id without effort and reads it back after restart', async t => {
  const state = await mkdtemp(join(tmpdir(), 'station-defaults-agy-'));
  t.after(() => rm(state, { recursive: true, force: true }));
  const unstarted = { start: async () => assert.fail('defaults must not start a session'), available: async () => true };
  const models = [{ id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }];
  const adapters = { pi: unstarted, claude: unstarted,
    antigravity: { ...unstarted, catalog: async () => ({ models, defaultModel: models[0] }) } };
  const service = createSessionDefaults({ state, cwd: state, adapters });
  const saved = await service.write({ harness: 'antigravity', field: 'model', value: 'gemini-4-neon-low' }, noop);
  assert.deepEqual(saved.saved, { harness: 'antigravity', field: 'model', value: 'gemini-4-neon-low' });
  const row = saved.harnessDefaults.find(item => item.harness === 'antigravity')!;
  assert.deepEqual(row.modelOptions[0], { value: '', label: '沿用原生默认值 · Gemini 4 Neon Low' });
  const restarted = createSessionDefaults({ state, cwd: state, adapters });
  assert.deepEqual(restarted.initialOptions('antigravity'), { requested: { model: { id: 'gemini-4-neon-low' } } });
  await assert.rejects(service.write({ harness: 'antigravity', field: 'effort', value: 'high' }, noop), { httpStatus: 409 });
  assert.deepEqual(JSON.parse(await readFile(join(state, 'session-defaults.json'), 'utf8')),
    { antigravity: { requested: { model: { id: 'gemini-4-neon-low' } } } });
});
