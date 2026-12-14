import { configFile } from '@polyforge/settings';
// carries: packages/settings/src/claude-subagent-settings.ts, packages/session/src/adapters/claude-subagents.ts, packages/session/src/adapters/claude.ts, packages/settings/src/subagent-model.ts, packages/session/src/subagent-settings.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Catalog } from '@polyforge/contract';
import { createSubagentSettings } from '@polyforge/session/service';
import { settingsStation } from './settings-station.ts';

const noop = () => {};
const configHome = await mkdtemp(join(tmpdir(), 'station-claude-subagents-config-'));
process.env.XDG_CONFIG_HOME ??= configHome;
after(() => rm(configHome, { recursive: true, force: true }));
// Claude's catalog as probeClaudeCatalog reads it: aliases, each with the model it resolves to.
const claudeCatalog: Catalog = { models: [
  { id: 'opus', name: 'Claude Opus Fixture', resolvedModel: 'fixture-opus' },
  { id: 'sonnet', name: 'Claude Sonnet Fixture', resolvedModel: 'fixture-sonnet' },
] };

async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), 'station-claude-subagents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'pf-cwd');
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const station = settingsStation(cwd, join(root, 'config'));
  const reads = { pi: 0, claude: 0 };
  const create = (options: { dataRoot?: string | null; models?: Catalog | null } = {}) => createSubagentSettings({
    state, file: configFile(station.pf.configPath), dataRoot: options.dataRoot === null ? undefined : options.dataRoot ?? dataRoot,
    catalog: async () => { reads.pi++; return null; },
    claudeCatalog: async () => { reads.claude++; return options.models === undefined ? claudeCatalog : options.models; },
  });
  const tiers = async (value: Record<string, string[]>) => station.state({ limit: 2, tiers: value });
  const published = async () => JSON.parse(await readFile(join(dataRoot, 'claude-subagents.json'), 'utf8'));
  const saved = async () => JSON.parse(await readFile(join(state, 'subagent-settings.json'), 'utf8'));
  return { root, state, dataRoot, create, tiers, published, saved, reads };
}

test('Claude defaults: on, Claude\'s own limit and model; nothing is written under HOME until something is saved', async t => {
  const { create, dataRoot, reads } = await fixture(t);
  const service = create();
  await service.refresh();
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
  const snapshot = await service.read(noop);
  assert.deepEqual(snapshot.harnesses.claude, {
    enabled: true, limit: { value: null, min: 1, max: 32, native: 20 },
    model: { value: 'native', effective: { kind: 'native' }, options: [
      { value: 'native', label: '沿用 Claude 默认' }, { value: 'parent', label: '跟随父会话' },
      { value: 'default', label: '主机默认回退链' }] },
  });
  // Neither catalog is read for a choice that is not the host default chain (a read starts a probe of the harness).
  assert.deepEqual(reads, { pi: 0, claude: 0 });
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
});

test('each Claude save is kept under the claude key and published before it is reported; Pi\'s copy is not written', async t => {
  const { create, published, saved, dataRoot } = await fixture(t);
  const service = create();
  const off = await service.write({ harness: 'claude', field: 'enabled', value: 'false' }, noop);
  assert.deepEqual(off.saved, { harness: 'claude', field: 'enabled', value: 'false' });
  assert.equal(off.harnesses.claude.enabled, false);
  assert.deepEqual(await published(), { enabled: false, limit: null, model: null });
  assert.deepEqual(await readdir(dataRoot), ['claude-subagents.json']);
  await service.write({ harness: 'claude', field: 'enabled', value: 'true' }, noop);
  const limit = await service.write({ harness: 'claude', field: 'limit', value: '4' }, noop);
  assert.equal(limit.harnesses.claude.limit.value, 4);
  assert.deepEqual(await published(), { enabled: true, limit: 4, model: null });
  const parent = await service.write({ harness: 'claude', field: 'model', value: 'parent' }, noop);
  assert.deepEqual(parent.harnesses.claude.model.effective, { kind: 'parent' });
  assert.deepEqual(await published(), { enabled: true, limit: 4, model: 'inherit' });
  // An empty limit is Claude's own again.
  await service.write({ harness: 'claude', field: 'limit', value: '' }, noop);
  assert.deepEqual(await published(), { enabled: true, limit: null, model: 'inherit' });
  assert.deepEqual(await saved(), { claude: { enabled: true, limit: null, model: 'parent' } });
  // Pi's settings are untouched by a Claude save, and the other way round.
  await service.write({ harness: 'pi', field: 'limit', value: '3' }, noop);
  assert.deepEqual(await saved(), { claude: { enabled: true, limit: null, model: 'parent' }, pi: { limit: 3 } });
  assert.deepEqual(await published(), { enabled: true, limit: null, model: 'inherit' });
  for (const input of [
    { harness: 'claude', field: 'limit', value: '0' }, { harness: 'claude', field: 'limit', value: '33' },
    { harness: 'claude', field: 'limit', value: '2.5' }, { harness: 'claude', field: 'enabled', value: '1' },
    { harness: 'claude', field: 'model', value: 'opus' }, { harness: 'claude', field: 'model', value: 'tier:default' },
    { harness: 'claude', field: 'nope', value: '1' },
  ]) await assert.rejects(service.write(input, noop), { httpStatus: 400 }, JSON.stringify(input));
  await assert.rejects(service.write({ harness: 'claude', field: 'limit', value: '99' }, noop),
    { httpStatus: 400, detail: '子代理数量须为 1–32 之间的整数，或留空沿用 Claude 默认值。' });
});

test('the host default chain resolves to its first Claude model the catalog lists, with its effort; otherwise it follows the parent and says why', async t => {
  const { create, tiers, published, reads, state } = await fixture(t);
  const service = create();
  await tiers({ default: ['pi:fixture/swift:high', 'claude:gone', 'claude:opus:xhigh'] });
  const chain = await service.write({ harness: 'claude', field: 'model', value: 'default' }, noop);
  assert.deepEqual(chain.harnesses.claude.model.effective, { kind: 'chain', model: 'opus', label: 'Claude Opus Fixture', effort: 'xhigh' });
  assert.deepEqual((await published()).model, { model: 'opus', effort: 'xhigh' });
  assert.ok(reads.claude > 0);
  assert.equal(reads.pi, 0);
  // A resolved model ID counts as listed too.
  await tiers({ default: ['claude:fixture-sonnet'] });
  assert.deepEqual((await service.read(noop)).harnesses.claude.model.effective, { kind: 'chain', model: 'fixture-sonnet', label: 'Claude Sonnet Fixture' });
  // The chain changes (设置 → Harness → 默认值) to no usable Claude model: a refresh republishes the fallback.
  await tiers({ default: ['claude:gone'] });
  await service.refresh();
  assert.equal((await published()).model, 'inherit');
  assert.equal(((await service.read(noop)).harnesses.claude.model.effective as any).reason, '主机默认回退链里没有可用的 Claude Code 模型，子代理沿用父会话的模型。');
  await tiers({ default: ['pi:fixture/swift'], strong: ['claude:opus'] });
  assert.deepEqual((await service.read(noop)).harnesses.claude.model.effective,
    { kind: 'fallback', reason: '主机默认回退链里没有 Claude Code 模型，子代理沿用父会话的模型。' });
  // An older release's tier choice is not converted: it reads as the default, Claude's own (polyforge#316).
  await writeFile(join(state, 'subagent-settings.json'), JSON.stringify({ claude: { model: 'tier:strong' } }));
  assert.deepEqual((await service.read(noop)).harnesses.claude.model.effective, { kind: 'native' });
  await assert.rejects(service.write({ harness: 'claude', field: 'model', value: 'tier:strong' }, noop), { httpStatus: 400 });
  // Without Claude's catalog the first Claude candidate goes.
  await service.write({ harness: 'claude', field: 'model', value: 'default' }, noop);
  const noCatalog = create({ models: null });
  await tiers({ default: ['claude:custom-model-id:low'] });
  assert.deepEqual((await noCatalog.read(noop)).harnesses.claude.model.effective,
    { kind: 'chain', model: 'custom-model-id', label: 'custom-model-id', effort: 'low' });
  // Back to Claude's own choice.
  await service.write({ harness: 'claude', field: 'model', value: 'native' }, noop);
  assert.deepEqual(await published(), { enabled: true, limit: null, model: null });
});

test('without a data root nothing is published and Claude changes are refused', async t => {
  const { create, dataRoot } = await fixture(t);
  const offHome = create({ dataRoot: null });
  await assert.rejects(offHome.write({ harness: 'claude', field: 'enabled', value: 'false' }, noop), { httpStatus: 409 });
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
  await mkdir(join(dataRoot, 'claude-subagents.json'), { recursive: true });
  await assert.rejects(create().write({ harness: 'claude', field: 'enabled', value: 'false' }, noop), { httpStatus: 503 });
});
