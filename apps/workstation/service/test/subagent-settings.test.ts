// carries: apps/workstation/service/subagent-settings.ts, apps/workstation/service/station.ts, apps/workstation/service/pi-extensions.ts, apps/workstation/service/pi-extensions/subagents/settings.ts
// 设置 → Harness → 子代理 on the host: per-harness persistence in the state directory, Pi's effective values published to
// the extensions' data root, the tier resolution and its fallback, the route, and a native start without the subagents
// extension when it is turned off. pf is the settings fixture (test/fixtures/pf-settings.mjs); no Pi needed.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { claude } from '../adapters/fixtures/claude-adapter.ts';
import { readConfig } from '../config.ts';
import type { Adapter } from '../adapters/types.ts';
import type { Catalog } from '../harness-options.ts';
import { createPiExtensions } from '../pi-extensions.ts';
import { createSubagentSettings, resolvePiModel } from '../subagent-settings.ts';
import { createStation } from '../station.ts';
import { fixturePf, offlinePf } from './pf-fixture.ts';
import type { Pf } from '../pf-run.ts';

const noop = () => {};
// The settings fixture pf reads its CLI config under XDG_CONFIG_HOME (as pf-run.ts passes it on).
const configHome = await mkdtemp(join(tmpdir(), 'station-subagents-config-'));
process.env.XDG_CONFIG_HOME ??= configHome;
after(() => rm(configHome, { recursive: true, force: true }));
const catalog: Catalog = { models: [
  { id: 'swift', name: 'Fast Model', provider: 'fixture' },
  { id: 'team-chat', name: 'Team Chat', provider: 'polyforge-12345678-1234-4234-8234-123456789abc', providerName: '团队网关' },
] };

async function fixture(t: { after(fn: () => unknown): void }) {
  const root = await mkdtemp(join(tmpdir(), 'station-subagents-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, 'state');
  const cwd = join(root, 'pf-cwd');
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  await Promise.all([mkdir(state), mkdir(cwd)]);
  const pf = join(root, 'pf');
  await copyFile(new URL('./fixtures/pf-settings.mjs', import.meta.url), pf);
  await chmod(pf, 0o700);
  let catalogReads = 0;
  const create = (options: { dataRoot?: string | null; pf?: Pf; models?: Catalog | null } = {}) => createSubagentSettings({
    state, cwd, pf: options.pf ?? fixturePf(pf), dataRoot: options.dataRoot === null ? undefined : options.dataRoot ?? dataRoot,
    catalog: async () => { catalogReads++; return options.models === undefined ? catalog : options.models; },
  });
  const tiers = (value: Record<string, string[]>) => writeFile(join(cwd, 'fake-state.json'), JSON.stringify({ limit: 2, tiers: value }));
  const published = async () => JSON.parse(await readFile(join(dataRoot, 'settings.json'), 'utf8'));
  const saved = async () => JSON.parse(await readFile(join(state, 'subagent-settings.json'), 'utf8'));
  return { root, state, cwd, dataRoot, create, tiers, published, saved, catalogReads: () => catalogReads };
}

test('Pi defaults: on, 20, following the parent; nothing is written under HOME until something is saved', async t => {
  const { create, dataRoot, catalogReads } = await fixture(t);
  const service = create();
  await service.refresh();
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
  const snapshot = await service.read(noop);
  assert.deepEqual(snapshot.harnesses.pi, {
    enabled: true, limit: { value: 20, min: 1, max: 32, default: 20 },
    model: { value: 'parent', effective: { kind: 'parent' }, options: [
      { value: 'parent', label: '跟随父会话' }, { value: 'tier:default', label: '能力档 default（未配置）' },
      { value: 'tier:strong', label: '能力档 strong' }] },
  });
  assert.equal('issue' in snapshot, false);
  // Following the parent needs no catalog (a catalog read starts a Pi probe).
  assert.equal(catalogReads(), 0);
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
});

test('each save is kept per harness in the state directory and published to the data root before it is reported', async t => {
  const { create, published, saved, state } = await fixture(t);
  const service = create();
  const limit = await service.write({ harness: 'pi', field: 'limit', value: '3' }, noop);
  assert.deepEqual(limit.saved, { harness: 'pi', field: 'limit', value: '3' });
  assert.equal(limit.harnesses.pi.limit.value, 3);
  assert.deepEqual(await published(), { subagents: { enabled: true, limit: 3, model: null } });
  await service.write({ harness: 'pi', field: 'enabled', value: 'false' }, noop);
  assert.deepEqual(await published(), { subagents: { enabled: false, limit: 3, model: null } });
  assert.deepEqual(await saved(), { pi: { limit: 3, enabled: false } });
  // A key this version does not know (a newer version's, a later harness section) is kept.
  await writeFile(join(state, 'subagent-settings.json'), JSON.stringify({ pi: { limit: 3, enabled: false, future: 1 }, claude: { x: true }, other: 2 }));
  await service.write({ harness: 'pi', field: 'enabled', value: 'true' }, noop);
  assert.deepEqual(await saved(), { pi: { limit: 3, enabled: true, future: 1 }, claude: { x: true }, other: 2 });
  // Refused: out of bounds, not a field of that harness, malformed.
  for (const input of [
    { harness: 'pi', field: 'limit', value: '0' }, { harness: 'pi', field: 'limit', value: '33' }, { harness: 'pi', field: 'limit', value: '2.5' },
    { harness: 'pi', field: 'enabled', value: 'yes' }, { harness: 'pi', field: 'model', value: 'tier:Bad' },
    { harness: 'pi', field: 'model', value: 'fixture/swift' }, { harness: 'claude', field: 'limit', value: '33' },
    { harness: 'pi', field: 'nope', value: '1' }, { harness: 'pi', field: 'limit', value: 3 }, { harness: 'pi', field: 'limit' },
  ]) await assert.rejects(service.write(input, noop), { status: 400 }, JSON.stringify(input));
  // A file that is not an object is moved aside by the next save.
  await writeFile(join(state, 'subagent-settings.json'), '{"pi":');
  assert.equal((await service.read(noop)).harnesses.pi.limit.value, 20);
  await service.write({ harness: 'pi', field: 'limit', value: '5' }, noop);
  assert.ok((await readdir(state)).some(name => name.startsWith('subagent-settings.json.damaged-')));
  assert.deepEqual(await saved(), { pi: { limit: 5 } });
});

test('a tier resolves to its first Pi model the catalog lists; an unusable tier falls back to the parent model and says why', async t => {
  const { create, tiers, published } = await fixture(t);
  const service = create();
  const strong = await service.write({ harness: 'pi', field: 'model', value: 'tier:strong' }, noop);
  assert.deepEqual(strong.harnesses.pi.model.effective, { kind: 'tier', tier: 'strong', model: 'fixture/swift', label: 'Fast Model · fixture', thinking: 'high' });
  assert.deepEqual((await published()).subagents.model, { model: 'fixture/swift', thinking: 'high', tier: 'strong' });
  // The tier changes (设置 → 能力档): a refresh republishes; a managed connection is named, never its key.
  await tiers({ strong: ['claude:opus', 'pi:gone/model', 'pi:polyforge-12345678-1234-4234-8234-123456789abc/team-chat'] });
  await service.refresh();
  assert.deepEqual((await published()).subagents.model, { model: 'polyforge-12345678-1234-4234-8234-123456789abc/team-chat', tier: 'strong' });
  assert.equal(((await service.read(noop)).harnesses.pi.model.effective as any).label, 'Team Chat · 团队网关');
  // Unconfigured (the conventional default tier may be chosen before it has models), no Pi model, none listed.
  const unconfigured = await service.write({ harness: 'pi', field: 'model', value: 'tier:default' }, noop);
  assert.deepEqual(unconfigured.harnesses.pi.model.effective, { kind: 'fallback', tier: 'default', reason: '能力档 default 未配置，子代理沿用父会话的模型。' });
  assert.equal((await published()).subagents.model, null);
  await tiers({ strong: ['claude:opus'] });
  await service.write({ harness: 'pi', field: 'model', value: 'tier:strong' }, noop);
  assert.match(((await service.read(noop)).harnesses.pi.model.effective as any).reason, /能力档 strong 没有 Pi 模型/);
  await tiers({ strong: ['pi:gone/model'] });
  assert.match(((await service.read(noop)).harnesses.pi.model.effective as any).reason, /都不在 Pi 的模型目录里/);
  assert.equal((await published()).subagents.model, null);
  // A tier the host does not have is refused.
  await assert.rejects(service.write({ harness: 'pi', field: 'model', value: 'tier:missing' }, noop), { status: 409 });
  // Without a readable pf (no engine runs): the tiers cannot be listed, the choice falls back.
  const noPf = create({ pf: offlinePf() });
  const read = await noPf.read(noop);
  assert.equal(read.harnesses.pi.model.tiersIssue, '无法读取能力档。');
  assert.match((read.harnesses.pi.model.effective as any).reason, /无法读取能力档/);
  // Back to the parent.
  await service.write({ harness: 'pi', field: 'model', value: 'parent' }, noop);
  assert.deepEqual((await published()).subagents, { enabled: true, limit: 20, model: null });
});

test('resolution without a catalog takes the first Pi candidate; candidates are split as pf does', () => {
  const tiers = new Map([['cheap', ['codex:x', 'pi:prov/qwen3:32b', 'pi:prov/b:low']], ['bare', ['pi:swift:xhigh']]]);
  assert.deepEqual(resolvePiModel('tier:cheap', tiers, null), { kind: 'tier', tier: 'cheap', model: 'prov/qwen3:32b', label: 'prov/qwen3:32b' });
  assert.deepEqual(resolvePiModel('tier:bare', tiers, catalog), { kind: 'tier', tier: 'bare', model: 'swift', label: 'Fast Model · fixture', thinking: 'xhigh' });
  assert.deepEqual(resolvePiModel('parent', tiers, catalog), { kind: 'parent' });
});

test('without a data root (an outdated app or image) nothing is published and changes are refused; a failed publish fails the save', async t => {
  const { create, dataRoot, saved, state } = await fixture(t);
  const offHome = create({ dataRoot: null });
  assert.match((await offHome.read(noop)).issue ?? '', /当前主机版本不支持修改子代理设置/);
  await assert.rejects(offHome.write({ harness: 'pi', field: 'limit', value: '3' }, noop), { status: 409 });
  await assert.rejects(readdir(dataRoot), { code: 'ENOENT' });
  await mkdir(join(dataRoot, 'settings.json'), { recursive: true });
  await assert.rejects(create().write({ harness: 'pi', field: 'limit', value: '3' }, noop), { status: 503 });
  await assert.rejects(saved(), { code: 'ENOENT' });
  assert.deepEqual(await readdir(state), []);
});

test('a native Pi start leaves the subagents extension out while it is turned off; the self-check is unchanged', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagents-launch-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  // A stand-in Pi that passes the self-check: both handshakes (session-rules sends none), then the get_state answer.
  const extensions = join(root, 'pi-extensions');
  for (const id of ['bg-tasks', 'subagents', 'session-rules']) {
    await mkdir(join(extensions, id), { recursive: true });
    await writeFile(join(extensions, id, 'index.ts'), '');
  }
  const pi = join(root, 'pi');
  await writeFile(pi, `#!/usr/bin/env node
const hello = (id, tools) => console.log(JSON.stringify({ type: 'extension_ui_request', method: 'notify', message: JSON.stringify({ polyforgeExtension: id, protocol: 2, version: '2.0.0', tools }) }));
hello('bg-tasks', ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
hello('subagents', ['Agent', 'steer_subagent', 'get_subagent_result']);
process.stdin.once('data', () => { console.log(JSON.stringify({ type: 'response', id: 'polyforge-extension-check' })); process.stdin.on('end', () => process.exit(0)); });
`);
  await chmod(pi, 0o700);
  let off: string[] = [];
  const service = createPiExtensions({ root: extensions, disabled: () => off });
  const all = await service.launch(pi);
  assert.deepEqual(all?.tools, ['bg_run', 'bg_status', 'bg_output', 'bg_stop', 'Agent', 'steer_subagent', 'get_subagent_result']);
  assert.equal(all?.args.length, 6);
  off = ['subagents'];
  const without = await service.launch(pi);
  assert.deepEqual(without?.tools, ['bg_run', 'bg_status', 'bg_output', 'bg_stop']);
  assert.deepEqual(without?.args, [...all!.args.slice(0, 2), ...all!.args.slice(4)]);
  assert.match(without!.args[1], /\/bg-tasks\/index\.ts$/);
  assert.match(without!.args[3], /\/session-rules\/index\.ts$/);
  assert.deepEqual(await service.status(pi), { state: 'enabled' });
});

test('the station serves /api/settings/subagents behind the session login', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagents-route-'));
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(state), mkdir(workspace)]);
  const pf = join(root, 'pf');
  await copyFile(new URL('./fixtures/pf-settings.mjs', import.meta.url), pf);
  await chmod(pf, 0o700);
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  const pi: Adapter = { start: async () => assert.fail('no session starts'), available: async () => true, catalog: async () => catalog };
  const station = createStation({ ...readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: 'https://station.test',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: pf }), pfCalls: fixturePf(pf) }, { pi, claude });
  t.after(async () => {
    await station.close();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  let cookie: string | undefined;
  const send = (path: string, input?: unknown) => new Promise<{ status: number; value: Record<string, any> }>((resolve, reject) => {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const req = request({ hostname: '127.0.0.1', port: (station.server.address() as AddressInfo).port, path, method: body === undefined ? 'GET' : 'POST',
      headers: { host: 'station.test', origin: 'https://station.test', ...(cookie ? { cookie } : {}),
        ...(body ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } : {}) } }, res => {
      let data = '';
      cookie = res.headers['set-cookie']?.[0].split(';')[0] ?? cookie;
      res.setEncoding('utf8').on('data', chunk => { data += chunk; });
      res.on('end', () => { try { resolve({ status: res.statusCode!, value: JSON.parse(data) }); } catch (error) { reject(error); } });
    });
    req.on('error', reject);
    req.end(body);
  });
  assert.equal((await send('/api/settings/subagents')).status, 401);
  assert.equal((await send('/api/web-auth', { password: 'fixture only' })).status, 200);
  const read = await send('/api/settings/subagents');
  assert.equal(read.status, 200);
  assert.equal(read.value.harnesses.pi.limit.value, 20);
  const write = await send('/api/settings/subagents', { harness: 'pi', field: 'model', value: 'tier:strong' });
  assert.equal(write.status, 200, JSON.stringify(write.value));
  assert.equal(write.value.harnesses.pi.model.effective.model, 'fixture/swift');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'home', '.pi', 'agent', 'polyforge', 'settings.json'), 'utf8')).subagents.model,
    { model: 'fixture/swift', thinking: 'high', tier: 'strong' });
  assert.equal((await send('/api/settings/subagents?x=1')).status, 400);
  assert.equal((await send('/api/settings/subagents', { harness: 'pi', field: 'limit', value: '99' })).status, 400);
});
