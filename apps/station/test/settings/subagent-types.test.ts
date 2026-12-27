import { configFile } from '@polyforge/settings';
// carries: packages/session/src/subagent-types.ts, packages/settings/src/subagent-model.ts, packages/session/src/subagent-settings.ts, apps/station/src/station.ts, packages/session/src/adapters/claude-subagents.ts, packages/session/src/pi-extensions/subagents/agent-files.ts
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { Catalog } from '@polyforge/contract';
import { createSubagentSettings } from '@polyforge/session/service';
import { PfError } from '@polyforge/kernel';
import { pageFailure } from '../../src/faces/http.ts';
import { settingsStation } from './settings-station.ts';

const noop = () => {};
const configHome = await mkdtemp(join(tmpdir(), 'station-subagent-types-config-'));
process.env.XDG_CONFIG_HOME ??= configHome;
after(() => rm(configHome, { recursive: true, force: true }));
const catalog: Catalog = { models: [{ id: 'swift', name: 'Fast Model', provider: 'fixture' }] };
const claudeCatalog: Catalog = { models: [{ id: 'opus', name: 'Opus' }] };

async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), 'station-subagent-types-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'pf-cwd');
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const station = settingsStation(cwd, join(root, 'config'));
  // The host default chain: a Pi and a Claude candidate.
  station.state({ limit: 2, tiers: { default: ['pi:fixture/swift:high', 'claude:opus:high'] } });
  const service = createSubagentSettings({ state, file: configFile(station.pf.configPath), dataRoot, catalog: async () => catalog, claudeCatalog: async () => claudeCatalog });
  const file = (name: string) => readFile(join(dataRoot, 'agents', `${name}.md`), 'utf8');
  const published = async () => JSON.parse(await readFile(join(dataRoot, 'settings.json'), 'utf8'));
  const compiled = async () => JSON.parse(await readFile(join(dataRoot, 'claude-agents.json'), 'utf8'));
  return { root, state, dataRoot, service, file, published, compiled, station };
}

const reviewer = {
  name: 'reviewer', description: 'Reviews a change', prompt: 'You review code.', model: 'default',
  piTools: ['read', 'grep'], claudeTools: ['Read', 'Grep', 'Glob'],
};

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof PfError, String(error));
    const { status, value } = pageFailure(error);
    return { status, message: error.detail, extra: value as Record<string, unknown> };
  }
  assert.fail('expected a refusal');
}

test('create, list, edit (unknown keys kept), rename and delete a type; each change republishes both harnesses', async t => {
  const { service, dataRoot, file, published, compiled, station } = await fixture(t);
  const empty = await service.read(noop);
  assert.deepEqual(empty.types.items, []);
  assert.equal(empty.types.dir, join(dataRoot, 'agents'));
  assert.deepEqual(empty.types.builtins.map(item => item.name), ['general-purpose', 'explore']);
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });

  const created = await service.writeType({ action: 'save', type: reviewer }, noop);
  assert.equal(created.saved, 'reviewer');
  assert.equal(await file('reviewer'), '---\nname: reviewer\ndescription: Reviews a change\nmodel: default\npi-tools: read, grep\nclaude-tools: Read, Grep, Glob\n---\n\nYou review code.\n');
  const [item] = created.types.items;
  assert.equal(item.valid, true);
  assert.deepEqual(item.harnesses, {
    pi: { label: 'Pi', model: '主机默认回退链 → fixture/swift' },
    claude: { label: 'Claude Code', model: '主机默认回退链 → Opus' },
  });
  // Pi resolves the chain through settings.json; Claude gets the compiled definition.
  assert.deepEqual((await published()).subagents.default, { model: 'fixture/swift', thinking: 'high' });
  assert.deepEqual(await compiled(), { reviewer: { description: 'Reviews a change', prompt: 'You review code.', tools: ['Read', 'Grep', 'Glob'], model: 'opus' } });

  // Edit by hand (a key of another tool), then from the page: the key stays.
  await writeFile(join(dataRoot, 'agents', 'reviewer.md'), (await file('reviewer')).replace('---\n\n', 'color: blue\n---\n\n'));
  // The chain now holds only a Pi model the catalog does not list.
  station.state({ limit: 2, tiers: { default: ['pi:fixture/gone'] } });
  await service.writeType({ action: 'save', previous: 'reviewer', type: { ...reviewer, claudeTools: null, isolation: 'worktree' } }, noop);
  assert.match(await file('reviewer'), /isolation: worktree\ncolor: blue\n---/);
  let snapshot = await service.read(noop);
  assert.deepEqual(snapshot.types.items[0].harnesses, { pi: { label: 'Pi', model: '主机默认回退链：没有可用的 Pi 模型，沿用父会话的模型' } });
  assert.deepEqual((await published()).subagents.default, null);
  // No Claude type left: the --agents file goes.
  await assert.rejects(readFile(join(dataRoot, 'claude-agents.json')), { code: 'ENOENT' });

  // Rename keeps the unknown keys and removes the old file; a rename onto another type is refused.
  await service.writeType({ action: 'save', previous: 'reviewer', type: { ...reviewer, name: 'critic', model: 'parent' } }, noop);
  assert.deepEqual((await readdir(join(dataRoot, 'agents'))).sort(), ['critic.md']);
  assert.match(await file('critic'), /color: blue/);
  assert.deepEqual((await compiled()).critic.model, 'inherit');
  await service.writeType({ action: 'save', type: { ...reviewer, name: 'other' } }, noop);
  assert.equal((await refusal(service.writeType({ action: 'save', previous: 'other', type: { ...reviewer, name: 'critic' } }, noop))).status, 409);
  assert.equal((await refusal(service.writeType({ action: 'save', type: { ...reviewer, name: 'critic' } }, noop))).status, 409);

  const removed = await service.writeType({ action: 'delete', name: 'critic' }, noop);
  assert.equal(removed.deleted, 'critic');
  assert.deepEqual(removed.types.items.map(entry => entry.name), ['other']);
  assert.equal((await refusal(service.writeType({ action: 'delete', name: 'critic' }, noop))).status, 404);
  assert.equal((await refusal(service.writeType({ action: 'delete', name: '../x' }, noop))).status, 400);
});

test('validation errors come back per field; invalid files on disk are listed with their errors, never dropped', async t => {
  const { service, dataRoot } = await fixture(t);
  const bad = await refusal(service.writeType({ action: 'save', type: { ...reviewer, name: 'explore', piTools: ['read', 'Agent'], model: 'sonnet', prompt: ' ' } }, noop));
  assert.equal(bad.status, 400);
  assert.deepEqual(Object.keys(bad.extra.fields as object).sort(), ['model', 'name', 'piTools', 'prompt']);
  assert.match((bad.extra.fields as Record<string, string>).name, /内置类型，不能覆盖/);
  assert.match((bad.extra.fields as Record<string, string>).piTools, /子代理不能再派子代理/);
  const neither = await refusal(service.writeType({ action: 'save', type: { ...reviewer, piTools: null, claudeTools: null } }, noop));
  assert.match(neither.message, /至少要有 pi-tools 或 claude-tools/);
  for (const input of [{ action: 'save' }, { action: 'save', type: { ...reviewer, extra: 1 } }, { action: 'save', type: reviewer, previous: 'A B' },
    { action: 'move', type: reviewer }, { action: 'delete', name: 'x', also: 1 }]) {
    assert.equal((await refusal(service.writeType(input, noop))).status, 400, JSON.stringify(input));
  }

  await mkdir(join(dataRoot, 'agents'), { recursive: true });
  await writeFile(join(dataRoot, 'agents', 'broken.md'), '---\nname: broken\ndescription: d\npi-tools: read, mcp\n---\nx\n');
  const listed = (await service.read(noop)).types.items;
  assert.deepEqual(listed.map(item => [item.name, item.valid]), [['broken', false]]);
  assert.match(listed[0].errors.join(' '), /pi-tools 里有不允许的工具：mcp/);
  assert.equal(listed[0].file, join(dataRoot, 'agents', 'broken.md'));
  assert.deepEqual(listed[0].fields.description, 'd');
});

test('without a data root (an outdated app or image) types cannot be written', async t => {
  const { state } = await fixture(t);
  const service = createSubagentSettings({ state, catalog: async () => null });
  assert.equal((await refusal(service.writeType({ action: 'save', type: reviewer }, noop))).status, 409);
  assert.deepEqual((await service.read(noop)).types.items, []);
});
