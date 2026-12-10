// carries: apps/workstation/service/settings-service.ts apps/workstation/service/cells.ts apps/workstation/service/station-pf.ts apps/workstation/service/test/settings-station.ts
import assert from 'node:assert/strict';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { TestContext } from 'node:test';
import { versionJSON } from '@polyforge/pf-cli/kernel';
import { defaultBarLoadThreshold, defaultMaxConcurrentBars, defaultMaxConcurrentJobs, hostResources } from '@polyforge/pf-core/config';
import { createSettingsService } from '../settings-service.ts';
import { offlinePf, pfConcurrency } from '../station-pf.ts';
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
  // Pi's configuration is read from its default ~/.pi/agent.
  process.env.HOME = cwd;
  context.after(() => {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previous;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  await copyFile(new URL('./fixtures/pi-settings.mjs', import.meta.url), bin);
  await chmod(bin, 0o700);
  const station = settingsStation(cwd, configHome);
  const service = createSettingsService({ pf: station.pf, bin, cwd, selectPi: () => bin });
  /** The station requests so far: `<profile>|<METHOD> <path>[?query][ body]`. */
  const trace = () => station.seen;
  /** The default Cell's file (and the host default chain in it). */
  const hostFile = () => readFile(join(configDir, 'cli.toml'), 'utf8');
  return { cwd, configDir, service, trace, station, hostFile, bin };
}
/** A configuration write's station request: its reload. */
const reloads = (seen: readonly string[]) => seen.filter(line => line.includes('POST /config/reload'));
const verify = () => {};
const newCell = { kind: 'cell-add', id: 'second', server: 'https://Hub-2.example.test:443/', apiKey: 'fixture-add-key' };

test('projects the native catalog and pf settings without secrets and checks auth again after reads', async context => {
  const { service, trace } = await setup(context);
  const data = await service.read(verify);
  assert.equal(data.version, JSON.parse(versionJSON()).version);
  assert.equal('capabilities' in data, false);
  assert.equal(data.issues.station, undefined);
  assert.equal(data.canAddCells, true);
  assert.equal(data.issues.cellAdd, undefined);
  assert.equal(data.cells?.[0]?.limit, 2);
  assert.equal(data.tiers?.find(tier => tier.id === 'default')?.candidates[0], 'pi:fixture/swift:high');
  // The lanes are the 工作流 page's (workflows.ts), not part of the settings snapshot.
  assert.equal('workflows' in data, false);
  assert.equal('workflows' in data.issues, false);
  assert.equal(data.cells?.[0]?.stepTimeout, null);
  assert.equal(data.cells?.[0]?.stallWindow, null);
  const known = { id: 'swift', name: 'Fast Model', contextTokens: 16000, imageInput: true, inputPrice: 2.5, outputPrice: 4,
    reasoning: true, efforts: ['off', 'low', 'medium', 'high', 'xhigh'] };
  const disabled = { id: 'swift', name: 'Gateway Model', reasoning: false, efforts: ['off'], imageInput: false };
  const unreported = { id: 'looks-like-reasoning', name: 'Unreported Model' };
  // Pi's own providers are the catalog's; Settings has no connection row for them.
  assert.equal('connections' in data, false);
  assert.equal(data.harnessDefaults?.[0]?.model, 'fixture / swift');
  assert.equal(data.harnessDefaults?.[0]?.effort, 'medium');
  assert.deepEqual(data.harnessCatalogs, { pi: [
    { provider: 'fixture', ...known }, { provider: 'gateway-fixture', ...disabled }, { provider: 'gateway-fixture', ...unreported },
  ] });
  assert.deepEqual(data.piAuthorizations, []);
  assert.doesNotMatch(JSON.stringify(data), /fixture-secret|apiKey|api_key/);
  // The registry and the station facts the lane listing reads; the Host's and the Cell's files are read in process.
  assert.deepEqual([...trace()].sort(), ['|GET /profiles', '|GET /profiles', '|GET /status']);
  await assert.rejects(service.read(() => { throw new Error('revoked'); }), /revoked/);
});

test('keeps unavailable and empty catalogs distinct and does not create or repair Pi auth storage', async context => {
  const { cwd } = await setup(context);
  const unavailable = createSettingsService({ pf: offlinePf(), bin: join(cwd, 'absent-pf'), cwd, selectPi: () => undefined, catalogClaude: async () => { throw new Error('fixture-secret'); } });
  const empty = createSettingsService({ pf: offlinePf(), bin: join(cwd, 'absent-pf'), cwd, selectPi: () => undefined, catalogClaude: async () => ({ models: [] }) });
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
  const service = createSettingsService({ pf: offlinePf(), bin: join(cwd, 'absent-pf'), cwd, selectPi: () => undefined, catalogClaude: async () => ({ models: [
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

test('edits Cell step and stall timeouts with pf CAS and confirms the normalized readback', async context => {
  const { service, trace, hostFile } = await setup(context);
  const step = { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null };
  for (const invalid of [{ value: '0s' }, { value: '-5m' }, { value: '45' }, { value: '1d' }, { key: 'heartbeat_every' },
    { id: 'Bad' }, { value: null }, { extra: 1 }]) {
    await assert.rejects(service.write({ ...step, ...invalid }, verify), (error: { status?: number }) => error.status === 400);
  }
  await assert.rejects(service.write({ ...step, key: 'stall_window', value: '0m' }, verify), (error: { status?: number }) => error.status === 400);
  assert.deepEqual(trace(), []);
  assert.deepEqual(await service.write(step, verify), { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m0s' });
  await assert.rejects(service.write(step, verify), /已变化/);
  const stall = { kind: 'cell-timeout', id: 'default', key: 'stall_window', value: '-1m', expected: null };
  assert.deepEqual(await service.write(stall, verify), { kind: 'cell-timeout', id: 'default', key: 'stall_window', value: '-1m0s' });
  const read = await service.read(verify);
  assert.equal(read.cells?.[0]?.stepTimeout, '45m0s');
  assert.equal(read.cells?.[0]?.stallWindow, '-1m0s');
  assert.deepEqual(await service.write({ ...step, value: null, expected: '45m' }, verify),
    { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: null });
  assert.equal(reloads(trace()).length, 3);
  assert.match(await hostFile(), /stall_window = "-1m"/);
  assert.doesNotMatch(await hostFile(), /step_timeout/);
  await assert.rejects(service.write({ ...stall, value: '5m', expected: '-1m' }, () => { throw new Error('revoked'); }), /revoked/);
});

// There is no per-Cell model credential source: every Cell uses Settings › Harness, so the page has nothing to write.
test('a Cell model credential source write is no settings kind', async context => {
  const { service } = await setup(context);
  await service.write(newCell, verify);
  await assert.rejects(service.write({ kind: 'cell-model-source', id: 'second', source: 'shared-default', expected: null }, verify),
    (error: { status?: number }) => error.status === 400);
  const second = (await service.read(verify)).cells?.find((cell: { id: string }) => cell.id === 'second');
  assert.ok(second && !('modelSource' in second), JSON.stringify(second));
});

test('finds the host default chain and lane steps that name each Pi model, by provider or bare id, with or without an effort', async context => {
  const { cwd, service, trace, station } = await setup(context);
  // The host default chain and the integrate lane's full-gate chain for project docs (the workspace's .polyforge.yaml)
  // both run pi:fixture/swift:high.
  station.state({ limit: 2, tiers: { default: ['pi:fixture/swift:high'] }, workspaces: { [cwd]: ['docs'] } });
  await writeFile(join(cwd, '.polyforge.yaml'), 'steps:\n  docs:\n    full-gate:\n      models: ["pi:fixture/swift:high"]\n');
  assert.deepEqual(await service.modelReferences('fixture', ['swift', 'swift:high', 'other']), new Map([
    ['swift', ['主机默认回退链', 'Workflow integrate · 步骤 full-gate']], ['swift:high', []], ['other', []]]));
  // One read answers for every model asked: one registry read for the listing's directory, one station facts read.
  assert.deepEqual([...trace()].sort(), ['|GET /profiles', '|GET /status']);
  assert.deepEqual(await service.modelReferences('gateway-fixture', ['swift']), new Map([['swift', []]]));
  station.state({ limit: 2, tiers: { default: ['claude:swift', 'pi:swift:low'], spare: ['pi:fixture/other'] } });
  assert.deepEqual(await service.modelReferences('polyforge-gateway', ['swift']), new Map([['swift', ['主机默认回退链']]]));
  // An older release's other [step_tiers] row is never read (polyforge#316), so it references nothing.
  assert.deepEqual(await service.modelReferences('fixture', ['other']), new Map([['other', []]]));
  const unconfigured = createSettingsService({ pf: offlinePf(), bin: join(cwd, 'absent-pf'), cwd, selectPi: () => undefined });
  assert.equal(await unconfigured.modelReferences('fixture', ['swift']), undefined);
});

test('refuses a Cell timeout that keeps the same duration with its own message', async context => {
  const { service } = await setup(context);
  const step = { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null };
  assert.deepEqual(await service.write(step, verify), { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m0s' });
  for (const same of ['2700s', '0h45m', '45m0s']) {
    await assert.rejects(service.write({ ...step, value: same, expected: '45m0s' }, verify),
      (error: { status?: number; message?: string }) => error.status === 400 && error.message === '时长未变化，无需保存。');
  }
  await assert.rejects(service.write({ ...step, value: null, expected: null }, verify), /无需保存/);
  assert.deepEqual(await service.write({ ...step, value: '1h30m', expected: '45m' }, verify),
    { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '1h30m0s' });
});

test('a host the Bundle does not run has no update check, and pf is not asked for one', async context => {
  const { service, trace } = await setup(context);
  await assert.rejects(service.checkComponents(verify), { status: 502, message: '无法读取主机版本或频道。' });
  assert.deepEqual(trace(), []);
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
    /^AIHub 列表\n步骤：读取 AIHub 列表\n调用：进程内调用 cell list（目录 .+）\n时限：10 秒\n原因：pf 返回 DAEMON-503：fixture-daemon-diagnostic\n错误码：DAEMON-503\n信息：fixture-daemon-diagnostic$/);
  // Without a running engine every pf read says so.
  const unconfigured = await createSettingsService({ pf: offlinePf(), bin: join(cwd, 'absent-pf'), cwd, selectPi: () => undefined }).read(verify);
  assert.deepEqual(Object.fromEntries(Object.entries(unconfigured.failures ?? {}).map(([key, value]) => [key, value.reason])), {
    cells: 'AIHub 列表：pf 返回 DAEMON-410：the station engine is not running。', tiers: '主机默认回退链：pf 返回 DAEMON-410：the station engine is not running。',
    version: 'Polyforge 版本：pf 返回 DAEMON-410：the station engine is not running。',
  });
});

test('saves with pf CAS and projects the applied receipt, then rejects stale edits', async context => {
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

test('reads the Host capacity with its resource defaults, writes a key with pf CAS, and unsets it back to the default', async context => {
  const { service, trace, hostFile } = await setup(context);
  const resources = hostResources();
  const defaults = { max_concurrent_jobs: defaultMaxConcurrentJobs(resources), max_concurrent_bars: defaultMaxConcurrentBars(resources),
    bar_load_threshold: defaultBarLoadThreshold(resources) };
  const read = await service.read(verify);
  assert.equal(read.canWriteCapacity, true);
  assert.deepEqual(read.capacity, { cpus: resources.cpus, memoryMiB: resources.memoryMiB, rows: [
    { key: 'max_concurrent_jobs', value: null, default: defaults.max_concurrent_jobs },
    { key: 'max_concurrent_bars', value: null, default: defaults.max_concurrent_bars },
    { key: 'bar_load_threshold', value: null, default: defaults.bar_load_threshold },
  ] });
  const jobs = await service.write({ kind: 'host-capacity', key: 'max_concurrent_jobs', value: 20, expected: null }, verify);
  assert.ok(jobs.kind === 'host-capacity');
  assert.equal(jobs.capacity.rows[0]!.value, 20);
  assert.match(await hostFile(), /^max_concurrent_jobs = 20$/m);
  const gate = await service.write({ kind: 'host-capacity', key: 'bar_load_threshold', value: 40.5, expected: null }, verify);
  assert.ok(gate.kind === 'host-capacity');
  assert.deepEqual(gate.capacity.rows.map(row => row.value), [20, null, 40.5]);
  await assert.rejects(service.write({ kind: 'host-capacity', key: 'max_concurrent_jobs', value: 8, expected: null }, verify), /已变化/);
  const unset = await service.write({ kind: 'host-capacity', key: 'max_concurrent_jobs', value: null, expected: 20 }, verify);
  assert.ok(unset.kind === 'host-capacity');
  assert.deepEqual(unset.capacity.rows[0], { key: 'max_concurrent_jobs', value: null, default: defaults.max_concurrent_jobs });
  assert.doesNotMatch(await hostFile(), /^max_concurrent_jobs = /m);
  assert.equal(reloads(trace()).length, 3);
});

test('refuses a capacity that is not a positive integer (the load gate: a positive number), an unknown key or no change before pf runs', async context => {
  const { service, trace } = await setup(context);
  for (const input of [
    { key: 'max_concurrent_jobs', value: 0, expected: null },
    { key: 'max_concurrent_bars', value: 1.5, expected: null },
    { key: 'bar_load_threshold', value: -1, expected: null },
    { key: 'max_concurrent_tasks', value: 2, expected: null },
    { key: 'max_concurrent_jobs', value: 4, expected: 4 },
    { key: 'max_concurrent_jobs', value: '4', expected: null },
  ]) {
    await assert.rejects(service.write({ kind: 'host-capacity', ...input }, verify), /运行容量须为正整数|负载闸门须为正数/, JSON.stringify(input));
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
  assert.deepEqual(await service.write({ kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m', expected: null }, verify),
    { kind: 'cell-timeout', id: 'default', key: 'step_timeout', value: '45m0s' });
});

test('distinguishes pending reload, unknown outcome, and expired auth', async context => {
  const { cwd, service, trace } = await setup(context);
  const tier = { kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates: ['claude:sonnet:low'] };
  await assert.rejects(service.write(tier, () => { throw new Error('revoked'); }), /revoked/);
  assert.deepEqual(reloads(trace()), []);
  // the reload after the write fails: the file was written, the write's outcome is unknown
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
  // An older release's other rows (polyforge#316: never read) are not listed; without a default row the placeholder is.
  station.state({ limit: 2, tiers: { strong: ['claude:sonnet'], mid: ['pi:fixture/swift'] } });
  const read = await service.read(verify);
  assert.deepEqual(read.tiers, [{ id: 'default', name: 'default', candidates: [], builtin: true }]);
  assert.equal(read.canWriteTiers, true);
});

test('creates the default chain\'s row, unsets its last model with pf CAS, and refuses an empty chain or another row before pf runs', async context => {
  const { service, trace, hostFile, station } = await setup(context);
  station.state({ limit: 2, tiers: { strong: ['pi:fixture/swift:high'] } });
  const state = async () => Object.fromEntries([...(await hostFile()).matchAll(/^(\w+) = (\[.*\])$/gm)].map(([, name, list]) => [name, JSON.parse(list!)]));
  const created = await service.write({ kind: 'tier', id: 'default', expected: null, candidates: ['pi:fixture/swift', 'claude:haiku'] }, verify);
  assert.deepEqual(created, { kind: 'tier', tier: { id: 'default', name: 'default', candidates: ['pi:fixture/swift', 'claude:haiku'] } });
  // The last model: pf unsets the row and the page shows the placeholder again.
  const cleared = await service.write({ kind: 'tier', id: 'default', expected: ['pi:fixture/swift', 'claude:haiku'], candidates: [] }, verify);
  assert.deepEqual(cleared, { kind: 'tier', tier: { id: 'default', name: 'default', candidates: [] } });
  assert.deepEqual(await state(), { strong: ['pi:fixture/swift:high'] });
  assert.deepEqual((await service.read(verify)).tiers, [{ id: 'default', name: 'default', candidates: [], builtin: true }]);
  assert.equal(reloads(trace()).length, 2);
  // An empty list with no row to remove is refused, and so is an expected empty row (pf stores none) and any row but
  // default (polyforge#316: the capability tier is gone); pf is not asked.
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
  // A stale unset is refused before pf writes.
  await service.write({ kind: 'tier', id: 'default', expected: null, candidates: ['claude:haiku'] }, verify);
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: ['claude:sonnet'], candidates: [] }, verify), /已变化/);
  assert.deepEqual(await state(), { strong: ['pi:fixture/swift:high'], default: ['claude:haiku'] });
});

// pf's ParseCandidate (internal/common/harness) takes the last `:` segment as the effort only when it is an effort word, so a
// model ID may hold colons itself (Q8 #8): the default chain's write takes every candidate pf takes.
test('writes a default chain whose model IDs hold colons, as pf reads them, and still refuses one with whitespace', async context => {
  const { service } = await setup(context);
  const candidates = ['pi:ollama/qwen3:32b', 'pi:ollama/qwen3:32b:q4_K_M', 'pi:ollama/qwen3:32b:high'];
  assert.deepEqual(await service.write({ kind: 'tier', id: 'default', expected: ['pi:fixture/swift:high'], candidates }, verify),
    { kind: 'tier', tier: { id: 'default', name: 'default', candidates } });
  assert.deepEqual((await service.read(verify)).tiers?.find(tier => tier.id === 'default')?.candidates, candidates);
  await assert.rejects(service.write({ kind: 'tier', id: 'default', expected: candidates, candidates: ['pi:qwen3 32b'] }, verify),
    (error: { status?: number }) => error.status === 400);
});

test('adds a Cell via stdin and only returns the registered Cell projection', async context => {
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
  // The new Cell runs on the Settings › Harness credentials: its file declares no source of its own.
  assert.doesNotMatch(await readFile(join(configDir, 'cli-second.toml'), 'utf8'), /\[model\]/);
  const calls = [...trace()];
  assert.deepEqual(calls, ['|GET /profiles', '|POST /profiles {"profile":"second"}', '|GET /profiles']);
  assert.doesNotMatch(JSON.stringify([receipt, calls, await service.read(verify)]), /fixture-add-key|apiKey|api_key/);
  await assert.rejects(service.write(newCell, verify), /已在注册表中/);
  await assert.rejects(service.write({ ...newCell, id: 'third' }, verify), /已在注册表中/);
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
  // a file of that name (here a dangling link): the station lists the Cell (invalid), so the name is taken
  await symlink('nonexistent', join(configDir, 'cli-second.toml'));
  await assert.rejects(service.write(newCell, verify), /已在注册表中/);
  await rm(join(configDir, 'cli-second.toml'));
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

test('rotates a Cell token through stdin only and never returns it', async context => {
  const { cwd, service, trace } = await setup(context);
  const receipt = await service.write(rotate, verify);
  assert.deepEqual(receipt, { kind: 'cell-rotate-key', id: 'default', status: 'unchanged', detail: '' });
  // the key goes to the station's verify-key in the request body and to the Cell's file, never into a reply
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
  const file = join(configDir, 'cli-second.toml');
  assert.deepEqual(await service.write(move, verify), { kind: 'cell-server', id: 'second', status: 'switched' });
  assert.deepEqual(trace().filter(line => line.startsWith('|POST')).slice(-2), [
    '|POST /profiles/second/prepare-server {"server":"https://hub-new.example.test"}', '|POST /profiles {"profile":"second"}',
  ]);
  assert.match(await readFile(file, 'utf8'), /server = "https:\/\/hub-new\.example\.test"/);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.server, 'https://hub-new.example.test/');
  // the same address again: nothing written or applied
  assert.deepEqual(await service.write(move, verify), { kind: 'cell-server', id: 'second', status: 'unchanged' });

  await writeFile(join(cwd, 'drains'), '1');
  assert.deepEqual(await service.write({ ...move, server: 'https://hub-3.example.test' }, verify), { kind: 'cell-server', id: 'second', status: 'pending' });
  await rm(join(cwd, 'drains'));
});

test('refuses a Cell address change the AIHub does not confirm, for the default Cell or with invalid input; the file keeps its address', async context => {
  const { configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'cli-second.toml');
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

test('removes a Cell through the cell remove op, which deletes its file and leaves it listed as removed', async context => {
  const { configDir, service, trace } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'cli-second.toml');
  await readFile(file);
  assert.deepEqual(await service.write(removal, verify), { kind: 'cell-remove', id: 'second' });
  assert.deepEqual(trace().at(-1), '|POST /profiles {"profile":"second"}');
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'removed');
  // A revoked login after pf ran is still reported as such.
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
  // serving again: the name is taken, as is a removed name whose address another listed Cell serves
  await assert.rejects(service.write(newCell, verify), { status: 409, message: /已在注册表中/ });
  await service.write({ ...newCell, id: 'third', server: 'https://hub-3.example.test' }, verify);
  await service.write({ ...removal, id: 'third' }, verify);
  await assert.rejects(service.write({ ...newCell, id: 'third' }, verify), { status: 409, message: /已在注册表中/ });
});

test('a write whose request ends while its pf write waits for a slot writes nothing (B9)', async context => {
  const { cwd, configDir, service, trace, station } = await setup(context);
  await service.write(newCell, verify);
  const file = join(configDir, 'cli-second.toml');
  const host = await readFile(join(configDir, 'cli.toml'), 'utf8');
  const before = trace().length;
  for (const write of [removal, { kind: 'cell-limit', id: 'default', limit: 3, expected: 2 }]) {
    // Every service-wide pf slot busy for about 1 s.
    const busy = Array.from({ length: pfConcurrency }, () => station.pf.local('hold', { cwd }, () => delay(1000)));
    const gone = new AbortController();
    const pending = service.write(write, verify, gone.signal);
    await delay(100);
    gone.abort();
    await assert.rejects(pending, { name: 'AbortError' });
    await Promise.all(busy);
  }
  await delay(200);
  // no Cell removed, no file written, no reload asked: only the shared reads ran
  await readFile(file);
  assert.equal(await readFile(join(configDir, 'cli.toml'), 'utf8'), host);
  assert.deepEqual(trace().slice(before).filter(line => !line.endsWith('GET /profiles')), []);
  assert.equal((await service.read(verify)).cells?.find(cell => cell.id === 'second')?.state, 'serving');
});

// 设置 → AIHub 「工单执行」 names why pf keeps a Cell's execution plane closed, as a fixed
// code the page turns into a sentence and a fix; pf's text itself never reaches the page.
test('projects why a Cell cannot run work items as a fixed reason code', async context => {
  const { cwd, service, station } = await setup(context);
  const reasons: [string | undefined, string | undefined][] = [
    ['no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload', 'no-workspace'],
    ['a reason this station does not know', undefined],
    [undefined, undefined],
  ];
  for (const [why, code] of reasons) {
    station.row('second', { file: join(cwd, 'cli-second.toml'), state: 'serving', valid: true, workspaces: [], ...(why && { execution_disabled: why }) });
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
  // an unknown Cell: the Host's DAEMON-404 at its own status (U4)
  await assert.rejects(service.write({ ...removal, id: 'third' }, verify), { status: 404, extra: { source: 'pf', code: 'DAEMON-404' } });
});

test('a Cell add, token rotation or removal, refused or not, tells the workspace index to read the Cells again', async context => {
  const { cwd, station, bin } = await setup(context);
  let changed = 0;
  const service = createSettingsService({ pf: station.pf, bin, cwd, selectPi: () => bin, onCellsChanged: () => { changed++; } });
  await service.write(rotate, verify);
  assert.equal(changed, 1);
  await assert.rejects(service.write({ ...rotate, apiKey: 'fixture-other-user' }, verify), { status: 409 });
  assert.equal(changed, 2);
  await assert.rejects(service.write(removal, verify), { status: 404 });
  assert.equal(changed, 3);
  // Other settings writes never invalidate the index.
  await assert.rejects(service.write({ kind: 'cell-limit', id: 'default', limit: 'x' }, verify));
  assert.equal(changed, 3);
});

test('reports the station start precondition as issues.station', async context => {
  const { cwd, station, bin } = await setup(context);
  const stationIssue = '需要更新 Mac 应用/主机镜像：fixture';
  const service = createSettingsService({ pf: station.pf, bin, cwd, selectPi: () => bin, stationIssue });
  assert.equal((await service.read(verify)).issues.station, stationIssue);
});

test('names a managed connection\'s Pi models by the connection, never by its internal provider key', async context => {
  const { cwd, station, bin } = await setup(context);
  const managed = 'polyforge-303e0d39-c89f-47b2-82b9-303985308626';
  await writeFile(join(cwd, 'managed-model'), managed);
  const project = async (names?: Map<string, string>) => {
    const data = await createSettingsService({ pf: station.pf, bin, cwd, selectPi: () => bin, ...(names && { piConnectionNames: () => names }) }).read(verify);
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
  // Without the connection's name the key still stays out of sight; Pi's own providers keep their IDs.
  const unnamed = await project();
  assert.equal(unnamed.catalog?.at(-1)?.providerName, '第三方网关');
  assert.equal(unnamed.option, 'Team Chat · 第三方网关');
  assert.equal((await project(new Map())).option, 'Team Chat · 第三方网关');
});

test('the update check passes on stage 1\'s base-required refusal (blocked, requiredBase), pointing at the image layer', async context => {
  const root = await mkdtemp(join(tmpdir(), 'pf-station-check-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const id = '0b1c2d3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';
  const bin = join(state, 'components', 'releases', id, 'bin', 'pf');
  await mkdir(join(bin, '..'), { recursive: true });
  await writeFile(join(state, 'components', 'selection.json'), JSON.stringify({
    current: { version: '0.3.0-dev.26', id }, previous: null, pending: null }));
  // The bootstrap (stage 0, which hands `check` to stage 1's cli.mjs) prints <state>/check.json and logs its argv.
  const bootstrap = join(root, 'bootloader.mjs');
  await writeFile(bootstrap, `#!${process.execPath}
import { appendFileSync, readFileSync } from 'node:fs';
const state = process.env.PF_STATION_STATE;
appendFileSync(state + '/argv.jsonl', JSON.stringify(process.argv.slice(2)) + '\\n');
process.stdout.write(readFileSync(state + '/check.json'));
`, { mode: 0o755 });
  const answer = (value: unknown) => writeFile(join(state, 'check.json'), `${JSON.stringify(value)}\n`);
  const check = () => createSettingsService({ pf: offlinePf(), bin, cwd: root, selectPi: () => undefined, state, bootstrap }).checkComponents(() => {});
  const base = { current: '0.3.0-dev.26', previous: null, kind: 'bundle' };

  // An old launcher's answer, and stage 1's when the newest release fits this image: as before.
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.27', upgradable: true });
  assert.deepEqual(await check(), { ...base, latest: '0.3.0-dev.27', upgradable: true });
  assert.deepEqual(JSON.parse((await readFile(join(state, 'argv.jsonl'), 'utf8')).trim()), ['check']);
  // Stage 1's answer always names blocked (null here), the release's base level and this image's.
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.27', upgradable: true, blocked: null, requiredBase: 1, baseLevel: 1 });
  assert.deepEqual(await check(), { ...base, latest: '0.3.0-dev.27', upgradable: true });
  // The newest release needs a newer base image (I4): not upgradable here; the sentence sends the page to the image
  // layer (设置 › 主机 › 此主机 ›「镜像版本」, host-image.ts), on the Mac and on Linux alike.
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required', requiredBase: 2,
    baseLevel: 1 });
  assert.deepEqual(await check(), { ...base, latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required', requiredBase: 2,
    blockedMessage: '0.3.0-dev.40 需要 base level 2 的主机镜像，请先在 设置 › 主机 › 此主机 ›「镜像版本」更新镜像。' });
  // A later stage 1's other refusal: its code, in a general sentence.
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'disk-full' });
  assert.deepEqual(await check(), { ...base, latest: '0.3.0-dev.40', upgradable: false, blocked: 'disk-full',
    blockedMessage: '0.3.0-dev.40 暂时不能在应用内更新（disk-full）。' });
  // A refusal that says it may upgrade, a code that is none, or a base-required without a level is no answer.
  for (const odd of [
    { current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: true, blocked: 'base-required', requiredBase: 2 },
    { current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'Disk Full' },
    { current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required', requiredBase: 0 },
    { current: '0.3.0-dev.26', latest: '0.3.0-dev.40', upgradable: false, blocked: 'base-required' },
  ]) {
    await answer(odd);
    await assert.rejects(check(), { status: 502, message: '无法读取主机版本或频道。' }, JSON.stringify(odd));
  }
  // The channel the newest release is on and its background download pass on; a staged release only with an update.
  const service = createSettingsService({ pf: offlinePf(), bin, cwd: root, selectPi: () => undefined, state, bootstrap });
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.27', upgradable: true, blocked: null, requiredBase: 1, channel: 'rc', staged: 'ready' });
  assert.deepEqual(await service.checkComponents(() => {}, { now: true }), { ...base, latest: '0.3.0-dev.27', upgradable: true, channel: 'rc', staged: 'ready' });
  assert.deepEqual(JSON.parse((await readFile(join(state, 'argv.jsonl'), 'utf8')).trim().split('\n').at(-1)!), ['check', '--now']);
  // No room on the state volume: not downloaded, and the answer says how much it needs.
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.27', upgradable: true, blocked: null, requiredBase: 1, channel: 'rc',
    space: { needBytes: 900, availableBytes: 100 } });
  assert.deepEqual(await service.checkComponents(() => {}, { now: true }), { ...base, latest: '0.3.0-dev.27', upgradable: true, channel: 'rc',
    space: { needBytes: 900, availableBytes: 100 } });
  await answer({ current: '0.3.0-dev.26', latest: '0.3.0-dev.26', upgradable: false, blocked: null, requiredBase: 1, channel: 'beta', staged: 'ready' });
  assert.deepEqual(await service.checkComponents(() => {}), { ...base, latest: '0.3.0-dev.26', upgradable: false });
});

test('the image layer\'s own description names the settings path the blocked sentence sends the page to', async () => {
  // Since Settings' second round (polyforge#314) there is no 常规 group: the image row is 设置 › 主机 › 此主机 ›「镜像版本」.
  // Only the source is read: a document read here would have to be one of service-test's inputs (verify-items.sh).
  const path = '主机 › 此主机 ›「镜像版本」';
  for (const file of ['../host-image.ts']) {
    const text = await readFile(new URL(file, import.meta.url), 'utf8');
    const named = text.split('\n').filter(line => line.includes('「镜像版本」') && /host-image|image as the page/.test(line));
    assert.ok(named.length > 0, file);
    for (const line of named) {
      assert.ok(line.includes(path), `${file}: ${line.slice(0, 160)}`);
      assert.ok(!line.includes('常规'), `${file}: ${line.slice(0, 160)}`);
    }
  }
});
