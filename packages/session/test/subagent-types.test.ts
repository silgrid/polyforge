// carries: packages/session/src/subagent-types.ts, apps/workstation/service/subagent-settings.ts, apps/workstation/service/station.ts, packages/session/src/adapters/claude-subagents.ts, packages/session/src/pi-extensions/subagents/agent-files.ts
// SA3 on the host: custom subagent types in <data root>/agents/*.md (shared by Pi and Claude Code) — list, create,
// edit (unknown keys kept), rename, delete, validation errors per field; the host default chain they name published for Pi; the
// Claude part compiled into claude-agents.json and passed as `--agents`; the route behind the session login.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import type { Catalog } from '../../contract/src/index.ts';
import { claude } from '../src/adapters/fixtures/claude-adapter.ts';
import { claudeAgentsFile, claudeSubagentArgs, readClaudeSubagents } from '../src/adapters/claude-subagents.ts';
import type { Adapter } from '../src/adapters/types.ts';
import { readConfig } from '../../../apps/workstation/service/config.ts';
import { HttpError } from '../../../apps/workstation/service/http.ts';
import { createStation } from '../../../apps/workstation/service/station.ts';
import { createSubagentSettings } from '../../../apps/workstation/service/subagent-settings.ts';
import { settingsStation } from '../../../apps/workstation/service/test/settings-station.ts';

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
  const service = createSubagentSettings({ state, cwd, pf: station.pf, dataRoot, catalog: async () => catalog, claudeCatalog: async () => claudeCatalog });
  const file = (name: string) => readFile(join(dataRoot, 'agents', `${name}.md`), 'utf8');
  const published = async () => JSON.parse(await readFile(join(dataRoot, 'settings.json'), 'utf8'));
  const compiled = async () => JSON.parse(await readFile(claudeAgentsFile(dataRoot), 'utf8'));
  return { root, state, dataRoot, service, file, published, compiled, station };
}

const reviewer = {
  name: 'reviewer', description: 'Reviews a change', prompt: 'You review code.', model: 'default',
  piTools: ['read', 'grep'], claudeTools: ['Read', 'Grep', 'Glob'],
};

async function refusal(promise: Promise<unknown>): Promise<HttpError> {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof HttpError, String(error));
    return error;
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
  await assert.rejects(readFile(claudeAgentsFile(dataRoot)), { code: 'ENOENT' });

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
  const { state, root } = await fixture(t);
  const service = createSubagentSettings({ state, cwd: root, catalog: async () => null });
  assert.equal((await refusal(service.writeType({ action: 'save', type: reviewer }, noop))).status, 409);
  assert.deepEqual((await service.read(noop)).types.items, []);
});

test('a native Claude start passes the compiled types as --agents; nothing when there are none or subagents are off', { timeout: 20_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagent-types-launch-'));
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
  await copyFile(new URL('../src/adapters/fixtures/claude.mjs', import.meta.url), executable);
  await chmod(executable, 0o700);
  const dataRoot = join(root, 'home', '.pi', 'agent', 'polyforge');
  const launches = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
    .map(line => JSON.parse(line)).filter(row => row.kind === 'launch');
  async function agentsArg(): Promise<string | undefined> {
    const before = (await launches()).length;
    const { promise: exit, resolve: onExit } = Promise.withResolvers<Error | undefined>();
    const runtime = await claude.start({ id: randomUUID(), cwd, stateDir, access: undefined, onEvent: noop, onExit });
    const deadline = Date.now() + 5000;
    while ((await launches()).length === before && Date.now() < deadline) await pause(10);
    runtime.close();
    assert.equal(await exit, undefined);
    const args = (await launches()).at(-1)!.args as string[];
    return args.includes('--agents') ? args[args.indexOf('--agents') + 1] : undefined;
  }
  assert.equal(await agentsArg(), undefined);
  await mkdir(dataRoot, { recursive: true });
  await writeFile(claudeAgentsFile(dataRoot), '{"reviewer":{"description":"d","prompt":"p","tools":["Read"]}}\n');
  assert.equal(await agentsArg(), claudeAgentsFile(dataRoot));
  assert.deepEqual(readClaudeSubagents(dataRoot), { enabled: true, limit: null, model: null, agents: claudeAgentsFile(dataRoot) });
  assert.deepEqual(claudeSubagentArgs({ enabled: true, limit: 2, model: null, agents: '/x.json' }),
    ['--settings', '{"env":{"CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH":"1","CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS":"2"}}', '--agents', '/x.json']);
  assert.deepEqual(claudeSubagentArgs({ enabled: false, limit: null, model: null, agents: '/x.json' }), ['--disallowedTools=Agent,Workflow']);
});

test('the station serves POST /api/settings/subagents/types behind the session login; the list is in GET /api/settings/subagents', async t => {
  const root = await mkdtemp(join(tmpdir(), 'station-subagent-types-route-'));
  const state = join(root, 'state');
  const workspace = join(root, 'workspace');
  await Promise.all([mkdir(state), mkdir(workspace)]);
  const pf = join(root, 'pf');
  const pfStation = settingsStation(workspace, join(root, 'config'));
  const home = process.env.HOME;
  process.env.HOME = join(root, 'home');
  const pi: Adapter = { start: async () => assert.fail('no session starts'), available: async () => true, catalog: async () => catalog };
  const station = createStation({ ...readConfig({ PF_STATION_PASSWORD: 'fixture only', PF_STATION_ORIGIN: 'https://station.test',
    PF_STATION_STATE: state, PF_STATION_WORKSPACE: workspace, PF_STATION_PF: pf }), pfCalls: pfStation.pf }, { pi, claude });
  t.after(async () => {
    await station.close();
    if (home === undefined) delete process.env.HOME;
    else process.env.HOME = home;
    await rm(root, { recursive: true, force: true });
  });
  station.server.listen(0, '127.0.0.1');
  await once(station.server, 'listening');
  let cookie: string | undefined;
  const send = (path: string, input?: unknown, method?: string) => new Promise<{ status: number; value: Record<string, any> }>((resolve, reject) => {
    const body = input === undefined ? undefined : JSON.stringify(input);
    const req = request({ hostname: '127.0.0.1', port: (station.server.address() as AddressInfo).port, path, method: method ?? (body === undefined ? 'GET' : 'POST'),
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
  assert.equal((await send('/api/settings/subagents/types', { action: 'save', type: reviewer })).status, 401);
  assert.equal((await send('/api/web-auth', { password: 'fixture only' })).status, 200);
  const saved = await send('/api/settings/subagents/types', { action: 'save', type: { ...reviewer, model: 'inherit' } });
  assert.equal(saved.status, 200, JSON.stringify(saved.value));
  assert.equal(saved.value.saved, 'reviewer');
  assert.match(await readFile(join(root, 'home', '.pi', 'agent', 'polyforge', 'agents', 'reviewer.md'), 'utf8'), /^---\nname: reviewer\n/);
  const read = await send('/api/settings/subagents');
  assert.deepEqual(read.value.types.items.map((item: { name: string }) => item.name), ['reviewer']);
  const bad = await send('/api/settings/subagents/types', { action: 'save', type: { ...reviewer, name: 'Bad' } });
  assert.equal(bad.status, 400);
  assert.match(bad.value.fields.name, /只能用小写字母/);
  assert.equal((await send('/api/settings/subagents/types')).status, 405);
  assert.equal((await send('/api/settings/subagents/types?x=1', { action: 'delete', name: 'reviewer' })).status, 400);
  assert.equal((await send('/api/settings/subagents/types', { action: 'delete', name: 'reviewer' })).status, 200);
});
