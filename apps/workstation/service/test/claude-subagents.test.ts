// carries: apps/workstation/service/claude-subagent-settings.ts, apps/workstation/service/adapters/claude-subagents.ts, apps/workstation/service/adapters/claude.ts, apps/workstation/service/subagent-settings.ts
// 设置 → Harness → 子代理 → Claude Code on the host: the `claude` row of subagent-settings.json, its publication to
// <data root>/claude-subagents.json, the tier resolution and its fallback, and what a native Claude start passes for it
// (the fixture CLI logs its arguments). What each argument does in Claude Code itself is measured in
// lanes/D26-dist/CSA (handoff §1); the mapping here is the one verified there.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { after, test } from 'node:test';
import { claude } from '../adapters/fixtures/claude-adapter.ts';
import { claudeSubagentArgs, claudeSubagentsFile, readClaudeSubagents } from '../adapters/claude-subagents.ts';
import { claudeCandidate, resolveClaudeModel } from '../claude-subagent-settings.ts';
import type { Catalog } from '../harness-options.ts';
import { createSubagentSettings } from '../subagent-settings.ts';
import { fixturePf } from './pf-fixture.ts';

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
  const pf = join(root, 'pf');
  await copyFile(new URL('./fixtures/pf-settings.mjs', import.meta.url), pf);
  await chmod(pf, 0o700);
  const reads = { pi: 0, claude: 0 };
  const create = (options: { dataRoot?: string | null; models?: Catalog | null } = {}) => createSubagentSettings({
    state, cwd, pf: fixturePf(pf), dataRoot: options.dataRoot === null ? undefined : options.dataRoot ?? dataRoot,
    catalog: async () => { reads.pi++; return null; },
    claudeCatalog: async () => { reads.claude++; return options.models === undefined ? claudeCatalog : options.models; },
  });
  const tiers = (value: Record<string, string[]>) => writeFile(join(cwd, 'fake-state.json'), JSON.stringify({ limit: 2, tiers: value }));
  const published = async () => JSON.parse(await readFile(claudeSubagentsFile(dataRoot), 'utf8'));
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
      { value: 'tier:default', label: '能力档 default（未配置）' }, { value: 'tier:strong', label: '能力档 strong' }] },
  });
  // Neither catalog is read for a choice that names no tier (a read starts a probe of the harness).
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
    { harness: 'claude', field: 'model', value: 'opus' }, { harness: 'claude', field: 'model', value: 'tier:Bad' },
    { harness: 'claude', field: 'nope', value: '1' },
  ]) await assert.rejects(service.write(input, noop), { status: 400 }, JSON.stringify(input));
  await assert.rejects(service.write({ harness: 'claude', field: 'limit', value: '99' }, noop),
    { status: 400, message: '子代理数量须为 1–32 之间的整数，或留空沿用 Claude 默认值。' });
});

test('a Claude tier resolves to its first Claude model the catalog lists, with its effort; otherwise it follows the parent and says why', async t => {
  const { create, tiers, published, reads } = await fixture(t);
  const service = create();
  await tiers({ strong: ['pi:fixture/swift:high', 'claude:gone', 'claude:opus:xhigh'], cheap: ['claude:fixture-sonnet'] });
  const strong = await service.write({ harness: 'claude', field: 'model', value: 'tier:strong' }, noop);
  assert.deepEqual(strong.harnesses.claude.model.effective, { kind: 'tier', tier: 'strong', model: 'opus', label: 'Claude Opus Fixture', effort: 'xhigh' });
  assert.deepEqual((await published()).model, { model: 'opus', effort: 'xhigh', tier: 'strong' });
  assert.ok(reads.claude > 0);
  assert.equal(reads.pi, 0);
  // A resolved model ID counts as listed too.
  const cheap = await service.write({ harness: 'claude', field: 'model', value: 'tier:cheap' }, noop);
  assert.deepEqual(cheap.harnesses.claude.model.effective, { kind: 'tier', tier: 'cheap', model: 'fixture-sonnet', label: 'Claude Sonnet Fixture' });
  // The tier changes (设置 → 能力档) to no Claude model: a refresh republishes the fallback.
  await tiers({ strong: ['pi:fixture/swift'], cheap: ['claude:gone'] });
  await service.refresh();
  assert.equal((await published()).model, 'inherit');
  assert.match(((await service.read(noop)).harnesses.claude.model.effective as any).reason, /能力档 \S+ 没有可用的 Claude Code 模型，子代理沿用父会话的模型。/);
  await service.write({ harness: 'claude', field: 'model', value: 'tier:strong' }, noop);
  assert.deepEqual((await service.read(noop)).harnesses.claude.model.effective,
    { kind: 'fallback', tier: 'strong', reason: '能力档 strong 没有 Claude Code 模型，子代理沿用父会话的模型。' });
  await assert.rejects(service.write({ harness: 'claude', field: 'model', value: 'tier:missing' }, noop), { status: 409 });
  // Without Claude's catalog the first Claude candidate goes.
  const noCatalog = create({ models: null });
  await tiers({ strong: ['claude:custom-model-id:low'] });
  assert.deepEqual((await noCatalog.read(noop)).harnesses.claude.model.effective,
    { kind: 'tier', tier: 'strong', model: 'custom-model-id', label: 'custom-model-id', effort: 'low' });
  // Back to Claude's own choice.
  await service.write({ harness: 'claude', field: 'model', value: 'native' }, noop);
  assert.deepEqual(await published(), { enabled: true, limit: null, model: null });
});

test('candidates are split as pf does; only Claude efforts are kept', () => {
  assert.deepEqual(claudeCandidate('claude:opus:high'), { model: 'opus', effort: 'high' });
  assert.deepEqual(claudeCandidate('claude:opus:minimal'), { model: 'opus' });
  assert.deepEqual(claudeCandidate('claude:claude-opus-4-6[1m]'), { model: 'claude-opus-4-6[1m]' });
  assert.equal(claudeCandidate('pi:opus'), undefined);
  assert.equal(claudeCandidate('claude:-x'), undefined);
  assert.equal(claudeCandidate('claude:a b'), undefined);
  assert.deepEqual(resolveClaudeModel('native', new Map(), claudeCatalog), { kind: 'native' });
  assert.deepEqual(resolveClaudeModel('tier:x', undefined, null), { kind: 'fallback', tier: 'x', reason: '无法读取能力档，子代理沿用父会话的模型。' });
});

test('without a data root nothing is published and Claude changes are refused', async t => {
  const { create, dataRoot } = await fixture(t);
  const offHome = create({ dataRoot: null });
  await assert.rejects(offHome.write({ harness: 'claude', field: 'enabled', value: 'false' }, noop), { status: 409 });
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
  await mkdir(claudeSubagentsFile(dataRoot), { recursive: true });
  await assert.rejects(create().write({ harness: 'claude', field: 'enabled', value: 'false' }, noop), { status: 503 });
});

test('the published values map onto the Claude options measured in CSA §1', async t => {
  // Owner 12-02: a Claude subagent never starts subagents (Claude's default allows 3 levels, CSA K14/K15b).
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: null, model: null }), ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: false, limit: 4, model: 'inherit' }), ['--disallowedTools=Agent,Workflow']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 4, model: null }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"4"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: null, model: 'inherit' }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_SUBAGENT_MODEL":"inherit","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1"}}']);
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 2, model: { model: 'opus', effort: 'low', tier: 'cheap' } }), ['--settings',
    '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"2","CLAUDE_CODE_SUBAGENT_MODEL":"opus","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1","CLAUDE_CODE_SUBAGENT_EFFORT":"low"}}']);
  // What a start reads: a missing, unreadable or invalid file (or field) is Claude's own behaviour.
  const root = await mkdtemp(join(tmpdir(), 'station-claude-subagents-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  await writeFile(claudeSubagentsFile(root), '{"enabled":');
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  await writeFile(claudeSubagentsFile(root), JSON.stringify({ enabled: 'no', limit: 99, model: { model: '--evil' } }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: null, model: null });
  await writeFile(claudeSubagentsFile(root), JSON.stringify({ enabled: true, limit: 3, model: { model: 'opus', effort: 'minimal', tier: 'x' } }));
  assert.deepEqual(readClaudeSubagents(root), { enabled: true, limit: 3, model: { model: 'opus', tier: 'x' } });
});

test('a native Claude start passes the published subagent settings; without them only the nesting limit', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-claude-subagents-launch-'));
  const cwd = join(root, 'work');
  const stateDir = join(root, 'runtime');
  const executable = join(root, 'claude.mjs');
  const log = join(root, 'fixture.jsonl');
  const vars = { PF_STATION_CLAUDE: executable, PF_STATION_CLAUDE_FIXTURE_LOG: log, HOME: join(root, 'home'),
    PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter) };
  const previous = Object.keys(vars).map(key => [key, process.env[key]] as const);
  t.after(async () => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true });
  });
  Object.assign(process.env, vars);
  await Promise.all([mkdir(cwd), mkdir(stateDir)]);
  await copyFile(new URL('../adapters/fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  const launches = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.kind === 'launch');
  async function launchArgs(): Promise<string[]> {
    const before = (await launches()).length;
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id: randomUUID(), cwd, stateDir, onEvent: noop, onExit });
    const deadline = Date.now() + 5000;
    while ((await launches()).length === before && Date.now() < deadline) await pause(10);
    runtime.close();
    assert.equal(await exit, undefined);
    const args = (await launches()).at(-1)!.args as string[];
    // The subagent options come before the permission options (claude.test.ts compares the last eight arguments).
    assert.deepEqual(args.slice(-8, -2), ['--permission-mode', 'bypassPermissions', '--permission-prompts', 'host', '--permission-prompt-tool', 'stdio']);
    return args;
  }
  const subagentArgs = (args: string[]) => args.filter((arg, index) => arg.startsWith('--disallowedTools') || arg === '--settings' ||
    args[index - 1] === '--settings');
  assert.deepEqual(subagentArgs(await launchArgs()), ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1"}}']);
  await mkdir(dataRoot, { recursive: true });
  await writeFile(claudeSubagentsFile(dataRoot), JSON.stringify({ enabled: true, limit: 6, model: 'inherit' }));
  assert.deepEqual(subagentArgs(await launchArgs()), ['--settings',
    '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"6","CLAUDE_CODE_SUBAGENT_MODEL":"inherit","CLAUDE_CODE_SUBAGENT_MODEL_FORCE":"1"}}']);
  await writeFile(claudeSubagentsFile(dataRoot), JSON.stringify({ enabled: false, limit: 6, model: 'inherit' }));
  assert.deepEqual(subagentArgs(await launchArgs()), ['--disallowedTools=Agent,Workflow']);
});
