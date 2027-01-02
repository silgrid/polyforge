// carries: apps/station/src/settings/settings-service.ts, packages/hub/src/cells.ts, apps/station/src/assemble.ts, apps/station/test/settings/settings-station.ts
import assert from 'node:assert/strict';
import { appendFile, chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { versionJSON } from '@polyforge/host';
import { defaultMaxConcurrentBars, defaultMaxConcurrentJobs, hostResources } from '@polyforge/settings';
import { createSettingsService } from '../../src/settings/settings-service.ts';
import { pfConcurrency } from '@polyforge/contract/host';
import { offlinePf as disconnected } from '../../src/assemble.ts';
import { withRegistry } from '../../src/assemble.ts';
const offlinePf = () => withRegistry(disconnected());
import { writeProjectSettings } from '../../../../test/fixtures/project-settings.ts';
import { settingsStation } from './settings-station.ts';

async function setup(context: TestContext) {
  const cwd = await mkdtemp(join(tmpdir(), 'pf-station-settings-'));
  context.after(() => rm(cwd, { recursive: true, force: true }));
  const bin = join(cwd, 'fake-pi');
  const configHome = join(cwd, 'config');
  const configDir = join(configHome, 'polyforge');
  await mkdir(configDir, { recursive: true });
  const previous = process.env.XDG_CONFIG_HOME;
  const previousHome = process.env.HOME;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.HOME = cwd;
  context.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await copyFile(new URL('../fixtures/pi-settings.mjs', import.meta.url), bin);
  await chmod(bin, 0o700);
  const station = settingsStation(cwd, configHome);
  const service = createSettingsService({ pf: station.pf, cwd, state: cwd, selectPi: () => bin });
  const trace = () => station.seen;
  const hostFile = () => readFile(join(configDir, 'config.toml'), 'utf8');
  return { cwd, configDir, service, trace, station, hostFile, bin };
}
const reloads = (seen: readonly string[]) => seen.filter(line => line.includes('POST /config/reload'));

test('the settings page shares section CAS with the host and connection editors', async t => {
  const { service, configDir, cwd, trace, hostFile } = await setup(t);
  await writeFile(join(configDir, 'config.toml'), `[host]
max_jobs = 5
[hub.default]
server = "https://hub.example.test"
api_key = "fixture-private"
[workspace."${cwd}"]
name = "demo"
[workspace."${cwd}".project.docs]
hub = "default"
`);
  const before = await service.read(verify);
  assert.equal(before.config?.host.value.max_jobs, 5);
  assert.doesNotMatch(JSON.stringify(before), /fixture-private|api_key/);
  const host = { kind: 'host', patch: { agent_language: 'en' }, cas: before.config.host.cas };
  const hub = { kind: 'hub', id: 'default', patch: { heartbeat_every: '1m' }, cas: before.config.hub.default.cas };
  for (const input of [host, hub]) {
    assert.deepEqual(await service.write(input, verify), { kind: input.kind });
    await assert.rejects(service.write(input, verify), { status: 409 });
  }
  await assert.rejects(service.write({ ...hub, patch: { api_key: 'hidden' } }, verify), { status: 400 });
  const { config } = await service.read(verify);
  assert.equal(config?.host.value.agent_language, 'en');
  assert.equal(config?.hub.default.value?.heartbeat_every, '1m');
  assert.deepEqual(config?.workspace[cwd].value?.project?.docs, { hub: 'default' });
  assert.match(await readFile(join(configDir, 'config.toml'), 'utf8'), /fixture-private/);
});
const verify = () => {};
const newCell = { kind: 'cell-add', id: 'second', server: 'https://Hub-2.example.test:443/', apiKey: 'fixture-add-key' };

test('projects the native catalog and pf settings without secrets and checks auth again after reads', async context => {
  const { service, trace } = await setup(context);
  const data = await service.read(verify);
  assert.equal(data.version, JSON.parse(versionJSON()).version);
  assert.equal(data.canAddCells, true);
  assert.equal(data.issues.cellAdd, undefined);
  assert.equal(data.cells?.[0]?.limit, 2);
  assert.equal(data.tiers?.find(tier => tier.id === 'default')?.candidates[0], 'pi:fixture/swift:high');
  assert.equal(data.stepTimeout, null);
  assert.equal(data.stallWindow, null);
  const known = { id: 'swift', name: 'Fast Model', contextTokens: 16000, imageInput: true, inputPrice: 2.5, outputPrice: 4,
    reasoning: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] };
  const disabled = { id: 'swift', name: 'Gateway Model', reasoning: false, efforts: ['off'], imageInput: false };
  const unreported = { id: 'looks-like-reasoning', name: 'Unreported Model' };
  assert.equal(data.harnessDefaults?.[0]?.model, 'fixture / swift');
  assert.equal(data.harnessDefaults?.[0]?.effort, 'medium');
  assert.deepEqual(data.harnessCatalogs, { pi: [
    { provider: 'fixture', ...known }, { provider: 'gateway-fixture', ...disabled }, { provider: 'gateway-fixture', ...unreported },
  ] });
  assert.deepEqual(data.piAuthorizations, []);
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|apiKey|api_key/);
  assert.deepEqual([...trace()].sort(), ['|GET /profiles']);
  await assert.rejects(service.read(() => { throw new Error('revoked'); }), /revoked/);
});

test('keeps unavailable and empty catalogs distinct and does not create or repair Pi auth storage', async context => {
  const { cwd } = await setup(context);
  const unavailable = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined, catalogClaude: async () => { throw new Error('fixture-secret'); } });
  const empty = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined, catalogClaude: async () => ({ models: [] }) });
  const dir = join(cwd, '.pi', 'agent');
  const path = join(dir, 'auth.json');
  const missing = await unavailable.read(verify);
  assert.equal(missing.harnessCatalogs, undefined);
  assert.deepEqual(missing.piAuthorizations, []);
  await assert.rejects(readFile(path), { code: 'ENOENT' });
  await mkdir(dir, { recursive: true });
  const malformed = '{"provider":{"key":"fixture-secret"';
  await writeFile(path, malformed);
  const result = await empty.read(verify);
  assert.deepEqual(result.harnessCatalogs, { claude: [] });
  assert.equal(result.piAuthorizations, undefined);
  assert.doesNotMatch(JSON.stringify(result), /fixture-secret/);
  assert.equal(await readFile(path, 'utf8'), malformed);
});

test('projects Claude effort metadata while keeping internal catalog fields private', async context => {
  const { cwd } = await setup(context);
  const service = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined, catalogClaude: async () => ({ models: [
    { id: 'reported', name: 'Reported', efforts: ['low'], resolvedModel: 'fixture-secret' },
    { id: 'disabled', name: 'Disabled', efforts: [] },
    { id: 'unknown', name: 'Unknown' },
  ] }) });
  const data = await service.read(verify);
  assert.deepEqual(data.harnessCatalogs, { claude: [
    { id: 'reported', name: 'Reported', efforts: ['low'] }, { id: 'disabled', name: 'Disabled', efforts: [] },
    { id: 'unknown', name: 'Unknown' },
  ] });
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|resolvedModel/);
});

test('projects the Antigravity model catalog in the same public shape without secrets', async context => {
  const { cwd } = await setup(context);
  const service = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined, catalogAgy: async () => ({ models: [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low', resolvedModel: 'fixture-secret' },
    { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High', efforts: [] },
  ], defaultModel: { id: 'gemini-4-neon-low' } }) });
  const data = await service.read(verify);
  assert.deepEqual(data.harnessCatalogs, { antigravity: [
    { id: 'gemini-4-neon-low', name: 'Gemini 4 Neon Low' }, { id: 'gemini-4-neon-high', name: 'Gemini 4 Neon High', efforts: [] },
  ] });
  assert.equal(data.issues.agyModels, undefined);
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|resolvedModel/);
});

test('projects the Codex model catalog with its efforts, and says so when it cannot be read', async context => {
  const { cwd } = await setup(context);
  let catalog: { models: { id: string; name: string; efforts: string[]; resolvedModel?: string }[] } | null = { models: [
    { id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'], resolvedModel: 'fixture-secret' }] };
  const service = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined, catalogCodex: async () => catalog });
  const data = await service.read(verify);
  assert.deepEqual(data.harnessCatalogs, { codex: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'high'] }] });
  assert.equal(data.issues.codexModels, undefined);
  catalog = null;
  const unread = await service.read(verify);
  assert.equal(unread.harnessCatalogs, undefined);
  assert.equal(unread.issues.codexModels, '无法读取 Codex 模型目录。');
});

test('edits host step and stall timeouts with section CAS and confirms the normalized readback', async context => {
  const { service, trace, hostFile } = await setup(context);
  const step = { kind: 'host-timeout', key: 'step_timeout', value: '45m', expected: null };
  for (const invalid of [{ value: '0s' }, { value: '-5m' }, { value: '45' }, { value: '1d' }, { key: 'heartbeat_every' },
    { id: 'Bad' }, { value: null }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...step, ...invalid }, verify), (error: { status?: number }) => error.status === 400);
  }
  await assert.rejects(service.write({ ...step, key: 'stall_window', value: '0m' }, verify), (error: { status?: number }) => error.status === 400);
  assert.deepEqual(trace(), []);
  assert.deepEqual(await service.write(step, verify), { kind: 'host-timeout', key: 'step_timeout', value: '45m' });
  await assert.rejects(service.write(step, verify), /已变化/);
  const stall = { kind: 'host-timeout', key: 'stall_window', value: '-1m', expected: null };
  assert.deepEqual(await service.write(stall, verify), { kind: 'host-timeout', key: 'stall_window', value: '-1m' });
  const read = await service.read(verify);
  assert.equal(read.stepTimeout, '45m');
  assert.equal(read.stallWindow, '-1m');
  assert.deepEqual(await service.write({ ...step, value: null, expected: '45m' }, verify),
    { kind: 'host-timeout', key: 'step_timeout', value: null });
  assert.equal(reloads(trace()).length, 3);
  assert.match(await hostFile(), /stall_window = "-1m"/);
  assert.doesNotMatch(await hostFile(), /step_timeout/);
  await assert.rejects(service.write({ ...stall, value: '5m', expected: '-1m' }, () => { throw new Error('revoked'); }), /revoked/);
});

test('a Cell model credential source write is no settings kind', async context => {
  const { service } = await setup(context);
  await assert.rejects(service.write({ kind: 'cell-model-source', id: 'second', source: 'shared-default', expected: null }, verify),
    (error: { status?: number }) => error.status === 400);
});

test('finds the host default chain, lane steps and workflow agents that name each Pi model, by provider or bare id, with or without an effort', async context => {
  const { cwd, service, trace, station, configDir } = await setup(context);
  station.state({ limit: 2, tiers: { default: ['pi:fixture/swift:high'] }, workspaces: { [cwd]: ['docs'] } });
  writeProjectSettings(join(configDir, 'config.toml'), 'default', 'docs', { workflows: { develop: { agent: { models: ['pi:fixture/calm'] }, step: { build: { models: ['pi:fixture/swift:high'] } } }, other: { step: { build: { models: ['pi:fixture/other:high'] } } } } });
  await mkdir(join(station.root, 'custom-workflows/broken'), { recursive: true });
  await writeFile(join(station.root, 'custom-workflows/broken/LANE.md'), 'not a lane');
  await mkdir(join(station.root, 'custom-workflows/mine'), { recursive: true });
  await writeFile(join(station.root, 'custom-workflows/mine/LANE.md'), '---\nformat: 1\nlane: mine\nsummary: mine\nsteps:\n  - id: work\n    run: session\n    brief: work.md\n---\nmine\n');
  await writeFile(join(station.root, 'custom-workflows/mine/work.md'), 'work');
  await writeFile(join(station.root, 'custom-workflows/mine/AGENT.md'), '---\nmodels: [pi:fixture/calm]\n---\n');
  assert.deepEqual(await service.modelReferences('fixture', ['calm']), new Map([
    ['calm', [
      { kind: 'workflow', label: '项目 docs · Workflow develop · 启动智能体' },
      { kind: 'workflow', label: 'Workflow mine · 启动智能体' },
    ]]]));
  assert.deepEqual(trace().splice(0), ['|GET /status']);
  assert.deepEqual(await service.modelReferences('fixture', ['swift', 'swift:high', 'other']), new Map([
    ['swift', [
      { kind: 'chain', label: '主机默认回退链' },
      { kind: 'workflow', label: '项目 docs · Workflow develop · 步骤 build' },
    ]], ['swift:high', []], ['other', []]]));
  assert.deepEqual(trace(), ['|GET /status']);
  assert.deepEqual(await service.modelReferences('gateway-fixture', ['swift']), new Map([['swift', []]]));
  station.state({ limit: 2, tiers: { default: ['claude:swift', 'pi:swift:low'] } });
  assert.deepEqual(await service.modelReferences('polyforge-gateway', ['swift']), new Map([
    ['swift', [{ kind: 'chain', label: '主机默认回退链' }]],
  ]));
  assert.deepEqual(await service.modelReferences('fixture', ['other']), new Map([['other', []]]));
  const unconfigured = createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined });
  assert.equal(await unconfigured.modelReferences('fixture', ['swift']), undefined);
});

test('scans all registered workspaces including disabled ones and outside any workspace, disambiguating same-named projects by hub', async context => {
  const { cwd, station, configDir } = await setup(context);
  const wsA = join(cwd, 'wsA');
  const wsB = join(cwd, 'wsB');
  const wsC = join(cwd, 'wsC');
  const outside = join(cwd, 'outside');
  await Promise.all([wsA, wsB, wsC, outside].map(dir => mkdir(dir, { recursive: true })));
  const configPath = join(configDir, 'config.toml');
  const writeConfig = (wsBDisabled: boolean) => writeFile(configPath, `[host]
[hub.default]
server = "https://hub.example.test"
api_key = "fixture-key"
[hub.second]
server = "https://hub-2.example.test"
api_key = "fixture-key-2"
[workspace."${wsA}"]
name = "wsA"
[workspace."${wsA}".project.alpha]
hub = "default"
[workspace."${wsA}".project.shared]
hub = "default"
[workspace."${wsB}"]
name = "wsB"
${wsBDisabled ? 'disabled = true\n' : ''}[workspace."${wsB}".project.beta]
hub = "default"
[workspace."${wsC}"]
name = "wsC"
[workspace."${wsC}".project.shared]
hub = "second"
`);
  await writeConfig(false);
  writeProjectSettings(configPath, 'default', 'beta', {
    workflows: { develop: { step: { build: { models: ['pi:fixture/other-ws'] } } } },
  });
  writeProjectSettings(configPath, 'default', 'shared', {
    workflows: { develop: { agent: { models: ['pi:fixture/dup'] } } },
  });
  writeProjectSettings(configPath, 'second', 'shared', {
    workflows: { develop: { step: { build: { models: ['pi:fixture/dup'] } } } },
  });
  const inWsA = createSettingsService({ pf: station.pf, cwd: wsA, state: cwd, selectPi: () => undefined });
  assert.deepEqual(await inWsA.modelReferences('fixture', ['other-ws']), new Map([
    ['other-ws', [{ kind: 'workflow', label: '项目 beta · Workflow develop · 步骤 build' }]],
  ]));
  await writeConfig(true);
  assert.deepEqual(await inWsA.modelReferences('fixture', ['other-ws']), new Map([
    ['other-ws', [{ kind: 'workflow', label: '项目 beta · Workflow develop · 步骤 build' }]],
  ]));
  const outsideService = createSettingsService({ pf: station.pf, cwd: outside, state: cwd, selectPi: () => undefined });
  assert.deepEqual(await outsideService.modelReferences('fixture', ['other-ws', 'dup']), new Map([
    ['other-ws', [{ kind: 'workflow', label: '项目 beta · Workflow develop · 步骤 build' }]],
    ['dup', [
      { kind: 'workflow', label: '项目 default/shared · Workflow develop · 启动智能体' },
      { kind: 'workflow', label: '项目 second/shared · Workflow develop · 步骤 build' },
    ]],
  ]));
});

test('refuses a host timeout that keeps the same duration with its own message', async context => {
  const { service } = await setup(context);
  const step = { kind: 'host-timeout', key: 'step_timeout', value: '45m', expected: null };
  assert.deepEqual(await service.write(step, verify), { kind: 'host-timeout', key: 'step_timeout', value: '45m' });
  for (const same of ['2700s', '0h45m', '45m0s']) {
    await assert.rejects(service.write({ ...step, value: same, expected: '45m' }, verify),
      (error: { status?: number; message?: string }) => error.status === 400 && error.message === '时长未变化，无需保存。');
  }
  await assert.rejects(service.write({ ...step, value: null, expected: null }, verify), /无需保存/);
  assert.deepEqual(await service.write({ ...step, value: '1h30m', expected: '45m' }, verify),
    { kind: 'host-timeout', key: 'step_timeout', value: '1h30m' });
});

test('a read pf could not answer names pf\'s cause and what 「复制详情」 copies, beside the page\'s own sentence', async context => {
  const { cwd, service } = await setup(context);
  const healthy = await service.read(verify);
  assert.equal('failures' in healthy, false);
  await writeFile(join(cwd, 'no-daemon'), '1');
  const data = await service.read(verify);
  assert.equal(data.issues.cells, '无法读取 AIHub 列表。');
  assert.deepEqual(Object.keys(data.failures ?? {}), ['cells']);
  assert.equal(data.failures?.cells?.reason, 'AIHub 列表：pf 返回 DAEMON-503：fixture-daemon-diagnostic。');
  assert.match(data.failures?.cells?.detail ?? '',
    /^AIHub 列表\n步骤：读取 AIHub 列表\n调用：进程内调用 GET \/profiles（目录 .+）\n时限：10 秒\n原因：pf 返回 DAEMON-503：fixture-daemon-diagnostic\n错误码：DAEMON-503\n信息：fixture-daemon-diagnostic$/);
  const unconfigured = await createSettingsService({ pf: offlinePf(), cwd, state: cwd, selectPi: () => undefined }).read(verify);
  assert.deepEqual(Object.fromEntries(Object.entries(unconfigured.failures ?? {}).map(([key, value]) => [key, value.reason])), {
    cells: 'AIHub 列表：pf 返回 DAEMON-410：the station engine is not running。',
    version: 'Polyforge 版本：pf 返回 DAEMON-410：the station engine is not running。',
  });
});

test('saves with section CAS and projects the applied receipt, then rejects stale edits', async context => {
  const { service, trace } = await setup(context);
  const change = { kind: 'cell-limit', id: 'default', limit: 3, expected: 2 };
  const limited = await service.write(change, verify);
  assert.ok(limited.kind === 'cell-limit');
  assert.equal(limited.cell.limit, 3);
  await assert.rejects(service.write({ ...change, limit: 4 }, verify), /已变化/);
  const unlimited = await service.write({ ...change, limit: 0, expected: 3 }, verify);
  assert.ok(unlimited.kind === 'cell-limit');
  assert.equal(unlimited.cell.limit, 0);
  const tier = { kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:medium'] };
  const tiered = await service.write(tier, verify);
  assert.ok(tiered.kind === 'tier');
  assert.deepEqual(tiered.tier.candidates, ['claude:sonnet:medium']);
  await assert.rejects(service.write(tier, verify), /已变化/);
  assert.equal(reloads(trace()).length, 3);
});

test('reads the Host capacity with its resource defaults, writes a key with section CAS, and unsets it back to the default', async context => {
  const { service, trace, hostFile } = await setup(context);
  const resources = hostResources();
  const defaults = { max_jobs: defaultMaxConcurrentJobs(resources), heavy_slots: defaultMaxConcurrentBars(resources) };
  const read = await service.read(verify);
  assert.equal(read.canWriteCapacity, true);
  assert.deepEqual(read.capacity, { cpus: resources.cpus, memoryMiB: resources.memoryMiB, rows: [
    { key: 'max_jobs', value: null, default: defaults.max_jobs },
    { key: 'max_tasks', value: null, default: 2 },
    { key: 'heavy_slots', value: null, default: defaults.heavy_slots },
  ] });
  const jobs = await service.write({ kind: 'host-capacity', key: 'max_jobs', value: 20, expected: null }, verify);
  assert.ok(jobs.kind === 'host-capacity');
  assert.equal(jobs.capacity.rows[0]!.value, 20);
  assert.match(await hostFile(), /^max_jobs = 20$/m);
  const heavy = await service.write({ kind: 'host-capacity', key: 'heavy_slots', value: 3, expected: null }, verify);
  assert.ok(heavy.kind === 'host-capacity');
  assert.deepEqual(heavy.capacity.rows.map(row => row.value), [20, null, 3]);
  await assert.rejects(service.write({ kind: 'host-capacity', key: 'max_jobs', value: 8, expected: null }, verify), /已变化/);
  const unset = await service.write({ kind: 'host-capacity', key: 'max_jobs', value: null, expected: 20 }, verify);
  assert.ok(unset.kind === 'host-capacity');
  assert.deepEqual(unset.capacity.rows[0], { key: 'max_jobs', value: null, default: defaults.max_jobs });
  const stored = await hostFile();
  assert.doesNotMatch(stored.split('[hub.')[0], /^max_jobs = /m);
  assert.match(stored.split('[hub.')[1], /^max_jobs = 2$/m);
  assert.equal(reloads(trace()).length, 3);
});

test('refuses a capacity that is not a positive integer, an unknown key or no change before pf runs', async context => {
  const { service, trace } = await setup(context);
  for (const input of [
    { key: 'max_jobs', value: 0, expected: null },
    { key: 'heavy_slots', value: 1.5, expected: null },
    { key: 'max_tasks', value: -1, expected: null },
    { key: 'max_concurrent_tasks', value: 2, expected: null },
    { key: 'max_jobs', value: 4, expected: 4 },
    { key: 'max_jobs', value: '4', expected: null },
  ]) {
    await assert.rejects(service.write({ kind: 'host-capacity', ...input }, verify), /运行容量须为正整数/, JSON.stringify(input));
  }
  assert.deepEqual(reloads(trace()), []);
});

test('a write waits for a daemon reload slower than a read\'s time limit and confirms it', async context => {
  const { cwd, service } = await setup(context);
  await writeFile(join(cwd, 'slow-reload'), '1');
  const tier = await service.write({ kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:low'] }, verify);
  assert.ok(tier.kind === 'tier');
  const limit = await service.write({ kind: 'cell-limit', id: 'default', limit: 3, expected: 2 }, verify);
  assert.ok(limit.kind === 'cell-limit' && limit.cell.limit === 3);
  assert.deepEqual(await service.write({ kind: 'host-timeout', key: 'step_timeout', value: '45m', expected: null }, verify),
    { kind: 'host-timeout', key: 'step_timeout', value: '45m' });
});

test('distinguishes pending reload, unknown outcome, and expired auth', async context => {
  const { cwd, service, trace } = await setup(context);
  const tier = { kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:low'] };
  await assert.rejects(service.write(tier, () => { throw new Error('revoked'); }), /revoked/);
  assert.deepEqual(reloads(trace()), []);
  await writeFile(join(cwd, 'write-failed'), '1');
  await assert.rejects(service.write(tier, verify), /无法确认主机默认回退链的写入结果/);
  await rm(join(cwd, 'write-failed'));
  const next = { ...tier, expected: tier.candidates, candidates: ['claude:sonnet:high'] };
  await writeFile(join(cwd, 'pending'), '1');
  await assert.rejects(service.write(next, verify), /主机默认回退链已写入，但无法确认已生效/);
  assert.deepEqual((await service.read(verify)).tiers?.find(row => row.id === 'default')?.candidates, next.candidates);
});

test('lists only the host default chain, a placeholder until the file holds its row; other rows are not listed', async context => {
  const { service, station } = await setup(context);
  assert.deepEqual((await service.read(verify)).tiers, [{ id: 'default', name: 'default', candidates: ['pi:fixture/swift:high'], builtin: true }]);
  station.state({ limit: 2, tiers: {} });
  const read = await service.read(verify);
  assert.deepEqual(read.tiers, [{ id: 'default', name: 'default', candidates: [], builtin: true }]);
  assert.equal(read.canWriteTiers, true);
});

test('creates the default chain\'s row, unsets its last model with section CAS, and refuses an empty chain or another row before pf runs', async context => {
  const { service, trace, hostFile, station } = await setup(context);
  station.state({ limit: 2, tiers: {} });
  const state = async () => Object.fromEntries([...(await hostFile()).matchAll(/^(\w+) = (\[.*\])$/gm)].map(([, name, list]) => [name, JSON.parse(list!)]));
  const created = await service.write({ kind: 'tier', id: 'default', expected: null, candidates: ['pi:fixture/swift', 'claude:haiku'] }, verify);
  assert.deepEqual(created, { kind: 'tier', tier: { id: 'default', name: 'default', candidates: ['pi:fixture/swift', 'claude:haiku'] } });
  const cleared = await service.write({ kind: 'tier', id: 'default', expected: ['pi:fixture/swift', 'claude:haiku'], candidates: [] }, verify);
  assert.deepEqual(cleared, { kind: 'tier', tier: { id: 'default', name: 'default', candidates: [] } });
  assert.deepEqual(await state(), {});
  assert.deepEqual((await service.read(verify)).tiers, [{ id: 'default', name: 'default', candidates: [], builtin: true }]);
  assert.equal(reloads(trace()).length, 2);
  const before = trace().length;
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: null, candidates: [] }, verify),
    (error: { status?: number; message?: string }) => error.status === 400 && error.message === '主机默认回退链至少需要一个模型。');
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: [], candidates: ['claude:haiku'] }, verify),
    (error: { status?: number }) => error.status === 400);
  await assert.rejects(service.write({ kind: 'tier', id: 'strong', expected: ['pi:fixture/swift:high'], candidates: [] }, verify),
    (error: { status?: number; message?: string }) => error.status === 400 && error.message === '主机默认回退链的候选列表无效。');
  await assert.rejects(service.write({ kind: 'tier', id: 'cheap', expected: null, candidates: ['claude:haiku'] }, verify),
    (error: { status?: number }) => error.status === 400);
  assert.equal(trace().length, before);
  await service.write({ kind: 'tier', id: 'default', expected: null, candidates: ['claude:haiku'] }, verify);
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: ['claude:sonnet'], candidates: [] }, verify), /已变化/);
  assert.deepEqual(await state(), { default_models: ['claude:haiku'] });
});

test('writes a default chain whose model IDs hold colons, as pf reads them, and still refuses one with whitespace', async context => {
  const { service } = await setup(context);
  const candidates = ['pi:ollama/qwen3:32b', 'pi:ollama/qwen3:32b:q4_K_M', 'pi:ollama/qwen3:32b:high'];
  assert.deepEqual(await service.write({ kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates }, verify),
    { kind: 'tier', tier: { id: 'default', name: 'default', candidates } });
  assert.deepEqual((await service.read(verify)).tiers?.find(tier => tier.id === 'default')?.candidates, candidates);
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: candidates, candidates: ['pi:qwen3 32b'] }, verify),
    (error: { status?: number }) => error.status === 400);
});

test('adds a Cell and only returns the registered Cell projection', async context => {
  const { configDir, service, trace } = await setup(context);
  const receipt = await service.write(newCell, verify);
  assert.equal(receipt.kind, 'cell-add');
  assert.equal(receipt.cell?.id, 'second');
  assert.equal(receipt.cell?.server, 'https://hub-2.example.test/');
  assert.equal(receipt.cell?.state, 'serving');
  assert.equal(receipt.cell?.heartbeat, 'ok');
  assert.equal(receipt.cell?.machineId, 'fixture-new-id');
  assert.deepEqual(receipt.cell?.workspaces, []);
  assert.equal(receipt.cell?.executionDisabled, true);
  assert.equal(receipt.cell?.executionDisabledReason, 'no-workspace');
  assert.doesNotMatch(await readFile(join(configDir, 'config.toml'), 'utf8'), /\[model\]/);
  const calls = [...trace()];
  assert.deepEqual(calls, ['|GET /profiles', '|POST /profiles {"profile":"second"}', '|GET /profiles']);
  assert.doesNotMatch(JSON.stringify([receipt, calls, await service.read(verify)]), /fixture-add-key|apiKey|api_key/);
  await assert.rejects(service.write(newCell, verify), /已在注册表中/);
  await assert.rejects(service.write({ ...newCell, id: 'third' }, verify), /已在注册表中/);
});

test('a first connection can create the configuration directory under a fresh home', async context => {
  const { configDir, service, station } = await setup(context);
  await rm(configDir, { recursive: true });
  station.down();
  const view = await service.read(verify);
  assert.equal(view.canAddCells, true);
  await assert.rejects(service.write(newCell, verify), { status: 409, message: /已写入/ });
  assert.match(await readFile(join(configDir, 'config.toml'), 'utf8'), /hub-2.example.test/);
});

test('rejects invalid Cell inputs without invoking pf', async context => {
  const { service, trace } = await setup(context);
  const invalid = [
    ...['', 'default', '../cell', '--profile', 'CAPS', 'a'.repeat(33), 'a\n', 'a\u2028'].map(id => ({ id })),
    ...['', 'file:///etc/passwd', 'https:hub.example.test', 'https://', 'https:///hub.example.test',
      ' https://hub.example.test', 'https://hub.example.test\\', 'https://user@hub.example.test',
      'https://hub.example.test/?', 'https://hub.example.test/#', 'https://hub.example.test/path',
      'https://hub.example.test:0', 'https://hub.example.test:65536', 'https://hub..example.test',
      'http://0177.0.0.1', 'http://127.1', 'http://%31%32%37.0.0.1'].map(server => ({ server })),
    ...['', 'a b', 'k\r\nextra', 'k\0', 'k\u2028', '🌱', 'k'.repeat(513)].map(apiKey => ({ apiKey })),
    { workspace: '/fixture/work' },
  ];
  for (const part of invalid) {
    await assert.rejects(service.write({ ...newCell, ...part }, verify), { status: 400 });
  }
  assert.deepEqual(trace(), []);
});

test('refuses before writes when the registry or shared writable configuration is unavailable', async context => {
  const { cwd, configDir, service, trace } = await setup(context);
  for (const flag of ['no-daemon', 'denied', 'other-config']) {
    await writeFile(join(cwd, flag), '1');
    const data = await service.read(verify);
    assert.equal(data.canAddCells, false);
    assert.match(data.issues.cellAdd ?? '', flag === 'other-config' ? /可写的 AIHub 配置目录/ : /Polyforge 服务/);
    await assert.rejects(service.write(newCell, verify), { status: 503, message: data.issues.cellAdd });
    await rm(join(cwd, flag));
  }
  const file = join(configDir, 'config.toml');
  const before = await readFile(file);
  await appendFile(file, '[hub.second]\nserver = "https://hub-2.example.test"\n');
  await assert.rejects(service.write(newCell, verify), /已在注册表中/);
  await writeFile(file, before);
  await assert.rejects(service.write(newCell, () => { throw new Error('revoked'); }), /revoked/);
  assert.ok(!trace().some(line => line.startsWith('|POST /profiles')));
});

for (const scenario of ['write-failed', 'saved-only', 'invalid-key']) {
  test(`reports a failed registration safely (${scenario})`, async context => {
    const { cwd, service, trace } = await setup(context);
    const apiKey = scenario === 'invalid-key' ? 'fixture-invalid-key' : newCell.apiKey;
    await writeFile(join(cwd, scenario), '1');
    await assert.rejects(service.write({ ...newCell, apiKey }, verify), (error: Error & { status?: number }) => {
      assert.equal(error.status, 409);
      assert.match(error.message, scenario === 'write-failed' ? /无法确认 AIHub 配置已写入/ : /已写入，但未能确认已在 AIHub 注册/);
      assert.ok(!error.message.includes(apiKey));
      return true;
    });
    const data = await service.read(verify);
    const cell = data.cells?.find(cell => cell.id === newCell.id);
    assert.equal(cell?.heartbeat, scenario === 'invalid-key' ? 'error' : undefined);
    assert.doesNotMatch(JSON.stringify([data, trace()]), /fixture-(add|invalid)-key|apiKey|api_key/);
  });
}

const rotate = { kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' };

test('rotates a Cell token and never returns it', async context => {
  const { cwd, service, trace } = await setup(context);
  const receipt = await service.write(rotate, verify);
  assert.deepEqual(receipt, { kind: 'cell-rotate-key', id: 'default', status: 'unchanged', detail: '' });
  assert.deepEqual(trace().map(line => line.replace(/ \{.*/, '')), ['|POST /profiles/default/verify-key', '|POST /profiles']);
  assert.equal(await readFile(join(cwd, 'rotate-stdin.log'), 'utf8'), 'fixture-rotated-key\n');
  assert.doesNotMatch(JSON.stringify(receipt), /fixture-rotated-key/);
  for (const [apiKey, status, pattern] of [['fixture-other-user', 409, /another Hub user/], ['fixture-no-daemon', 503, /no daemon answers/]] as const) {
    await assert.rejects(service.write({ ...rotate, apiKey }, verify), (error: Error & { status?: number; extra?: { code?: string } }) => {
      assert.equal(error.status, status);
      assert.match(error.message, pattern);
      assert.equal(error.extra?.code, status === 503 ? 'DAEMON-410' : 'DAEMON-409');
      assert.ok(!error.message.includes(apiKey));
      return true;
    });
  }
  await assert.rejects(service.write(rotate, () => { throw new Error('revoked'); }), /revoked/);
});

test('refuses a token rotation with invalid input before running rotate-key', async context => {
  const { service, trace } = await setup(context);
  for (const part of [{ id: 'Bad' }, { apiKey: '' }, { apiKey: 'a b' }, { apiKey: 'k'.repeat(513) }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...rotate, ...part }, verify), { status: 400 });
  }
  assert.deepEqual(trace(), []);
});

const move = { kind: 'cell-server', id: 'second', server: 'https://hub-new.example.test' };

test('moves a Cell to another address of its AIHub: checked first, switched when idle, pending while it holds work', async context => {
  const { cwd, configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'config.toml');
  assert.deepEqual(await service.write(move, verify), { kind: 'cell-server', id: 'second', status: 'switched' });
  assert.deepEqual(trace().filter(line => line.startsWith('|POST')).slice(-2), [
    '|POST /profiles/second/prepare-server {"server":"https://hub-new.example.test"}', '|POST /profiles {"profile":"second"}',
  ]);
  assert.match(await readFile(file, 'utf8'), /server = "https:\/\/hub-new\.example\.test"/);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.server, 'https://hub-new.example.test/');
  assert.deepEqual(await service.write(move, verify), { kind: 'cell-server', id: 'second', status: 'unchanged' });

  await writeFile(join(cwd, 'drains'), '1');
  assert.deepEqual(await service.write({ ...move, server: 'https://hub-3.example.test' }, verify), { kind: 'cell-server', id: 'second', status: 'pending' });
  await rm(join(cwd, 'drains'));
});

test('refuses a Cell address change the AIHub does not confirm, for the default Cell or with invalid input; the file keeps its address', async context => {
  const { configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'config.toml');
  const before = await readFile(file, 'utf8');
  await assert.rejects(service.write({ ...move, server: 'https://other.example.test' }, verify), (error: Error & { status?: number; extra?: { code?: string } }) => {
    assert.equal(error.status, 409);
    assert.match(error.message, /another Hub user/);
    assert.equal(error.extra?.code, 'DAEMON-409');
    return true;
  });
  assert.equal(await readFile(file, 'utf8'), before);
  const seen = trace().length;
  await assert.rejects(service.write({ ...move, id: 'default' }, verify), { status: 400, message: /默认 AIHub 的地址由主机管理/ });
  for (const part of [{ id: 'Bad' }, { server: 'ftp://x' }, { server: 'https://a b' }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...move, ...part }, verify), { status: 400 });
  }
  assert.deepEqual(trace().slice(seen), []);
  await assert.rejects(service.write(move, () => { throw new Error('revoked'); }), /revoked/);
});

const removal = { kind: 'cell-remove', id: 'second' };

test('removes a Cell through the settings service, which deletes its section and leaves it listed as removed', async context => {
  const { configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'config.toml');
  await readFile(file);
  assert.deepEqual(await service.write(removal, verify), { kind: 'cell-remove', id: 'second' });
  assert.deepEqual(trace().at(-1), '|POST /profiles {"profile":"second"}');
  assert.doesNotMatch(await readFile(file, 'utf8'), /fixture-add-key|hub-2/);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'removed');
  await service.write({ ...newCell, id: 'third', server: 'https://hub-3.example.test' }, verify);
  await assert.rejects(service.write({ ...removal, id: 'third' }, () => { throw new Error('revoked'); }), /revoked/);
});

test('adds a just-removed Cell again under the same name; a listed Cell of that name still refuses it', async context => {
  const { service, trace } = await setup(context);
  await service.write(newCell, verify);
  await service.write(removal, verify);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'removed');
  const receipt = await service.write(newCell, verify);
  assert.equal(receipt.kind, 'cell-add');
  assert.equal(receipt.cell?.id, 'second');
  assert.equal(receipt.cell?.state, 'serving');
  assert.equal(trace().filter(line => line === '|POST /profiles {"profile":"second"}').length, 3);
  await assert.rejects(service.write(newCell, verify), { status: 409, message: /已在注册表中/ });
  await service.write({ ...newCell, id: 'third', server: 'https://hub-3.example.test' }, verify);
  await service.write({ ...removal, id: 'third' }, verify);
  await assert.rejects(service.write({ ...newCell, id: 'third' }, verify), { status: 409, message: /已在注册表中/ });
});

test('a write whose request ends while its pf write waits for a slot writes nothing', async context => {
  const { cwd, configDir, service, trace, station } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'config.toml');
  const host = await readFile(join(configDir, 'config.toml'), 'utf8');
  const before = trace().length;
  for (const write of [removal, { kind: 'cell-limit', id: 'default', limit: 3, expected: 2 }]) {
    const busy = Array.from({ length: pfConcurrency }, () => station.pf.local('hold', { cwd }, () => delay(1000)));
    const gone = new AbortController();
    const pending = service.write(write, verify, gone.signal);
    await delay(100);
    gone.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await Promise.all(busy);
  }
  await delay(200);
  await readFile(file);
  assert.equal(await readFile(join(configDir, 'config.toml'), 'utf8'), host);
  assert.deepEqual(trace().slice(before).filter(line => !line.endsWith('GET /profiles')), []);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'serving');
});

test('projects why a Cell cannot run work items as a fixed reason code', async context => {
  const { cwd, service, station } = await setup(context);
  const reasons: [string | undefined, string | undefined][] = [
    ['no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload', 'no-workspace'],
    ['a reason this station does not know', undefined],
    [undefined, undefined],
  ];
  for (const [why, code] of reasons) {
    station.row('second', { file: join(cwd, 'config.toml'), state: 'serving', valid: true, workspaces: [], ...(why && { execution_disabled: why }) });
    const cell = (await service.read(verify)).cells?.find(row => row.id === 'second');
    assert.equal(cell?.executionDisabled, why !== undefined, why);
    assert.equal(cell?.executionDisabledReason, code, why);
    assert.doesNotMatch(JSON.stringify(cell), /workspace configured|does not know/);
  }
});

test('refuses to remove the default Cell or a malformed name before pf runs', async context => {
  const { service, trace } = await setup(context);
  await assert.rejects(service.write({ kind: 'cell-remove', id: 'default' }, verify),
    { status: 400, message: '默认 AIHub 不能移除。' });
  for (const part of [{ id: 'Bad' }, { id: '../x' }, { id: 7 }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...removal, ...part }, verify), { status: 400 });
  }
  assert.deepEqual(trace(), []);
});

test('passes pf\'s refusal of a Cell removal on as is', async context => {
  const { cwd, service } = await setup(context);
  await service.write(newCell, verify);
  await writeFile(join(cwd, 'holds-work'), '1');
  await assert.rejects(service.write(removal, verify), (error: Error & { status?: number; extra?: Record<string, unknown> }) => {
    assert.equal(error.status, 409);
    assert.equal(error.message, 'Cell "second" still holds work (job wi_1 (running)) — finish, wrap or cancel it first; nothing was removed');
    assert.deepEqual(error.extra, { source: 'pf', code: 'DAEMON-409' });
    return true;
  });
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'serving');
  await rm(join(cwd, 'holds-work'));
  await assert.rejects(service.write({ ...removal, id: 'third' }, verify), { status: 404, extra: { source: 'pf', code: 'DAEMON-404' } });
});

test('a Cell add, token rotation or removal, refused or not, tells the workspace index to read the Cells again', async context => {
  const { cwd, station, bin } = await setup(context);
  let changed = 0;
  const service = createSettingsService({ pf: station.pf, cwd, state: cwd, selectPi: () => bin, onCellsChanged: () => { changed++; } });
  await service.write(rotate, verify);
  assert.equal(changed, 1);
  await assert.rejects(service.write({ ...rotate, apiKey: 'fixture-other-user' }, verify), { status: 409 });
  assert.equal(changed, 2);
  await assert.rejects(service.write(removal, verify), { status: 404 });
  assert.equal(changed, 3);
  await assert.rejects(service.write({ kind: 'cell-limit', id: 'default', limit: 'x' }, verify));
  assert.equal(changed, 3);
});

test('names a managed connection\'s Pi models by the connection, never by its internal provider key', async context => {
  const { cwd, station, bin } = await setup(context);
  const managed = 'polyforge-303e0d39-c89f-47b2-82b9-303985308626';
  await writeFile(join(cwd, 'managed-model'), managed);
  const project = async (names?: Map<string, string>) => {
    const data = await createSettingsService({ pf: station.pf, cwd, state: cwd, selectPi: () => bin, ...(names && { piConnectionNames: () => names }) }).read(verify);
    return {
      catalog: data.harnessCatalogs?.pi?.map(({ provider, providerName, id }) => ({ provider, providerName, id })),
      option: data.harnessDefaults?.[0]?.modelOptions.find(option => option.value === `${managed} / team-chat`)?.label,
    };
  };
  assert.deepEqual(await project(new Map([[managed, '团队网关']])), {
    catalog: [{ provider: 'fixture', providerName: undefined, id: 'swift' }, { provider: 'gateway-fixture', providerName: undefined, id: 'swift' },
      { provider: 'gateway-fixture', providerName: undefined, id: 'looks-like-reasoning' }, { provider: managed, providerName: '团队网关', id: 'team-chat' }],
    option: 'Team Chat · 团队网关',
  });
  const unnamed = await project();
  assert.equal(unnamed.catalog?.at(-1)?.providerName, '第三方网关');
  assert.equal(unnamed.option, 'Team Chat · 第三方网关');
  assert.equal((await project(new Map())).option, 'Team Chat · 第三方网关');
});
