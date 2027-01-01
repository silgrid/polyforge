// carries: apps/station/*.ts packages/ui/src/kit/requests/page-transport.ts, packages/ui/src/kit/requests/page-client.ts packages/contract/src/wire/client/wire.ts
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fsSync, { constants, existsSync } from 'node:fs';
import fs, { appendFile, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { syncBuiltinESMExports } from 'node:module';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { gunzipSync } from 'node:zlib';
import { agentEvent, sse, TurnRefused, WriteRefused } from '@polyforge/contract';
import type { AgentChange, AgentVersions } from '@polyforge/contract';
import { PageTransport } from '@polyforge/ui/kit/requests';
import {
  AGENT_DRAFT_RULES, SKILL_DRAFT_RULES,
  allowAll, presets, sameAccess, DeliveryRefused, SessionStore, type Access, type Adapter, type RuntimeInput,
} from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { createStation } from '../src/station.ts';
import { maxUploadBytes } from '@polyforge/files';
import { workspacePlaceId } from '@polyforge/workspace';
import { versionJSON } from '@polyforge/host';
import { settingsStation } from './settings/settings-station.ts';
import { fakeStation } from './station-fake.ts';
import { configFile } from '@polyforge/settings';
import { forgetFolder, registeredFolders } from './fixtures/workspaces.ts';
import { saveAgent } from '../../../test/fixtures/agents.ts';

const password = 'fixture only';
const origin = 'https://station.test';
const maintenanceOrigin = 'http://127.0.0.1:30143';
const maintenancePath = '/api/workstation/maintenance';
const authorization = { address: origin, auth: 'cookie' as const, password };

type Event = Record<string, unknown>;

async function jsonOf(response: Response): Promise<Record<string, any>> {
  const value: unknown = await response.json();
  assert.ok(typeof value === 'object' && value !== null && !Array.isArray(value), `Expected a JSON object: ${JSON.stringify(value)}`);
  return value;
}

const headerSets = (...sets: Record<string, string>[]) => sets;

function fakeAdapter({ available = true, onStart, isNativeBusy, exitOnClose = false, backgroundWork }: {
  available?: boolean; onStart?: () => Promise<void>; isNativeBusy?: () => boolean;
  backgroundWork?: () => boolean;
  exitOnClose?: boolean;
} = {}) {
  const calls = { starts: [] as RuntimeInput[], prompts: [] as string[], closes: 0, aborts: 0, answers: [] as unknown[], delivered: [] as string[] };
  const adapter: Adapter = {
    available: async () => available,
    async start(input) {
      calls.starts.push(input);
      await onStart?.();
      const emit = (event: Event) => input.onEvent(event);
      const message = (role: string, content: unknown) => emit({ type: 'message_end', message: { role, content } });
      return {
        options: isNativeBusy && (() => ({ busy: isNativeBusy() })),
        ...(backgroundWork && { permissionsBusy: backgroundWork }),
        async prompt(text, images = []) {
          calls.prompts.push(text);
          emit({ type: 'agent_start' });
          message('user', images.length ? [...(text ? [{ type: 'text', text }] : []), ...images.map(image => input.saveImage?.(image) ?? { type: 'image' })] : text);
          if (text === 'hold') return;
          if (text === 'ask') {
            emit({ type: 'extension_ui_request', id: 'native-again', method: 'confirm', title: 'Continue?', message: 'Proceed?' });
            return;
          }
          emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
          emit({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '收到' } });
          message('assistant', [{ type: 'thinking', thinking: 'hidden' }, { type: 'text', text: '收到' }, { type: 'image', data: 'not-in-projection' }]);
          emit({ type: 'agent_settled' });
        },
        async deliver(text) {
          calls.delivered.push(text);
          if (text === 'self-started') throw new DeliveryRefused('claude-self-started', 'Claude started this turn by itself; it takes no message until it ends.');
        },
        async abort() { calls.aborts++; emit({ type: 'agent_settled', aborted: true }); },
        async answer(id, value) {
          calls.answers.push([id, value]);
          emit({ type: 'extension_ui_closed', id });
          emit({ type: 'prompt_done' });
        },
        close() {
          calls.closes++;
          if (exitOnClose) setImmediate(() => input.onExit());
        },
      };
    },
  };
  return { adapter, calls };
}

const teardowns = new WeakMap<TestContext, (() => unknown)[]>();

async function setup(t: TestContext) {
  const root = await mkdtemp(join(await fs.realpath(tmpdir()), 'pf-station-test-'));
  const cleanups: (() => unknown)[] = [];
  teardowns.set(t, cleanups);
  t.after(async () => {
    const errors: unknown[] = [];
    try {
      for (const cleanup of cleanups.reverse()) {
        try { await cleanup(); } catch (error) { errors.push(error); }
      }
    } finally {
      await rm(root, { recursive: true, force: true }).catch(error => { errors.push(error); });
    }
    if (errors.length) throw errors[0];
  });
  const workspace = join(root, 'work');
  const web = join(root, 'web');
  const state = join(root, 'state');
  await mkdir(workspace);
  await mkdir(web);
  await writeFile(join(web, 'index.html'), '<!doctype html><title>fixture</title>');
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: origin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_WEB: web, PF_STATION_PF: join(root, 'absent-pf') });
  config.factoryWorkflows = join(import.meta.dirname, '../../../workflows');
  config.pfCalls = await registeredFolders(state, [join(workspace, 'project')]);
  return { root, workspace, state, web, config };
}

async function serve(t: TestContext, config: ReturnType<typeof readConfig>, adapter: Adapter, claude = adapter, antigravity?: Adapter, codex?: Adapter) {
  const cleanups = teardowns.get(t)!;
  const station = createStation({ config, adapters: { pi: adapter, claude, ...(antigravity && { antigravity }), ...(codex && { codex }) } });
  station.server.listen(0, '127.0.0.1');
  cleanups.push(() => station.close());
  await once(station.server, 'listening');
  const target = (station.server.address() as AddressInfo).port;
  const seen: { host?: string; origin?: string }[] = [];
  const proxy = createServer((incoming, outgoing) => {
    seen.push({ host: incoming.headers.host, origin: incoming.headers.origin });
    const upstream = request({ hostname: '127.0.0.1', port: target, path: incoming.url, method: incoming.method, headers: incoming.headers }, response => {
      outgoing.writeHead(response.statusCode ?? 502, response.headers);
      response.pipe(outgoing);
    });
    outgoing.on('close', () => upstream.destroy());
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  cleanups.push(() => { proxy.close(); proxy.closeAllConnections(); });
  const address = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
  const stationOrigin = config.origin.origin;
  const fetchImpl: typeof fetch = (url, options) => new Promise((resolve, reject) => {
    const headers = new Headers(options?.headers);
    if (!headers.has('host')) headers.set('host', config.origin.host);
    const target = String(url).replace(stationOrigin, address);
    const req = request(target, { method: options?.method, headers: Object.fromEntries(headers), signal: options?.signal ?? undefined }, res => {
      const responseHeaders = new Headers();
      for (let i = 0; i < res.rawHeaders.length; i += 2) responseHeaders.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
      const body = options?.method === 'HEAD' || res.statusCode === 304 ? null : Readable.toWeb(res) as ReadableStream<Uint8Array>;
      resolve(new Response(body, { status: res.statusCode, headers: responseHeaders }));
    });
    req.on('error', reject);
    req.end(options?.body);
  });
  const api = new PageTransport(stationOrigin, false, fetchImpl);
  cleanups.push(() => api.close());
  const raw = (url: string, options?: RequestInit) => fetchImpl(stationOrigin + url, options);
  return { api, raw, seen, server: station.server, close: station.close };
}

async function eventually<T>(read: () => Promise<T>, done: (value: T) => boolean, timeout = 20_000): Promise<T> {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) assert.fail(`Condition not met: ${JSON.stringify(value)}`);
    await delay(20);
  }
}

async function pageStream(raw: Awaited<ReturnType<typeof serve>>['raw'], cookie: string) {
  const controller = new AbortController();
  const response = await raw('/api/stream', { headers: { cookie }, signal: controller.signal });
  assert.equal(response.status, 200);
  const frames = sse(response.body!);
  const { id } = (await frames.next()).value as Event;
  const post = (action: string, body: unknown) => raw(`/api/stream/${id}/${action}`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { id: id as string, frames, post, close: () => controller.abort() };
}

async function watch(api: PageTransport, id: string) {
  const controller = new AbortController();
  const stream = sse(await api.openStream(controller.signal));
  const first = await stream.next();
  assert.equal((first.value as Event).type, 'stream');
  await api.streamCommand((first.value as Event).id as string, 'watch', { channel: 'station-test', session: id });
  const next = async (): Promise<Event> => {
    const item = await stream.next();
    assert.equal(item.done, false);
    const frame = item.value as Event;
    if (frame.type === 'heartbeat') return next();
    assert.equal(frame.channel, 'station-test');
    return frame.event as Event;
  };
  const until = async (type: string) => {
    for (let i = 0; i < 12; i++) {
      const event = await next();
      if (event.type === type) return event;
    }
    assert.fail(`Missing SSE ${type}`);
  };
  const close = async () => { await stream.return(undefined); controller.abort(); };
  return { next, until, close };
}

async function login(raw: Awaited<ReturnType<typeof serve>>['raw'], headers = {}) {
  return raw('/api/web-auth', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ password }),
  });
}

async function stationCookie(raw: Awaited<ReturnType<typeof serve>>['raw']) {
  return (await login(raw)).headers.get('set-cookie')!.split(';', 1)[0];
}

function maintenance(raw: Awaited<ReturnType<typeof serve>>['raw'], cookie: string, action = 'enter', overrides?: Record<string, string>) {
  return raw(maintenancePath, { method: 'POST', body: JSON.stringify({ action }), headers: {
    cookie, origin: maintenanceOrigin, 'content-type': 'application/json', ...overrides,
  } });
}

async function expectMaintenance(response: Response, held: boolean) {
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { maintenance: held });
}

function postAgent(raw: Awaited<ReturnType<typeof serve>>['raw'], id: string, cookie: string, input: Event) {
  return raw(`/api/agent/${id}`, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
}

function resume(raw: Awaited<ReturnType<typeof serve>>['raw'], id: string, cookie = '') {
  return postAgent(raw, id, cookie, { type: 'resume' });
}

function fork(raw: Awaited<ReturnType<typeof serve>>['raw'], id: string, cookie: string, entryId: unknown) {
  return postAgent(raw, id, cookie, { type: 'fork', entryId });
}

function edit(raw: Awaited<ReturnType<typeof serve>>['raw'], id: string, cookie: string, editOf: unknown, message = '改过的问题') {
  return postAgent(raw, id, cookie, { type: 'prompt', message, editOf });
}

async function seedHistory(state: string, id: string, rows: [string, unknown[]][]) {
  const ids = rows.map((_, index) => `row-${index}`);
  await writeFile(join(state, 'sessions', id, 'history.jsonl'),
    rows.map(([role, content], index) => `${JSON.stringify({ id: ids[index], message: { role, content } })}\n`).join(''), { mode: 0o600 });
  return ids;
}

const text = (value: string) => [{ type: 'text', text: value }];
const busy = (error: unknown) => error instanceof WriteRefused && error.message === '会话正在处理另一条命令，请稍后再试。';
const claudeRows: [string, unknown[]][] = [
  ['user', text('第一问\n原样')], ['assistant', text('第一答')], ['user', [{ type: 'image' }]], ['assistant', text('已查看')],
  ['user', text('branch here')],
];

async function seedClaude(t: TestContext, root: string, id: string, cwd: string) {
  const configDir = join(root, 'home', '.claude');
  const old = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(() => {
    if (old === undefined) delete process.env.HOME;
    else process.env.HOME = old;
  });
  const project = join(configDir, 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  const transcript = (await readFile(new URL('../../../packages/session/src/adapters/fixtures/claude-fork.jsonl', import.meta.url), 'utf8'))
    .replaceAll('@SESSION@', id).replaceAll('@CWD@', cwd);
  await writeFile(join(project, `${id}.jsonl`), transcript);
  return { project, transcript };
}

const claudeEntry = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

test('session permissions take a point or null, word each preset for the harness, and keep the requested point apart from the active one', { timeout: 10_000 }, async t => {
  const { config, state, workspace, root } = await setup(t);
  const cwd = join(workspace, 'project');
  await mkdir(cwd);
  const pi = fakeAdapter();
  const claude = fakeAdapter();
  const start = claude.adapter.start;
  claude.adapter.accessCapability = async () => ({ refusal: access => access.network === 'off' ? '此环境不提供断网。' : undefined });
  claude.adapter.start = async (input) => ({ ...await start(input), access: () => input.access ?? allowAll });
  const { api, raw, close } = await serve(t, config, pi.adapter, claude.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', cwd);
  const { id: piId } = await api.create('pi', cwd);
  const path = (id: string) => `/api/sessions/${id}/permissions`;
  const get = (raw: Awaited<ReturnType<typeof serve>>['raw'], id: string, cookie: string) => raw(path(id), { headers: { cookie } });
  const post = (id: string, input: Event, originHeader = origin) => raw(path(id), {
    method: 'POST', headers: { cookie, origin: originHeader, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const startable = (snapshot: Record<string, any>) => (snapshot.presets as { id: string; available: boolean }[]).filter(row => row.available).map(row => row.id);

  assert.equal((await raw(path(id))).status, 401);
  assert.equal((await get(raw, 'missing', cookie)).status, 404);
  assert.equal((await post(id, { access: presets.ask }, 'https://other.test')).status, 403);
  assert.equal((await post(id, { profile: 'confirm' })).status, 400);
  assert.equal((await post(id, { access: { ...presets.ask, autonomy: 'auto' } })).status, 400);
  assert.equal((await post(id, { access: { ...presets.ask, enforce: 'soft' } })).status, 400);
  assert.equal((await post(id, { access: presets.ask, active: true })).status, 400);
  const initial = await jsonOf(await get(raw, id, cookie));
  assert.deepEqual(startable(initial), ['allow-all', 'ask', 'guard', 'look']);
  assert.equal(initial.requested.id, 'allow-all');
  assert.equal(initial.active, null);
  assert.equal(initial.reason, undefined);
  assert.match(initial.presets[1].description, /按 Claude 原生规则/);
  const refused = await post(id, { access: { ...presets.guard, network: 'off' } });
  assert.equal(refused.status, 409);
  assert.equal((await jsonOf(refused)).reason, '此环境不提供断网。');
  const piState = await jsonOf(await get(raw, piId, cookie));
  assert.deepEqual(startable(piState), ['allow-all']);
  assert.equal(piState.presets[1].reason, '运行时未报告可选的权限。');
  assert.equal((await post(piId, { access: presets.ask })).status, 409);
  assert.equal(pi.calls.starts.length, 0);
  assert.equal(claude.calls.starts.length, 0);

  const meta = join(state, 'sessions', id, 'meta.json');
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).access, undefined);
  const response = await post(id, { access: presets.ask });
  assert.equal(response.status, 200);
  const pending = await jsonOf(response);
  assert.equal(pending.requested.id, 'ask');
  assert.equal(pending.active, null);
  assert.match(pending.reason, /下次启动/);
  assert.equal(claude.calls.starts.length, 0);
  assert.deepEqual(JSON.parse(await readFile(meta, 'utf8')).access, presets.ask);
  await close();

  const restarted = await serve(t, config, pi.adapter, claude.adapter);
  const newCookie = await stationCookie(restarted.raw);
  assert.deepEqual(await (await get(restarted.raw, id, newCookie)).json(), pending);
  assert.equal((await resume(restarted.raw, id, newCookie)).status, 200);
  assert.deepEqual(claude.calls.starts[0].access, presets.ask);
  const running = await (await get(restarted.raw, id, newCookie)).json();
  assert.deepEqual(running, { ...initial, requested: pending.requested, active: pending.requested });
  assert.equal((await resume(restarted.raw, id, newCookie)).status, 200);
  assert.equal(claude.calls.starts.length, 1);
  claude.calls.starts[0].onExit();
  assert.deepEqual(await (await get(restarted.raw, id, newCookie)).json(), pending);
  const cleared = await jsonOf(await restarted.raw(path(id), { method: 'POST', headers: {
    cookie: newCookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ access: null }) }));
  assert.equal(cleared.requested.id, 'allow-all');
  assert.equal(JSON.parse(await readFile(meta, 'utf8')).access, undefined);
  await rename(cwd, join(root, 'outside'));
  await symlink(join(root, 'outside'), cwd);
  assert.equal((await get(restarted.raw, id, newCookie)).status, 403);
  assert.equal((await restarted.raw(path(id), { method: 'POST', headers: {
    cookie: newCookie, 'content-type': 'application/json',
  }, body: JSON.stringify({ access: presets.ask }) })).status, 403);
  assert.equal(claude.calls.starts.length, 1);
});

test('an idle runtime that needs a restart releases its old permission profile before resuming', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const pi = fakeAdapter();
  const start = pi.adapter.start;
  let ready = true;
  pi.adapter.accessCapability = async (cwd, _requested, stateDir) => {
    assert.equal(cwd, workspace);
    assert.ok(stateDir?.endsWith('/runtime'));
    return { refusal: access => sameAccess(access, allowAll) ? undefined : !ready ? 'No compatible model'
      : access.autonomy === 'ask' ? 'Not here' : undefined };
  };
  pi.adapter.start = async input => ({ ...await start(input), access: () => input.access });
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const path = `/api/sessions/${id}/permissions`;
  const get = () => raw(path, { headers: { cookie } });
  const set = (access: Access | null) => raw(path, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ access }),
  });
  const readOnly: Access = { ...allowAll, files: 'read-only', deny: ['push'] };
  assert.equal((await set(presets.guard)).status, 200);
  assert.equal((await resume(raw, id, cookie)).status, 200);
  assert.equal((await jsonOf(await get())).active.id, 'guard');
  ready = false;
  const refused = await set(readOnly);
  assert.equal(refused.status, 409);
  const failedCheck = await jsonOf(refused);
  assert.match(failedCheck.reason, /No compatible model/);
  assert.equal(failedCheck.requested.id, 'guard');
  assert.equal(failedCheck.active.id, 'guard');
  assert.equal(pi.calls.closes, 0);
  ready = true;
  const next = await set(readOnly);
  assert.equal(next.status, 200);
  const pending = await jsonOf(next);
  assert.deepEqual([pending.requested.id, pending.requested.access], ['custom', readOnly]);
  assert.equal(pending.active, null);
  assert.equal(pi.calls.closes, 1);
  assert.equal((await resume(raw, id, cookie)).status, 409);
  assert.equal(pi.calls.starts.length, 1);
  pi.calls.starts[0].onExit();
  assert.equal((await resume(raw, id, cookie)).status, 200);
  assert.deepEqual(pi.calls.starts[1].access, readOnly);
  assert.equal((await jsonOf(await get())).active.id, 'custom');
  ready = false;
  const clear = await set(null);
  assert.equal(clear.status, 200);
  assert.equal((await jsonOf(clear)).requested.id, 'allow-all');
  assert.equal(pi.calls.closes, 2);
  pi.calls.starts[1].onExit();
  assert.equal((await resume(raw, id, cookie)).status, 200);
  assert.equal(pi.calls.starts[2].access, undefined);
});

test('a permission change waits while the session runs, its native background tasks included, then restarts the runtime', { timeout: 10_000 }, async t => {
  const { config, workspace, state } = await setup(t);
  let nativeBusy = false;
  let tasksRunning = false;
  const claude = fakeAdapter({ isNativeBusy: () => nativeBusy });
  const originalStart = claude.adapter.start;
  claude.adapter.accessCapability = async () => ({ refusal: () => undefined });
  claude.adapter.start = async input => ({ ...await originalStart(input), permissionsBusy: () => tasksRunning });
  const { api, raw } = await serve(t, config, fakeAdapter().adapter, claude.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const post = () => raw(`/api/sessions/${id}/permissions`, { method: 'POST', headers: {
    cookie, 'content-type': 'application/json',
  }, body: JSON.stringify({ access: presets.ask }) });
  assert.equal((await resume(raw, id, cookie)).status, 200);
  nativeBusy = true;
  assert.equal((await post()).status, 409);
  nativeBusy = false;
  assert.equal((await postAgent(raw, id, cookie, { type: 'prompt', message: 'hold' })).status, 200);
  assert.equal((await post()).status, 409);
  assert.equal((await postAgent(raw, id, cookie, { type: 'abort' })).status, 200);
  tasksRunning = true;
  assert.equal((await post()).status, 409);
  tasksRunning = false;
  assert.equal(JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8')).access, undefined);
  const response = await post();
  assert.equal(response.status, 200);
  assert.equal((await jsonOf(response)).requested.id, 'ask');
  assert.deepEqual(JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8')).access, presets.ask);
  assert.equal(claude.calls.closes, 1);
});

test('Pi forks keep the active native prefix, projected tool history and source across restart', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const pi = fakeAdapter();
  const { api, raw, close } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  assert.equal((await fork(raw, id, '', 'row')).status, 401);
  assert.equal((await fork(raw, 'missing', cookie, 'row')).status, 404);
  assert.equal((await fork(raw, id, cookie, 'row')).status, 404);
  assert.equal(pi.calls.starts.length, 0);
  const runtime = join(state, 'sessions', id, 'runtime');
  const transcript = (await readFile(new URL('../../../packages/session/src/adapters/fixtures/pi-fork.jsonl', import.meta.url), 'utf8'))
    .replace('28df7aba-8de0-40c6-83d8-788bfa4aaff8', id).replace('/fixture/project', workspace);
  const native = join(runtime, 'main.jsonl');
  await writeFile(native, transcript);
  assert.equal((await resume(raw, id, cookie)).status, 200);
  const { onEvent: emit } = pi.calls.starts[0];
  const message = (role: string, content: unknown) => emit({ type: 'message_end', message: { role, content } });
  emit({ type: 'agent_start' });
  message('user', '第一条');
  const tool = { toolCallId: 'native-tool', toolName: 'Read' };
  emit({ type: 'tool_execution_start', ...tool });
  emit({ type: 'tool_execution_end', ...tool, result: 'kept tool output', isError: false });
  message('assistant', '答复');
  const across = { toolCallId: 'tool-across-anchor', toolName: 'Read' };
  emit({ type: 'tool_execution_start', ...across });
  const [firstRow] = (await api.history(id)).messages;
  assert.equal((await fork(raw, id, cookie, firstRow.entryId)).status, 409);
  message('user', [{ type: 'text', text: '看图' }, { type: 'image', data: 'private' }]);
  emit({ type: 'tool_execution_end', ...across, result: 'outside the fork', isError: false });
  message('assistant', 'outside the fork');
  emit({ type: 'agent_settled' });
  const sourceHistory = await api.history(id);
  const [, replyRow, imageRow] = sourceHistory.messages;
  assert.equal((await fork(raw, id, cookie, '../bad')).status, 400);
  assert.equal((await fork(raw, id, cookie, 'missing-row')).status, 404);
  assert.equal((await fork(raw, id, cookie, replyRow.entryId)).status, 404);
  const extra = join(runtime, 'ambiguous.jsonl');
  await writeFile(extra, transcript);
  const ambiguous = await fork(raw, id, cookie, imageRow.entryId);
  assert.equal(ambiguous.status, 409);
  assert.doesNotMatch(JSON.stringify(await ambiguous.json()), /ambiguous\.jsonl|fixture\/project/);
  await rm(extra);
  assert.deepEqual(await readdir(join(state, 'sessions')), [id]);
  const response = await fork(raw, id, cookie, imageRow.entryId);
  assert.equal(response.status, 200);
  const child = await jsonOf(response);
  assert.match(child.sessionId, /^[a-f0-9-]{36}$/);
  assert.notEqual(child.sessionId, id);
  assert.deepEqual(child, { success: true, sessionId: child.sessionId, harness: 'pi', cwd: workspace });
  const childFile = join(state, 'sessions', child.sessionId, 'runtime', `${child.sessionId}.jsonl`);
  const [header, ...rows] = (await readFile(childFile, 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual([header.id, header.cwd, header.parentSession], [child.sessionId, workspace, native]);
  assert.deepEqual(rows.map(row => row.id), ['00000001', '00000002', '00000005']);
  const childHistory = await api.history(child.sessionId);
  assert.deepEqual(childHistory.messages, sourceHistory.messages.slice(0, 2));
  const [start, end, pending] = childHistory.tools;
  assert.equal(childHistory.tools.length, 3);
  assert.deepEqual([start, end], sourceHistory.tools.slice(0, 2));
  assert.notEqual(start.entryId, end.entryId);
  assert.equal(start.key, end.key);
  assert.deepEqual([start.result, end.result], ['kept tool output', 'kept tool output']);
  assert.deepEqual((await api.history(child.sessionId, end.entryId)).tools, [start]);
  assert.equal(pending.key, sourceHistory.tools[2].key);
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.result, undefined);
  assert.equal(sourceHistory.tools[2].result, 'outside the fork');
  const savedProjection = (await readFile(join(state, 'sessions', child.sessionId, 'history.jsonl'), 'utf8'))
    .trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(savedProjection.filter(row => row.tool).map(row => [row.id, row.tool.ended]), [
    [start.entryId, undefined], [end.entryId, true], [pending.entryId, undefined],
  ]);
  const first = await jsonOf(await fork(raw, id, cookie, firstRow.entryId));
  assert.deepEqual((await api.history(first.sessionId)).messages, []);
  message('user', [{ type: 'image', data: 'private' }]);
  message('user', 'tail');
  const tailRow = (await api.history(id)).messages.at(-1)!;
  const rebuilt = await jsonOf(await fork(raw, id, cookie, tailRow.entryId));
  assert.deepEqual((await api.history(rebuilt.sessionId)).messages.map(row => row.text), ['第一条', '答复', '看图\n[图片]', '[图片]']);
  assert.equal(pi.calls.starts.length, 1);
  assert.equal(await readFile(native, 'utf8'), transcript);
  await close();

  const next = fakeAdapter();
  const restarted = await serve(t, config, next.adapter);
  await restarted.api.authenticate(authorization);
  const restartCookie = await stationCookie(restarted.raw);
  for (const session of [child, rebuilt, first]) {
    assert.equal((await resume(restarted.raw, session.sessionId, restartCookie)).status, 200);
    assert.equal(next.calls.starts.at(-1)?.id, session.sessionId);
  }
  assert.deepEqual(await restarted.api.history(child.sessionId), childHistory);
  assert.equal((await restarted.api.list()).sessions.find(row => row.id === child.sessionId)?.title, '第一条');
});

test('Claude forks map history rows to native prompts and restore the active projected prefix', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  const adapter = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const { project, transcript } = await seedClaude(t, root, id, workspace);
  const rows = await seedHistory(state, id, claudeRows);
  for (const invalid of [rows[1], rows[3], 'missing-row']) assert.equal((await fork(raw, id, cookie, invalid)).status, 404);
  const child = await jsonOf(await fork(raw, id, cookie, rows[4]));
  assert.deepEqual(child, { success: true, sessionId: child.sessionId, harness: 'claude', cwd: workspace });
  const copy = (await readFile(join(project, `${child.sessionId}.jsonl`), 'utf8')).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(copy.map(row => row.uuid), [1, 2, 3, 15, 6, 7, 9, 10, 11].map(claudeEntry));
  assert.ok(copy.every(row => row.sessionId === child.sessionId));
  assert.deepEqual((await api.history(child.sessionId)).messages.map(row => row.text), ['第一问\n原样', '第一答', '[图片]', '已查看']);
  assert.deepEqual((await api.history(child.sessionId)).turns?.map(turn => turn.text), ['第一问\n原样', '']);
  const fresh = await jsonOf(await fork(raw, id, cookie, rows[0]));
  assert.deepEqual((await api.history(fresh.sessionId)).messages, []);
  assert.ok(!(await readdir(project)).includes(`${fresh.sessionId}.jsonl`));
  assert.equal(adapter.calls.starts.length, 0);
  assert.equal((await resume(raw, fresh.sessionId, cookie)).status, 200);
  assert.equal(await readFile(join(project, `${id}.jsonl`), 'utf8'), transcript);
  await seedHistory(state, id, [...claudeRows.slice(0, 4), ['user', text('another prompt')]]);
  assert.equal((await fork(raw, id, cookie, rows[4])).status, 404);
});

test('a saved settings write drops every session\'s shared catalog, so the next options read is fresh', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const pi = fakeAdapter();
  let reads = 0;
  pi.adapter.catalog = async () => {
    reads++;
    return { models: [{ provider: 'fixture', id: `model-${reads}`, name: `Model ${reads}` }] };
  };
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const options = async () => (await jsonOf(await postAgent(raw, id, cookie, { type: 'get_harness_options', catalog: true }))).catalog;
  assert.equal((await options()).models[0].id, 'model-1');
  assert.equal((await options()).models[0].id, 'model-1');
  assert.equal(reads, 1);
  const saved = await raw('/api/settings/session-defaults', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ harness: 'pi', field: 'effort', value: '' }) });
  assert.equal(saved.status, 200);
  const afterSave = reads;
  const fresh = (await options()).models[0].id;
  assert.equal(reads, afterSave + 1);
  assert.equal(fresh, `model-${reads}`);
  const refused = await raw('/api/settings/session-defaults', { method: 'POST', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ harness: 'pi', field: 'unknown', value: '' }) });
  assert.equal(refused.status, 400);
  const afterRefusal = reads;
  assert.equal((await options()).models[0].id, fresh);
  assert.equal(reads, afterRefusal);
});

test('从此处编辑 continues a Pi session from before an earlier prompt through a native branch', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const pi = fakeAdapter({ exitOnClose: true });
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const native = join(state, 'sessions', id, 'runtime', 'main.jsonl');
  const transcript = (await readFile(new URL('../../../packages/session/src/adapters/fixtures/pi-fork.jsonl', import.meta.url), 'utf8'))
    .replace('28df7aba-8de0-40c6-83d8-788bfa4aaff8', id).replace('/fixture/project', workspace);
  await writeFile(native, transcript);
  const rows = await seedHistory(state, id, [
    ['user', text('第一条')], ['assistant', text('答复')], ['user', [...text('看图'), { type: 'image' }]], ['assistant', text('看过了')],
  ]);
  assert.equal((await edit(raw, id, '', rows[2])).status, 401);
  assert.equal((await edit(raw, id, cookie, '../bad')).status, 400);
  assert.equal((await postAgent(raw, id, cookie, { type: 'prompt', message: 'x', editOf: rows[2], streamingBehavior: 'steer' })).status, 400);
  for (const invalid of [rows[1], 'missing-row']) {
    const refused = await edit(raw, id, cookie, invalid);
    assert.equal(refused.status, 404);
    assert.equal((await jsonOf(refused)).accepted, false);
  }
  assert.equal(await readFile(native, 'utf8'), transcript);
  assert.equal((await resume(raw, id, cookie)).status, 200);
  const stream = await watch(api, id);
  await stream.until('connected');
  assert.equal((await edit(raw, id, cookie, rows[2], '看这张图')).status, 200);
  await stream.until('agent_settled');
  await stream.close();
  assert.equal(pi.calls.closes, 1);
  assert.equal(pi.calls.starts.length, 2);
  assert.equal(pi.calls.starts[1].resumeAt, undefined);
  assert.deepEqual(pi.calls.prompts, ['看这张图']);
  const appended = (await readFile(native, 'utf8')).slice(transcript.length).trimEnd().split('\n').map(line => JSON.parse(line));
  assert.equal(appended.length, 1);
  assert.deepEqual({ ...appended[0], id: undefined, timestamp: undefined },
    { type: 'custom', id: undefined, parentId: '00000005', timestamp: undefined, customType: 'polyforge.rewind', data: { before: '00000006' } });
  assert.match(appended[0].id, /^[0-9a-f]{8}$/);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['第一条', '答复', '看这张图', '收到\n[图片]']);
  const [first] = (await api.history(id)).messages;
  assert.equal((await edit(raw, id, cookie, first.entryId, '重新开始')).status, 200);
  await eventually(async () => (await api.history(id)).messages.map(row => row.text), texts => texts.join() === '重新开始,收到\n[图片]');
  assert.equal((await api.list()).sessions.find(row => row.id === id)?.title, '重新开始');
  assert.equal(JSON.parse((await readFile(native, 'utf8')).trimEnd().split('\n').at(-1)!).parentId, null);
});

test('从此处编辑 of an idle session waits for its runtime still starting; background work or a running turn refuse it with why', { timeout: 15_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  let held: PromiseWithResolvers<void> | undefined;
  let background = false;
  const pi = fakeAdapter({ exitOnClose: true, onStart: () => held?.promise ?? Promise.resolve(), backgroundWork: () => background });
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const native = join(state, 'sessions', id, 'runtime', 'main.jsonl');
  await writeFile(native, (await readFile(new URL('../../../packages/session/src/adapters/fixtures/pi-fork.jsonl', import.meta.url), 'utf8'))
    .replace('28df7aba-8de0-40c6-83d8-788bfa4aaff8', id).replace('/fixture/project', workspace));
  const rows = await seedHistory(state, id, [
    ['user', text('第一条')], ['assistant', text('答复')], ['user', [...text('看图'), { type: 'image' }]], ['assistant', text('看过了')],
  ]);
  const stream = await watch(api, id);
  await stream.until('connected');
  held = Promise.withResolvers<void>();
  const resumed = resume(raw, id, cookie);
  await eventually(async () => pi.calls.starts.length, starts => starts === 1);
  const edited = edit(raw, id, cookie, rows[2], '启动中编辑');
  await new Promise(resolve => setTimeout(resolve, 50));
  held.resolve();
  held = undefined;
  assert.equal((await resumed).status, 200);
  const answer = await edited;
  assert.equal(answer.status, 200, JSON.stringify(await jsonOf(answer)));
  await stream.until('agent_settled');
  assert.deepEqual(pi.calls.prompts, ['启动中编辑']);
  background = true;
  const [prompt] = (await api.history(id)).messages.filter(row => row.role === 'user').slice(-1);
  const refused = await edit(raw, id, cookie, prompt.entryId, '后台任务时编辑');
  assert.equal(refused.status, 409);
  assert.deepEqual(await jsonOf(refused), { error: '后台任务还在运行，从此处编辑会结束它们：等它们结束或先停止，再编辑。',
    accepted: false, reason: 'background-work' });
  background = false;
  assert.equal((await postAgent(raw, id, cookie, { type: 'prompt', message: 'hold' })).status, 200);
  await eventually(() => api.status(id), lease => lease.running);
  const running = await edit(raw, id, cookie, prompt.entryId, '运行中编辑');
  assert.deepEqual([running.status, (await jsonOf(running)).reason], [409, 'turn-running']);
  await stream.close();
});

test('从此处编辑 resumes a Claude session at the prompt\'s parent and cuts the history with the new turn', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  let failStart = false;
  const claude = fakeAdapter({ exitOnClose: true, onStart: async () => { if (failStart) throw new Error('fixture start failure'); } });
  const { api, raw } = await serve(t, config, claude.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const { project, transcript } = await seedClaude(t, root, id, workspace);
  const rows = await seedHistory(state, id, claudeRows);
  const first = await edit(raw, id, cookie, rows[0]);
  assert.equal(first.status, 409);
  assert.match((await jsonOf(first)).error, /新会话/);
  failStart = true;
  assert.equal((await edit(raw, id, cookie, rows[4])).status, 200);
  await eventually(() => api.status(id), lease => !lease.running);
  assert.equal(claude.calls.starts[0].resumeAt, claudeEntry(11));
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['第一问\n原样', '第一答', '[图片]', '已查看', 'branch here']);
  failStart = false;
  assert.equal((await edit(raw, id, cookie, rows[4], 'hold')).status, 200);
  await eventually(() => api.status(id), lease => lease.running);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['第一问\n原样', '第一答', '[图片]', '已查看', 'branch here']);
  claude.calls.starts.at(-1)!.onEvent({ type: 'background_task', taskId: 'cron-1', kind: 'cron', label: '看时间', status: 'running', nextAt: 1_798_383_361_177 });
  claude.calls.starts.at(-1)!.onExit(new Error('fixture exit'));
  await eventually(() => api.status(id), lease => !lease.running);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['第一问\n原样', '第一答', '[图片]', '已查看', 'branch here']);
  const stream = await watch(api, id);
  await stream.until('connected');
  assert.equal((await edit(raw, id, cookie, rows[4], '换个问法')).status, 200);
  await stream.until('agent_settled');
  await stream.close();
  assert.equal(claude.calls.starts[2].resumeAt, claudeEntry(11));
  assert.deepEqual(claude.calls.prompts, ['hold', '换个问法']);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['第一问\n原样', '第一答', '[图片]', '已查看', '换个问法', '收到\n[图片]']);
  assert.deepEqual((await api.history(id)).turns?.map(turn => turn.text), ['第一问\n原样', '', '换个问法']);
  assert.equal(await readFile(join(project, `${id}.jsonl`), 'utf8'), transcript);
  const { id: other } = await api.create('pi', workspace);
  assert.equal((await postAgent(raw, other, cookie, { type: 'prompt', message: 'hold' })).status, 200);
  await eventually(() => api.status(other), lease => lease.running);
  const [heldRow] = (await api.history(other)).messages;
  const busy = await edit(raw, other, cookie, heldRow.entryId);
  assert.equal(busy.status, 409);
  assert.equal((await jsonOf(busy)).accepted, false);
});

test('a failed Claude fork releases its source lock and rolls back both state roots', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate({ ...authorization, address: maintenanceOrigin });
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const { project, transcript } = await seedClaude(t, root, id, workspace);
  const [, , , , branchRow] = await seedHistory(state, id, claudeRows);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const sourceFile = join(project, `${id}.jsonl`);
  const originalLink = fs.link;
  const intercept = t.mock.method(fs, 'link', async (...args: Parameters<typeof fs.link>) => {
    await originalLink(...args);
    entered.resolve();
    await release.promise;
  });
  syncBuiltinESMExports();
  const pending = fork(raw, id, cookie, branchRow);
  try {
    await Promise.race([entered.promise, pending.then(response => assert.fail(`Fork returned ${response.status} before staging`))]);
    assert.equal((await maintenance(raw, cookie)).status, 409);
    assert.deepEqual((await api.list()).sessions.map(session => session.id), [id]);
    for (const input of [
      { type: 'fork', entryId: branchRow },
      { type: 'prompt', message: 'too soon' },
      { type: 'prompt', message: 'too soon', editOf: branchRow },
      { type: 'resume' },
      { type: 'prompt', message: 'too soon', streamingBehavior: 'steer' },
    ]) {
      const rejected = await postAgent(raw, id, cookie, input);
      assert.equal(rejected.status, 409);
      assert.equal((await jsonOf(rejected)).accepted, false);
    }
    assert.equal(calls.starts.length, 0);
    const bucket = join(state, 'sessions');
    const staging = (await readdir(bucket)).filter(name => name.startsWith('.new-'));
    assert.equal(staging.length, 1);
    await writeFile(join(bucket, staging[0], 'meta.json'), 'injected publish failure');
  } finally {
    release.resolve();
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
  const failed = await pending;
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: 'Workstation could not complete the request.' });
  assert.deepEqual(await readdir(join(state, 'sessions')), [id]);
  assert.deepEqual(await readdir(project), [`${id}.jsonl`]);
  assert.equal(await readFile(sourceFile, 'utf8'), transcript);
  await expectMaintenance(await maintenance(raw, cookie), true);
  assert.equal((await fork(raw, id, cookie, branchRow)).status, 409);
  await expectMaintenance(await maintenance(raw, cookie, 'leave'), false);
  assert.equal((await fork(raw, id, cookie, branchRow)).status, 200);
  assert.equal((await resume(raw, id, cookie)).status, 200);
});

function uploadPath(id: string, name = 'fixture.bin') {
  return `/api/sessions/${id}/uploads?name=${encodeURIComponent(name)}`;
}

function uploadOptions(cookie: string, body = Buffer.from('fixture')) {
  return { method: 'POST', headers: { cookie, 'content-type': 'application/octet-stream' }, body };
}

function beginUpload(t: TestContext, server: Awaited<ReturnType<typeof serve>>['server'], id: string, cookie: string,
  length?: number, stationOrigin = origin) {
  const { promise: response, resolve, reject } = Promise.withResolvers<number>();
  const req = request({
    host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST', path: uploadPath(id),
    headers: {
      host: new URL(stationOrigin).host, cookie, 'content-type': 'application/octet-stream',
      ...(length === undefined ? { 'transfer-encoding': 'chunked' } : { 'content-length': length }),
    },
  }, res => {
    res.resume();
    resolve(res.statusCode!);
  });
  req.on('error', reject);
  t.after(() => { req.destroy(); });
  return { req, response };
}

const linuxUpload = { timeout: 10_000, skip: process.platform !== 'linux' };

test('maintenance needs the workstation Origin (also HTTPS) and an active owner cookie, and expires after a lost owner', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter } = fakeAdapter();
  const { raw } = await serve(t, config, adapter);
  const lease = (cookie: string, action = 'enter', overrides: Record<string, string> = {}) => maintenance(raw, cookie, action, { origin, ...overrides });
  assert.equal((await lease('')).status, 401);
  const cookie = await stationCookie(raw);
  const other = await stationCookie(raw);
  assert.equal((await lease(cookie, 'enter', { origin: '' })).status, 403);
  assert.equal((await lease(cookie, 'enter', { origin: maintenanceOrigin })).status, 403);
  assert.equal((await lease(cookie, 'enter', { host: 'other.station.test' })).status, 403);
  assert.equal((await raw(maintenancePath, { headers: { cookie, origin } })).status, 405);
  assert.equal((await lease(cookie, 'start')).status, 400);

  let now = 0;
  t.mock.method(performance, 'now', () => now);
  await expectMaintenance(await lease(cookie), true);
  assert.equal((await lease(other)).status, 409);
  assert.equal((await lease(other, 'leave')).status, 409);
  now += 59_000;
  await expectMaintenance(await lease(cookie), true);
  assert.equal((await raw('/api/web-auth', { method: 'DELETE', headers: { cookie } })).status, 200);
  assert.equal((await lease(cookie, 'leave')).status, 401);
  now += 59_999;
  assert.equal((await lease(other)).status, 409);
  now++;
  assert.equal((await postAgent(raw, 'new', other, { type: 'ensure_session', harness: 'pi', cwd: workspace })).status, 200);
  await expectMaintenance(await lease(other), true);
  await expectMaintenance(await lease(other, 'leave'), false);
  await expectMaintenance(await lease(other, 'leave'), false);
});

test('maintenance rejects active startup, native work, turns and dialogs while keeping reads available', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let nativeBusy = false;
  const { adapter, calls } = fakeAdapter({ onStart: () => {
    started.resolve();
    return release.promise;
  }, isNativeBusy: () => nativeBusy });
  const { api, raw, close } = await serve(t, config, adapter);
  await api.authenticate({ ...authorization, address: maintenanceOrigin });
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const starting = resume(raw, id, cookie);
  try {
    await started.promise;
    assert.equal((await maintenance(raw, cookie)).status, 409);
  } finally { release.resolve(); }
  assert.equal((await starting).status, 200);
  nativeBusy = true;
  assert.equal((await maintenance(raw, cookie)).status, 409);
  nativeBusy = false;
  assert.equal((await postAgent(raw, id, cookie, { type: 'prompt', message: 'hold' })).status, 200);
  assert.equal((await maintenance(raw, cookie)).status, 409);
  assert.equal((await postAgent(raw, id, cookie, { type: 'abort' })).status, 200);

  const stream = await watch(api, id);
  assert.equal((await postAgent(raw, id, cookie, { type: 'prompt', message: 'ask' })).status, 200);
  const dialog = await stream.until('extension_ui_request');
  assert.equal((await maintenance(raw, cookie)).status, 409);
  assert.equal((await postAgent(raw, id, cookie, { type: 'extension_ui_response', id: dialog.id, confirmed: true })).status, 200);
  await stream.close();
  await expectMaintenance(await maintenance(raw, cookie), true);
  assert.equal(calls.closes, 0);

  const reconnected = await watch(api, id);
  assert.equal((await reconnected.until('connected')).isStreaming, false);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['hold', 'ask']);
  for (const path of ['/api/sessions', `/api/sessions/${id}`]) {
    assert.equal((await raw(path, { headers: { cookie } })).status, 200);
  }
  assert.equal((await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } })).status, 200);
  assert.equal((await postAgent(raw, id, cookie, { type: 'get_harness_options' })).status, 200);
  for (const path of ['/api/settings/config', '/api/team-messages', '/api/polyforge/prep',
    '/api/settings/accounts/claude/sign-in', '/api/stream/00000000-0000-4000-8000-000000000000/shell']) {
    assert.equal((await raw(path, { method: 'POST', headers: { cookie } })).status, 409, path);
  }
  for (const action of ['watch', 'close']) {
    const response = await raw(`/api/stream/00000000-0000-4000-8000-000000000000/${action}`, { method: 'POST',
      headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ channel: 'c', session: id }) });
    assert.equal(response.status, 404, action);
  }
  for (const [session, input] of [[id, { type: 'resume' }], [id, { type: 'prompt', message: 'blocked' }],
    [id, { type: 'set_harness_options', change: {} }], ['new', { type: 'ensure_session', harness: 'pi' }]] as const) {
    const rejected = await postAgent(raw, session, cookie, input);
    assert.equal(rejected.status, 409);
    assert.equal((await jsonOf(rejected)).accepted, false);
  }
  assert.deepEqual(calls.prompts, ['hold', 'ask']);
  await reconnected.close();
  await close();
  assert.equal(calls.closes, 1);
});

test('maintenance counts an upload before its body completes and rejects a new upload while held', linuxUpload, async t => {
  const { config, workspace } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const { adapter } = fakeAdapter();
  const { raw, server } = await serve(t, config, adapter);
  const cookie = await stationCookie(raw);
  const created = await postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd: workspace });
  const { sessionId } = await jsonOf(created);
  const received = once(server, 'request');
  const { req, response } = beginUpload(t, server, sessionId, cookie, undefined, maintenanceOrigin);
  req.write('part one');
  await received;
  assert.equal((await maintenance(raw, cookie)).status, 409);
  req.end('part two');
  assert.equal(await response, 200);
  await expectMaintenance(await maintenance(raw, cookie), true);
  assert.equal((await raw(uploadPath(sessionId), uploadOptions(cookie))).status, 409);
  assert.equal((await readdir(join(workspace, '.polyforge-attachments'))).filter(name => name !== '.gitignore').length, 1);
});

test('a session command whose body straddles maintenance is rejected before dispatch', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const { adapter, calls } = fakeAdapter();
  const { raw, server } = await serve(t, config, adapter);
  const cookie = await stationCookie(raw);
  const created = await postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd: workspace });
  const { sessionId } = await jsonOf(created);
  const received = once(server, 'request');
  const { promise: response, resolve, reject } = Promise.withResolvers<number>();
  const req = request({ host: '127.0.0.1', port: (server.address() as AddressInfo).port, method: 'POST',
    path: `/api/agent/${sessionId}`, headers: { host: config.origin.host, cookie, 'content-type': 'application/json' },
  }, res => { res.resume(); resolve(res.statusCode!); });
  req.on('error', reject);
  t.after(() => req.destroy());
  req.write('{"type":"prompt",');
  await received;
  await expectMaintenance(await maintenance(raw, cookie), true);
  req.end('"message":"blocked"}');
  assert.equal(await response, 409);
  assert.equal(calls.starts.length, 0);
  await expectMaintenance(await maintenance(raw, cookie, 'leave'), false);
  assert.equal((await resume(raw, sessionId, cookie)).status, 200);
  assert.equal(calls.starts.length, 1);
});

test('maintenance waits for a workspace shell to close', {
  timeout: 10_000,
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/bin/bash'),
}, async t => {
  const { config, workspace } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const { adapter } = fakeAdapter();
  const { raw } = await serve(t, config, adapter);
  const cookie = await stationCookie(raw);
  const created = await postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd: workspace });
  const { sessionId } = await jsonOf(created);
  const page = await pageStream(raw, cookie);
  const open = () => page.post('shell', { channel: 'shell', type: 'open', session: sessionId, cols: 80, rows: 24 });
  const shell = await open();
  assert.equal(shell.status, 200);
  const ready = ((await page.frames.next()).value as Event).event as Event;
  assert.equal(ready.type, 'ready');
  assert.equal((await maintenance(raw, cookie)).status, 409);
  page.close();
  await delay(200);
  assert.equal((await maintenance(raw, cookie)).status, 409);
  const other = await pageStream(raw, cookie);
  assert.equal((await other.post('close', { channel: 'shell', terminal: ready.terminal })).status, 200);
  for (let attempt = 0; attempt < 100; attempt++) {
    const response = await maintenance(raw, cookie);
    if (response.ok) {
      await expectMaintenance(response, true);
      assert.equal((await open()).status, 409);
      return;
    }
    assert.equal(response.status, 409);
    await delay(25);
  }
  assert.fail('Workspace shell did not exit');
});

test('raw attachments apply workstation auth, origin, route, filename, media type and cwd checks', linuxUpload, async t => {
  const { config, workspace, root } = await setup(t);
  const cwd = join(workspace, 'project');
  const outside = join(root, 'outside');
  await mkdir(cwd);
  await mkdir(outside);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('claude', cwd);
  const cookie = await stationCookie(raw);
  const path = uploadPath(id);
  const options = uploadOptions(cookie);
  assert.equal((await raw(path, uploadOptions(''))).status, 401);
  for (const headers of headerSets({ origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }, { host: 'other.test' })) {
    assert.equal((await raw(path, { ...options, headers: { ...options.headers, ...headers } })).status, 403);
  }
  assert.equal((await raw(path, { headers: { cookie } })).status, 405);
  assert.equal((await raw(uploadPath('missing'), options)).status, 404);
  for (const headers of headerSets({ cookie }, { cookie, 'content-type': 'application/json' })) {
    assert.equal((await raw(path, { ...options, headers })).status, 415);
  }
  for (const invalidPath of [path.split('?')[0], `${path}&name=duplicate`, ...['', '../escape', 'a\\b', 'a\0b', '文'.repeat(73)].map(name => uploadPath(id, name))]) {
    assert.equal((await raw(invalidPath, options)).status, 400, invalidPath);
  }
  assert.deepEqual(await readdir(cwd), []);
  const attachments = join(cwd, '.polyforge-attachments');
  await symlink(outside, attachments);
  assert.equal((await raw(path, options)).status, 409);
  await rm(attachments);
  await rename(cwd, join(workspace, 'moved'));
  await symlink(outside, cwd);
  assert.equal((await raw(path, options)).status, 403);
  assert.deepEqual(await readdir(outside), []);
  assert.deepEqual(await readdir(join(workspace, 'moved')), []);
});

test('raw attachments reject oversized declared and chunked bodies and accept exactly 10 MiB', linuxUpload, async t => {
  const { config, workspace } = await setup(t);
  const { api, raw, server } = await serve(t, config, fakeAdapter().adapter);
  assert.equal(server.requestTimeout, 300_000, 'a body may take five minutes');
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const cookie = await stationCookie(raw);

  const declared = beginUpload(t, server, id, cookie, maxUploadBytes + 1);
  declared.req.flushHeaders();
  assert.equal(await declared.response, 413);

  const chunked = beginUpload(t, server, id, cookie);
  chunked.req.write(Buffer.alloc(maxUploadBytes));
  chunked.req.write(Buffer.from([1]));
  assert.equal(await chunked.response, 413);
  assert.deepEqual(await readdir(workspace), []);

  const body = Buffer.alloc(maxUploadBytes, 0x80);
  const options = uploadOptions(cookie, body);
  const exact = await raw(uploadPath(id), {
    ...options, headers: { ...options.headers, 'content-length': String(body.length) },
  });
  assert.equal(exact.status, 200);
  assert.deepEqual(await readFile(join(workspace, (await jsonOf(exact)).path)), body);
});

test('raw attachment auth and cwd are checked after an in-flight body', linuxUpload, async t => {
  const { config, root, workspace } = await setup(t);
  const cwd = join(workspace, 'project');
  const outside = join(root, 'outside');
  await mkdir(cwd);
  const { api, raw, server } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', cwd);

  for (const change of ['logout', 'cwd']) {
    const cookie = await stationCookie(raw);
    const started = Promise.withResolvers<void>();
    server.once('request', incoming => incoming.once('readable', () => started.resolve()));
    const { req, response } = beginUpload(t, server, id, cookie);
    req.write('first chunk');
    await Promise.race([started.promise, response.then(status => assert.fail(`Upload returned ${status} before its body ended`))]);
    if (change === 'logout') {
      assert.equal((await raw('/api/web-auth', { method: 'DELETE', headers: { cookie } })).status, 200);
    } else {
      await rename(cwd, outside);
      await symlink(outside, cwd);
    }
    req.end();
    assert.equal(await response, change === 'logout' ? 401 : 403);
    assert.deepEqual(await readdir(cwd), []);
  }
  assert.deepEqual(await readdir(outside), []);
});

test('raw attachment writes recheck auth after opening the exclusive file', linuxUpload, async t => {
  const { config, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const cookie = await stationCookie(raw);
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const originalOpen = fs.open;
  const intercept = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const file = await originalOpen(...args);
    if (typeof args[1] === 'number' && args[1] & constants.O_EXCL) {
      entered.resolve();
      await release.promise;
    }
    return file;
  });
  syncBuiltinESMExports();
  const pending = raw(uploadPath(id), uploadOptions(cookie));
  try {
    await Promise.race([entered.promise, pending.then(response => assert.fail(`Upload returned ${response.status} before opening its file`))]);
    assert.equal((await raw('/api/web-auth', { method: 'DELETE', headers: { cookie } })).status, 200);
  } finally {
    release.resolve();
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
  assert.equal((await pending).status, 401);
  const attachments = join(workspace, '.polyforge-attachments');
  const files = (await readdir(attachments)).filter(name => name !== '.gitignore');
  assert.equal(files.length, 1);
  assert.equal((await stat(join(attachments, files[0]))).size, 0);
});

const fileTest = { timeout: 10_000 };

type SessionFileRoute = 'files' | 'file-preview' | 'file-image';

function sessionFilePath(id: string, route: SessionFileRoute, path?: string) {
  return `/api/sessions/${id}/${route}${path === undefined ? '' : `?path=${encodeURIComponent(path)}`}`;
}

test('session files list relative UTF-8 paths and omit unsafe names and non-regular entries', fileTest, async t => {
  const { config, workspace } = await setup(t);
  const cwd = join(workspace, 'project');
  const sibling = join(workspace, 'sibling');
  const folder = '资料 +#&=';
  const name = '报告 %2e%2e +.txt';
  await mkdir(join(cwd, folder), { recursive: true });
  await mkdir(sibling);
  await writeFile(join(sibling, 'private.txt'), 'outside session');
  await writeFile(join(cwd, folder, name), '\uFEFF你好\r\nhello\t!');
  await writeFile(join(cwd, 'empty.txt'), '');
  await writeFile(join(cwd, 'bad\\name.txt'), 'hidden');
  if (process.platform !== 'darwin') await writeFile(Buffer.concat([Buffer.from(`${cwd}/`), Buffer.from([0xff])]), 'invalid UTF-8 name');
  await symlink(sibling, join(cwd, 'directory-link'));
  await symlink(join(cwd, 'empty.txt'), join(cwd, 'file-link'));
  await symlink('/dev/null', join(cwd, 'device-link'));
  execFileSync('mkfifo', [join(cwd, 'pipe')]);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', cwd);
  const headers = { cookie: await stationCookie(raw), origin, 'sec-fetch-site': 'same-origin' };
  const list = (path?: string) => raw(sessionFilePath(id, 'files', path), { headers });
  const preview = (path: string) => raw(sessionFilePath(id, 'file-preview', path), { headers });
  const image = (path: string) => raw(sessionFilePath(id, 'file-image', path), { headers });
  for (const response of [await list(), await list('')]) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { path: '', entries: [
      { name: folder, path: folder, kind: 'directory' },
      { name: 'empty.txt', path: 'empty.txt', kind: 'file' },
    ], truncated: false });
  }
  const child = `${folder}/${name}`;
  const listing = await list(folder);
  assert.equal(listing.status, 200);
  assert.deepEqual(await listing.json(), { path: folder, entries: [{ name, path: child, kind: 'file' }], truncated: false });
  const file = await preview(child);
  assert.equal(file.status, 200);
  assert.equal(file.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await file.json(), { path: child, text: '\uFEFF你好\r\nhello\t!', truncated: false, size: 18,
    version: createHash('sha256').update('\uFEFF你好\r\nhello\t!').digest('hex'), writable: true });
  assert.deepEqual(await (await preview('empty.txt')).json(), { path: 'empty.txt', text: '', truncated: false, size: 0,
    version: createHash('sha256').update('').digest('hex'), writable: true });
  for (const path of ['empty.txt', 'directory-link', 'directory-link/private.txt', 'missing']) {
    assert.equal((await list(path)).status, 404, path);
  }
  for (const path of [folder, 'file-link', 'directory-link/private.txt', 'device-link', 'pipe', 'missing']) {
    assert.equal((await preview(path)).status, 404, path);
    assert.equal((await image(path)).status, 404, path);
  }
  assert.equal(calls.starts.length, 0);
});

test('session files enforce login, same origin, session cwd and strict query paths', fileTest, async t => {
  const { config, root, workspace } = await setup(t);
  const cwd = join(workspace, 'project');
  const outside = join(root, 'outside');
  await mkdir(cwd);
  await mkdir(outside);
  await writeFile(join(cwd, 'file.txt'), 'fixture');
  const { adapter } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', cwd);
  const cookie = await stationCookie(raw);
  for (const route of ['files', 'file-preview', 'file-image'] as const) {
    const endpoint = sessionFilePath(id, route, route === 'files' ? '' : 'file.txt');
    assert.equal((await raw(endpoint)).status, 401);
    for (const headers of headerSets({ origin: 'https://other.test' }, { 'sec-fetch-site': 'cross-site' }, { host: 'other.test' })) {
      assert.equal((await raw(endpoint, { headers: { cookie, ...headers } })).status, 403);
    }
    assert.equal((await raw(endpoint, { method: 'POST', headers: { cookie } })).status, 405);
    assert.equal((await raw(sessionFilePath('missing', route, 'file.txt'), { headers: { cookie } })).status, 404);
    for (const path of [outside, '../outside', 'a/../file.txt', '.', 'a//b', 'a/', 'a\\b', 'C:/a', '\0', 'x'.repeat(256), 'a/'.repeat(64) + 'b']) {
      const response = await raw(sessionFilePath(id, route, path), { headers: { cookie } });
      assert.equal(response.status, 400, JSON.stringify(path));
      assert.doesNotMatch(await response.text(), new RegExp(root));
    }
    for (const query of ['path=%2E%2E%2Foutside', 'path=%00', 'path=%ff', 'path=%E2%82', 'path=%', 'path=file.txt&pa%74h=other']) {
      assert.equal((await raw(`/api/sessions/${id}/${route}?${query}`, { headers: { cookie } })).status, 400, query);
    }
  }
  for (const route of ['file-preview', 'file-image'] as const) {
    assert.equal((await raw(sessionFilePath(id, route), { headers: { cookie } })).status, 400);
    assert.equal((await raw(sessionFilePath(id, route, ''), { headers: { cookie } })).status, 400);
  }
  await rename(cwd, join(workspace, 'moved'));
  await symlink(outside, cwd);
  for (const route of ['files', 'file-preview', 'file-image'] as const) {
    const response = await raw(sessionFilePath(id, route, route === 'files' ? '' : 'file.txt'), { headers: { cookie } });
    assert.equal(response.status, 403);
    assert.equal((await response.text()).includes(root), false);
  }
});

test('session files bound directory scans, listing size and UTF-8 preview bytes', fileTest, async t => {
  const { config, workspace } = await setup(t);
  const busy = join(workspace, 'busy');
  const filtered = join(workspace, 'filtered');
  await mkdir(busy);
  await mkdir(filtered);
  for (let i = 0; i < 201; i++) await writeFile(join(busy, `${i}.txt`), '');
  for (let i = 0; i < 1_001; i++) await symlink('../busy', join(filtered, String(i)));
  const maxBytes = 256 * 1024;
  const exact = 'a'.repeat(maxBytes - 3) + '中';
  const prefix = 'a'.repeat(maxBytes - 1);
  await writeFile(join(workspace, 'exact.txt'), exact);
  await writeFile(join(workspace, 'over.txt'), 'a'.repeat(maxBytes + 1));
  await writeFile(join(workspace, 'large.txt'), `${prefix}中${'b'.repeat(maxBytes)}`);
  await writeFile(join(workspace, 'binary.bin'), Buffer.from([0x41, 0, 0x42]));
  await writeFile(join(workspace, 'invalid.txt'), Buffer.from([0xe2, 0x82]));
  const { adapter } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const headers = { cookie: await stationCookie(raw) };
  const get = (route: SessionFileRoute, path: string) => raw(sessionFilePath(id, route, path), { headers });
  const busyResponse = await get('files', 'busy');
  assert.equal(busyResponse.status, 200);
  const busyPage = await jsonOf(busyResponse);
  assert.equal(busyPage.path, 'busy');
  assert.equal(busyPage.entries.length, 200);
  assert.equal(busyPage.truncated, true);
  assert.deepEqual(await (await get('files', 'filtered')).json(), { path: 'filtered', entries: [], truncated: true });
  assert.deepEqual(await (await get('file-preview', 'exact.txt')).json(), { path: 'exact.txt', text: exact, truncated: false, size: maxBytes,
    version: createHash('sha256').update(exact).digest('hex'), writable: true });
  assert.deepEqual(await (await get('file-preview', 'over.txt')).json(),
    { path: 'over.txt', text: 'a'.repeat(maxBytes), truncated: true, size: maxBytes + 1 });
  assert.deepEqual(await (await get('file-preview', 'large.txt')).json(),
    { path: 'large.txt', text: prefix, truncated: true, size: 2 * maxBytes + 2 });
  for (const [path, size] of [['binary.bin', 3], ['invalid.txt', 2]] as const) {
    const response = await get('file-preview', path);
    assert.equal(response.status, 415, path);
    assert.deepEqual(await response.json(), { error: 'Preview requires UTF-8 text.', size }, path);
  }
});

test('session file images return PNG, JPEG, GIF and WebP bytes whose content matches the extension', fileTest, async t => {
  const { config, workspace } = await setup(t);
  const maxBytes = 5 * 1024 * 1024;
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=', 'base64');
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 0xff, 0xd9]);
  const gif = Buffer.from('GIF89a\x01\x00\x01\x00\x00\x00\x00;', 'latin1');
  const webp = Buffer.concat([Buffer.from('RIFF'), Buffer.from([4, 0, 0, 0]), Buffer.from('WEBPVP8 ')]);
  const images = [['a.png', 'image/png', png], ['b.jpg', 'image/jpeg', jpeg], ['C.JPEG', 'image/jpeg', jpeg],
    ['d.gif', 'image/gif', gif], ['e.webp', 'image/webp', webp]] as const;
  for (const [name, , bytes] of images) await writeFile(join(workspace, name), bytes);
  await writeFile(join(workspace, 'gif.png'), gif);
  await writeFile(join(workspace, 'text.jpg'), 'not an image');
  await writeFile(join(workspace, 'image.bmp'), png);
  await writeFile(join(workspace, 'png'), png);
  await writeFile(join(workspace, 'exact.png'), Buffer.concat([png, Buffer.alloc(maxBytes - png.length)]));
  await writeFile(join(workspace, 'large.png'), Buffer.concat([png, Buffer.alloc(maxBytes + 1 - png.length)]));
  await mkdir(join(workspace, 'folder.png'));
  await symlink(join(workspace, 'a.png'), join(workspace, 'link.png'));
  const { adapter } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const headers = { cookie: await stationCookie(raw) };
  const get = (path: string) => raw(sessionFilePath(id, 'file-image', path), { headers });
  for (const [path, mime, bytes] of images) {
    const response = await get(path);
    assert.equal(response.status, 200, path);
    const body = await response.json() as { data: string };
    assert.deepEqual(body, { path, mime, data: bytes.toString('base64'), size: bytes.length });
    assert.equal(Buffer.from(body.data, 'base64').equals(bytes), true, path);
  }
  const exact = await get('exact.png');
  assert.equal(exact.status, 200);
  const exactBody = await exact.json() as { data: string; size: number };
  assert.equal(exactBody.size, maxBytes);
  assert.equal(Buffer.from(exactBody.data, 'base64').length, maxBytes);
  const large = await get('large.png');
  assert.equal(large.status, 413);
  assert.deepEqual(await large.json(), { error: 'Image preview is limited to 5 MiB.', size: maxBytes + 1 });
  for (const [path, size] of [['gif.png', gif.length], ['text.jpg', 12]] as const) {
    const response = await get(path);
    assert.equal(response.status, 415, path);
    assert.deepEqual(await response.json(), { error: 'Image content does not match its file extension.', size }, path);
  }
  for (const path of ['image.bmp', 'png']) {
    const response = await get(path);
    assert.equal(response.status, 415, path);
    assert.deepEqual(await response.json(), { error: 'Image preview requires a PNG, JPEG, GIF or WebP file.', size: png.length }, path);
  }
  for (const path of ['folder.png', 'link.png', 'missing.png']) assert.equal((await get(path)).status, 404, path);
});

test('image prompts accept a valid image alone and reject invalid or oversized input before starting a runtime', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const pi = fakeAdapter();
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const cookie = await stationCookie(raw);
  const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=' } as const;
  const unsupported = await postAgent(raw, id, cookie, { type: 'prompt', message: '', images: [{ ...image, mimeType: 'image/jpeg' }] });
  assert.equal(unsupported.status, 400);
  assert.equal((await jsonOf(unsupported)).accepted, false);
  const oversized = await postAgent(raw, id, cookie, { type: 'prompt', message: '', images: Array(5).fill(image) });
  assert.equal(oversized.status, 413);
  assert.equal(pi.calls.starts.length, 0);
  const events = await watch(api, id);
  try {
    await events.until('connected');
    await api.command(id, { type: 'prompt', message: '', images: [image] });
    await events.until('agent_settled');
    assert.equal(pi.calls.starts.length, 1);
    assert.deepEqual(pi.calls.prompts, ['']);
    const [row] = (await api.history(id)).messages;
    assert.equal(row?.text, '');
    assert.deepEqual(row?.images, [{ sha256: createHash('sha256').update(Buffer.from(image.data, 'base64')).digest('hex'),
      mimeType: 'image/png', size: Buffer.from(image.data, 'base64').length, width: 1, height: 1 }]);
  } finally { await events.close(); }
});

test('pictures that together make a message too large are refused in words the owner reads', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const images = Array(3).fill({ type: 'image', mimeType: 'image/png', data: 'A'.repeat(2_796_200) });
  const refused = await postAgent(raw, id, await stationCookie(raw), { type: 'prompt', message: '', images });
  assert.equal(refused.status, 413);
  assert.deepEqual(await jsonOf(refused), { error: '消息太大，请减少图片后再发。', accepted: false });
});

test('The page client exercises both harnesses without starting one on create, list, history, lease or SSE', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const pi = fakeAdapter();
  const claude = fakeAdapter();
  const { api, raw } = await serve(t, config, pi.adapter, claude.adapter);
  await api.authenticate(authorization);
  const p = await api.create('pi', workspace);
  const c = await api.create('claude', workspace);
  assert.deepEqual(new Set((await api.list()).sessions.map(row => row.harness)), new Set(['pi', 'claude']));
  assert.deepEqual((await api.history(p.id)).messages, []);
  assert.deepEqual(await api.status(p.id), { running: false, awaiting: false });
  assert.deepEqual(await api.jobs(), { cards: null, unconfigured: true, failures: [] });
  const file = configFile(config.pfCalls!.configPath);
  await file.update({ hub: 'default' }, { server: 'http://127.0.0.1:9' }, file.read({ hub: 'default' }));
  const section = { workspace: join(workspace, 'project') };
  await file.update(section, { project: { demo: { hub: 'default' } } }, file.read(section));
  assert.equal((await api.jobs()).cards, null);
  const events = await watch(api, p.id);
  assert.deepEqual(agentEvent(await events.next(), p.id), { type: 'connected', running: false });
  assert.equal(pi.calls.starts.length + claude.calls.starts.length, 0);
  await api.command(p.id, { type: 'prompt', message: '你好' });
  assert.deepEqual(agentEvent(await events.until('message_update'), p.id), { type: 'delta', index: 0, text: '收到' });
  await events.until('agent_settled');
  const history = await api.history(p.id);
  assert.deepEqual(history.messages.map(({ role, text }) => ({ role, text })), [
    { role: 'user', text: '你好' }, { role: 'assistant', text: '收到\n[图片]' },
  ]);
  assert.equal((await api.history(p.id, history.messages[1].entryId)).messages[0].text, '你好');
  const [input] = pi.calls.starts;
  assert.equal(input.id, p.id);
  assert.equal(input.cwd, workspace);
  const projected = await readFile(join(input.stateDir, '..', 'history.jsonl'), 'utf8');
  assert.doesNotMatch(projected, /not-in-projection/);
  assert.match(projected, /\{"type":"thinking","thinking":"hidden"\},\{"type":"text","text":"收到"\}/);
  const claudeEvents = await watch(api, c.id);
  assert.equal((await claudeEvents.next()).type, 'connected');
  await api.command(c.id, { type: 'prompt', message: 'Claude' });
  await claudeEvents.until('agent_settled');
  assert.equal(claude.calls.starts.length, 1);
  assert.equal((await api.status(c.id)).running, false);
  assert.equal((await raw('/app/assets/missing.js')).status, 404);
  assert.match(await (await raw('/app/')).text(), /<title>fixture<\/title>/);
  await events.close();
  await claudeEvents.close();
});

test('a history page goes gzip-compressed to a request that accepts it and plain to one that does not', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const rows = await seedHistory(state, id, Array.from({ length: 30 }, (_, n): [string, unknown[]] =>
    [n % 2 ? 'assistant' : 'user', text(`第 ${n} 条 ${'内容'.repeat(400)}`)]));
  const plain = await raw(`/api/sessions/${id}?tail=50`, { headers: { cookie } });
  assert.equal(plain.headers.get('content-encoding'), null);
  assert.equal(plain.headers.get('vary'), 'accept-encoding');
  const expected = await plain.text();
  assert.ok(expected.length > 8_192);
  for (const accept of ['gzip', 'br, gzip;q=0.5', '*']) {
    const packed = await raw(`/api/sessions/${id}?tail=50`, { headers: { cookie, 'accept-encoding': accept } });
    assert.equal(packed.headers.get('content-encoding'), 'gzip', accept);
    assert.equal(packed.headers.get('vary'), 'accept-encoding');
    assert.equal(gunzipSync(Buffer.from(await packed.arrayBuffer())).toString(), expected, accept);
  }
  const older = await raw(`/api/sessions/${id}/context?tail=50&before=${rows[29]}`, { headers: { cookie, 'accept-encoding': 'gzip' } });
  assert.equal(older.headers.get('content-encoding'), 'gzip');
  assert.equal(JSON.parse(gunzipSync(Buffer.from(await older.arrayBuffer())).toString()).context.entryIds.length, 29);
  for (const accept of ['identity', 'gzip;q=0']) {
    const refused = await raw(`/api/sessions/${id}?tail=50`, { headers: { cookie, 'accept-encoding': accept } });
    assert.equal(refused.headers.get('content-encoding'), null, accept);
    assert.equal(await refused.text(), expected, accept);
  }
  const small = await raw(`/api/sessions/${id}/context?tail=1&before=${rows[29]}`, { headers: { cookie, 'accept-encoding': 'gzip' } });
  assert.equal(small.headers.get('content-encoding'), null);
  assert.equal(JSON.parse(await small.text()).context.entryIds[0], rows[28]);
});

test('a session\'s read names every turn, an earlier page none', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const rows = await seedHistory(state, id, Array.from({ length: 12 }, (_, n): [string, unknown[]] =>
    [n % 3 ? 'assistant' : 'user', text(`第 ${n} 条`)]));
  const get = (path: string) => raw(`/api/sessions/${id}${path}`, { headers: { cookie } });
  const read = await jsonOf(await get('?tail=1'));
  assert.deepEqual(read.context.entryIds, [rows[11]]);
  assert.deepEqual(read.turns, [0, 3, 6, 9].map(n => ({ entryId: rows[n], text: `第 ${n} 条` })));
  const older = await jsonOf(await get(`/context?tail=1&before=${rows[11]}&from=${rows[3]}`));
  assert.deepEqual(older.context.entryIds, rows.slice(3, 11));
  assert.equal(older.context.hasMore, true);
  assert.equal('turns' in older, false);
  assert.equal((await get(`/context?before=${rows[11]}&from=../bad`)).status, 400);
  const missing = await get(`/context?before=${rows[11]}&from=missing-row`);
  assert.deepEqual([missing.status, (await jsonOf(missing)).error], [404, 'History cursor was not found.']);
  const { turns, entryIds } = await api.history(id, rows[11], 1, rows[3]);
  assert.deepEqual([turns, entryIds], [undefined, rows.slice(3, 11)]);
  assert.deepEqual((await api.history(id)).turns, read.turns);
});

test('the host root redirects to the page, keeping the query; other paths outside /app and /api stay 404', { timeout: 10_000 }, async t => {
  const { config } = await setup(t);
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  for (const method of ['GET', 'HEAD']) {
    const root = await raw('/', { method, redirect: 'manual' });
    assert.deepEqual([root.status, root.headers.get('location')], [302, '/app/'], method);
  }
  assert.equal((await raw('/?pair=abc', { redirect: 'manual' })).headers.get('location'), '/app/?pair=abc');
  assert.equal((await raw('/', { method: 'POST', redirect: 'manual' })).status, 404);
  assert.equal((await raw('/index.html', { redirect: 'manual' })).status, 404);
});

test('a message event names its history row, and a user message the page\'s send it echoes, live and read back', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('claude', workspace);
  const stream = await watch(api, id);
  await stream.next();
  await api.command(id, { type: 'prompt', message: 'hold' }, 'send-prompt-1');
  const prompt = (await stream.until('message_end')).message as Record<string, unknown>;
  assert.equal(prompt.requestId, 'send-prompt-1');
  await api.command(id, { type: 'prompt', message: '顺便看下日志', streamingBehavior: 'steer' }, 'send-steer-1');
  const { onEvent } = calls.starts[0];
  onEvent({ type: 'message_end', message: { role: 'user', content: '别处来的消息' } });
  const other = (await stream.until('message_end')).message as Record<string, unknown>;
  assert.equal(other.requestId, undefined);
  onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: '顺便看下日志' }] } });
  const steer = (await stream.until('message_end')).message as Record<string, unknown>;
  assert.equal(steer.requestId, 'send-steer-1');
  onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '看过了' }] } });
  const reply = (await stream.until('message_end')).message as Record<string, unknown>;
  assert.equal(reply.requestId, undefined);
  onEvent({ type: 'agent_settled' });
  await stream.until('agent_settled');
  const history = await api.history(id);
  const rows = history.messages.map(message => [message.entryId, message.role, message.text, message.requestId]);
  assert.deepEqual(rows, [[prompt.entryId, 'user', 'hold', 'send-prompt-1'], [other.entryId, 'user', '别处来的消息', undefined],
    [steer.entryId, 'user', '顺便看下日志', 'send-steer-1'], [reply.entryId, 'assistant', '看过了', undefined]]);
  assert.equal(new Set(rows.map(row => row[0])).size, 4);
  await stream.close();
});

test('tool history shares cursors with text and scopes reused native IDs to a turn', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const stream = await watch(api, id);
  await stream.next();
  await api.command(id, { type: 'prompt', message: 'hold' });
  await stream.until('message_end');
  const { onEvent, stateDir } = calls.starts[0];
  const identity = { toolCallId: '__proto__', toolName: 'Read' };
  onEvent({ type: 'tool_execution_start', ...identity, args: 'private-args' });
  const first = await stream.until('tool_execution_start');
  const pending = (await api.history(id)).tools[0];
  assert.deepEqual(pending, { entryId: pending.entryId, key: first.toolKey, name: 'Read', status: 'unknown' });
  onEvent({ type: 'tool_execution_update', ...identity, partialResult: 'private-partial' });
  assert.equal((await stream.until('tool_execution_update')).toolKey, first.toolKey);
  onEvent({ type: 'tool_execution_end', ...identity, toolName: 'Unrelated', isError: false, result: 'wrong-name' });
  onEvent({ type: 'tool_execution_end', ...identity, isError: false, result: {
    content: [{ type: 'image', data: 'private-image' }, { type: 'text', text: '\u0000🙂'.repeat(9_000) }],
    details: 'private-details',
  } });
  assert.equal((await stream.until('tool_execution_end')).toolKey, first.toolKey);
  onEvent({ type: 'tool_execution_end', ...identity, isError: true, result: 'duplicate-result' });
  await api.command(id, { type: 'abort' });
  assert.equal((await stream.until('agent_settled')).aborted, true);

  await api.command(id, { type: 'prompt', message: 'hold' });
  await stream.until('message_end');
  onEvent({ type: 'tool_execution_end', ...identity, isError: true, result: 'second turn' });
  const second = await stream.until('tool_execution_end');
  assert.notEqual(second.toolKey, first.toolKey);
  onEvent({ type: 'tool_execution_end', toolCallId: 'missing', toolName: 'Missing', isError: false });
  const missing = await stream.until('tool_execution_end');
  assert.equal(missing.isError, undefined);
  onEvent({ type: 'agent_settled' });
  await stream.until('agent_settled');
  onEvent({ type: 'tool_execution_end', ...identity, isError: false, result: 'late-result' });

  const history = await api.history(id);
  assert.deepEqual(history.messages.map(row => row.text), ['hold', 'hold']);
  assert.deepEqual(history.tools.map(({ key, status }) => [key, status]), [
    [first.toolKey, 'success'], [first.toolKey, 'success'], [second.toolKey, 'error'], [missing.toolKey, 'unknown'],
  ]);
  const [start, end, failed, unknown] = history.tools;
  assert.equal(failed.result, 'second turn');
  assert.equal(unknown.result, undefined);
  assert.equal(start.result, end.result);
  assert.match(end.result!, /^\[图片\][\s\S]*输出已截断/);
  assert.ok(Buffer.byteLength(JSON.stringify(end.result)) <= 4_096);
  const projection = await readFile(join(stateDir, '..', 'history.jsonl'), 'utf8');
  assert.ok(projection.trimEnd().split('\n').every(row => Buffer.byteLength(row) < 8 * 1024));
  assert.doesNotMatch(projection, /private-|wrong-name|duplicate-result|late-result/);

  const seen: string[] = [];
  let before: string | undefined;
  do {
    const resource = before ? `/context?tail=1&before=${before}` : '?tail=1';
    const response = await raw(`/api/sessions/${id}${resource}`, { headers: { cookie } });
    assert.equal(response.status, 200);
    const { context } = await jsonOf(response);
    assert.equal(context.entryIds.length, 1);
    assert.equal(context.messages.length, 1);
    assert.equal(context.oldestEntryId, context.entryIds[0]);
    assert.ok(!seen.includes(context.oldestEntryId));
    seen.unshift(context.oldestEntryId);
    if (context.oldestEntryId === start.entryId) {
      assert.equal(context.messages[0].toolKey, first.toolKey);
      assert.equal(context.messages[0].output, end.result);
    }
    before = context.hasMore ? context.oldestEntryId : undefined;
  } while (before);
  assert.deepEqual(seen, history.entryIds);
  await stream.close();
});

test('trusted proxy preserves public Host and Origin; cross-site writes and forged forwarding headers are refused', { timeout: 10_000 }, async t => {
  const { config, workspace, web, root } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api, raw, seen } = await serve(t, config, adapter);
  assert.equal((await raw('/api/sessions')).status, 401);
  assert.equal((await raw('/api/web-auth', { headers: { host: 'backend:30141', 'x-forwarded-host': 'station.test' } })).status, 403);
  assert.equal((await login(raw, { origin: 'https://evil.test', 'x-forwarded-origin': origin })).status, 403);
  const browser = { origin, 'sec-fetch-site': 'same-origin' };
  const res = await login(raw, browser);
  assert.equal(res.status, 200);
  assert.deepEqual(seen.at(-1), { host: 'station.test', origin });
  const setCookie = res.headers.get('set-cookie')!;
  assert.match(setCookie, /HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+; Secure/);
  const cookie = setCookie.split(';', 1)[0];
  const command = { method: 'POST', body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd: workspace }) };
  for (const headers of headerSets(
    { origin: 'https://evil.test', 'sec-fetch-site': 'cross-site' },
    { origin: 'https://other.station.test', 'sec-fetch-site': 'same-site' },
    { origin: 'null' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-site': 'same-origin' },
  )) {
    assert.equal((await raw('/api/agent/new', { ...command, headers: { 'content-type': 'application/json', cookie, ...headers } })).status, 403);
  }
  assert.equal((await raw('/api/agent/new', { ...command, headers: { ...browser, cookie, 'content-type': 'text/plain' } })).status, 415);
  assert.equal(calls.starts.length, 0);
  await api.authenticate(authorization);
  const session = await api.create('pi', workspace);
  const response = await raw('/api/stream', { headers: { cookie, 'sec-fetch-site': 'same-origin' } });
  const events = sse(response.body!);
  const { id: stream } = (await events.next()).value as Event;
  const watched = await raw(`/api/stream/${stream}/watch`, { method: 'POST', headers: { ...browser, cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ channel: 'logout', session: session.id }) });
  assert.equal(watched.status, 200);
  assert.equal(((await events.next()).value as Event).channel, 'logout');
  assert.equal((await raw('/api/web-auth', { method: 'DELETE', headers: { cookie, ...browser } })).status, 200);
  assert.equal((await events.next()).done, true);
  assert.equal((await raw('/api/sessions', { headers: { cookie } })).status, 401);
  const privateFile = join(root, 'private.txt');
  await writeFile(privateFile, 'private');
  await symlink(privateFile, join(web, 'escape.txt'));
  assert.equal((await raw('/app/escape.txt')).status, 404);
});

test('a refusal before any route says a write request wrote nothing, like the data routes\' refused writes', { timeout: 10_000 }, async t => {
  const { config } = await setup(t);
  config.origin = new URL(maintenanceOrigin);
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  const refused = { ok: false, outcome: 'refused' };
  const writes: [string, string, unknown][] = [
    ['POST', '/api/polyforge/prep', { wi: 'wi_x', profile: 'default', action: 'confirm' }],
    ['POST', '/api/polyforge/override', { wi: 'wi_x', profile: 'default', step: 'build' }],
    ['POST', '/api/polyforge/work-items', { title: 'x' }],
    ['POST', '/api/team-messages', { to: 'someone', text: 'x' }],
    ['PUT', '/api/workspaces/binding', { path: '/x', profile: 'default', projects: [], expectHash: 'absent' }],
  ];
  const send = (method: string, path: string, body: unknown, headers: Record<string, string>) =>
    raw(path, { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json', ...headers } });
  for (const [method, path, body] of writes) {
    const anonymous = await send(method, path, body, { origin: maintenanceOrigin });
    assert.equal(anonymous.status, 401, path);
    assert.deepEqual(await anonymous.json(), { error: '主机登录已失效，请重新登录。', accepted: false, ...refused }, path);
  }
  const foreign = await send('POST', '/api/polyforge/work-items', { title: 'x' }, { host: 'other.station.test', origin: maintenanceOrigin });
  assert.equal(foreign.status, 403);
  assert.deepEqual(await foreign.json(), { error: '请求的 Host 地址不属于此主机。', ...refused });
  const cookie = await stationCookie(raw);
  for (const [method, path, body] of writes) {
    const crossSite = await send(method, path, body, { cookie, origin: 'https://evil.test' });
    assert.equal(crossSite.status, 403, path);
    assert.deepEqual(await crossSite.json(), { error: '请求来源不被允许。', ...refused }, path);
  }
  await expectMaintenance(await maintenance(raw, cookie), true);
  for (const [method, path, body] of writes) {
    const held = await send(method, path, body, { cookie, origin: maintenanceOrigin });
    assert.equal(held.status, 409, path);
    assert.deepEqual(await held.json(), { error: '主机正在维护，请稍后再试。', accepted: false, ...refused }, path);
  }
  await expectMaintenance(await maintenance(raw, cookie, 'leave'), false);
  const read = await raw('/api/polyforge/cards', { headers: { origin: maintenanceOrigin } });
  assert.equal(read.status, 401);
  assert.deepEqual(await read.json(), { error: '主机登录已失效，请重新登录。', accepted: false });
});

test('Cell creation, token rotation and removal require an operator cookie, trusted Host and explicit same Origin', async t => {
  const { config, root, workspace } = await setup(t);
  const bin = join(root, 'fake-pf');
  const configHome = join(root, 'config');
  const pfStation = settingsStation(workspace, configHome);
  config.pf = bin;
  config.pfCalls = pfStation.pf;
  const environment = { XDG_CONFIG_HOME: configHome };
  const previous = { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
  Object.assign(process.env, environment);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const { raw } = await serve(t, config, fakeAdapter().adapter);
  const cookie = await stationCookie(raw);
  const intent = { kind: 'cell-add', id: 'second', server: 'https://second.example.test', apiKey: 'fixture-add-key' };
  const post = (headers: Record<string, string>) => raw('/api/settings/config', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(intent),
  });
  assert.equal((await post({ origin })).status, 401);
  for (const headers of headerSets(
    { cookie }, { cookie, origin: 'https://evil.test', 'x-forwarded-origin': origin },
    { cookie, origin, host: 'backend:30141', 'x-forwarded-host': 'station.test' },
    { cookie, origin, 'sec-fetch-site': 'same-site' },
  )) {
    const result = await post(headers);
    assert.equal(result.status, 403);
    assert.doesNotMatch(await result.text(), /fixture-add-key/);
  }
  assert.ok(!pfStation.seen.some(line => line.startsWith('|POST /profiles')));

  const settings = await raw('/api/settings', { headers: { cookie } });
  assert.equal(settings.status, 200);
  assert.equal((await jsonOf(settings)).canAddCells, true);
  const response = await post({ cookie, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  const body = await response.text();
  assert.doesNotMatch(body, /fixture-add-key|apiKey|api_key/);
  const result = JSON.parse(body);
  assert.equal(result.kind, 'cell-add');
  assert.equal(result.cell.id, intent.id);
  assert.equal(result.cell.heartbeat, 'ok');

  const rotation = { kind: 'cell-rotate-key', id: 'default', apiKey: 'fixture-rotated-key' };
  const rotate = (headers: Record<string, string>) => raw('/api/settings/config', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(rotation),
  });
  for (const headers of headerSets({ cookie }, { cookie, origin: 'https://evil.test' }, { cookie, origin, 'sec-fetch-site': 'cross-site' })) {
    assert.equal((await rotate(headers)).status, 403);
  }
  assert.ok(!existsSync(join(workspace, 'rotate-stdin.log')));
  const rotated = await rotate({ cookie, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(rotated.status, 200);
  const rotatedBody = await rotated.text();
  assert.doesNotMatch(rotatedBody, /fixture-rotated-key/);
  assert.deepEqual(JSON.parse(rotatedBody), { kind: 'cell-rotate-key', id: 'default', status: 'unchanged', detail: '' });
  assert.equal(await readFile(join(workspace, 'rotate-stdin.log'), 'utf8'), 'fixture-rotated-key\n');
  assert.deepEqual(pfStation.seen.slice(-2).map(line => line.replace(/ \{.*/, '')), ['|POST /profiles/default/verify-key', '|POST /profiles']);
  const after = await jsonOf(await raw('/api/settings', { headers: { cookie } }));
  assert.equal(after.version, JSON.parse(versionJSON()).version);
  assert.equal('capabilities' in after, false);

  const remove = (id: string, headers: Record<string, string>) => raw('/api/settings/config', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ kind: 'cell-remove', id }),
  });
  const removals = () => pfStation.seen.filter(line => line === '|POST /profiles {"profile":"second"}').length;
  const added = removals();
  for (const headers of headerSets({ cookie }, { cookie, origin: 'https://evil.test' }, { cookie, origin, 'sec-fetch-site': 'cross-site' })) {
    assert.equal((await remove('second', headers)).status, 403);
  }
  const refusedDefault = await remove('default', { cookie, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(refusedDefault.status, 400);
  assert.match((await jsonOf(refusedDefault)).error, /默认 AIHub 不能移除/);
  assert.equal(removals(), added);
  const removed = await remove('second', { cookie, origin, 'sec-fetch-site': 'same-origin' });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { kind: 'cell-remove', id: 'second' });
  assert.equal(removals(), added + 1);
});

test('a pending tool approval is refused when its project leaves the authorized workspace', { timeout: 10_000 }, async t => {
  const { config, root, workspace } = await setup(t);
  const cwd = join(workspace, 'project');
  const outside = join(root, 'outside');
  await mkdir(cwd);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', cwd);
  const events = await watch(api, id);
  await events.next();
  await api.command(id, { type: 'prompt', message: 'ask' });
  const dialog = await events.until('extension_ui_request');
  await rename(cwd, outside);
  await symlink(outside, cwd);
  const answer = { type: 'extension_ui_response', id: dialog.id, confirmed: true };
  assert.equal((await postAgent(raw, id, cookie, answer)).status, 403);
  assert.equal((await events.until('extension_ui_closed')).id, dialog.id);
  assert.deepEqual(calls.answers, []);
  assert.equal(calls.closes, 1);
  await events.close();
});

test('a background sub-agent known only after its call\'s receipt is saved with its card, and its end after the turn too', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('claude', workspace);
  const live = await watch(api, id);
  assert.equal((await live.next()).type, 'connected');
  await api.command(id, { type: 'prompt', message: 'hold' });
  await eventually(() => api.status(id), lease => lease.running);
  const emit = calls.starts.at(-1)!.onEvent;
  const identity = { toolCallId: 'toolu_lane', toolName: 'Agent' };
  const agent = (status: string) => ({ ...identity, type: 'subagent_update',
    agent: { status, toolCount: 0, tools: [], background: true, agentId: 'agent-lane', ...(status === 'running' ? {} : { result: '做完了' }) } });
  emit({ type: 'tool_execution_start', ...identity, args: { description: 'R2 lane FUSESSION', prompt: '去做', run_in_background: true } });
  emit({ type: 'tool_execution_end', ...identity, result: { content: [{ type: 'text', text: 'Async agent launched successfully.' }] }, isError: false });
  emit(agent('running'));
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: '已派出' }] } });
  emit({ type: 'agent_settled' });
  await eventually(() => api.status(id), lease => !lease.running);
  const card = async () => (await api.history(id)).tools.findLast(tool => tool.key && tool.name === 'Agent');
  assert.equal((await card())?.agent?.agentId, 'agent-lane');
  assert.equal((await card())?.args?.description, 'R2 lane FUSESSION');
  emit(agent('completed'));
  await eventually(async () => (await card())?.agent?.status, status => status === 'completed');
  await live.close();
});

test('the lease of an idle session says how much background work runs, so a page opening it watches for that work', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const live = await watch(api, id);
  assert.equal((await live.next()).type, 'connected');
  await api.command(id, { type: 'prompt', message: 'hold' });
  await eventually(() => api.status(id), lease => lease.running);
  const emit = calls.starts.at(-1)!.onEvent;
  const task = { type: 'background_task', taskId: 'lane-x', kind: 'agent', label: 'R2 lane X', status: 'running' };
  emit(task);
  emit({ type: 'agent_settled' });
  await eventually(() => api.status(id), lease => !lease.running);
  const lease = async () => (await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } })).json() as { background?: number };
  assert.equal((await lease()).background, 1);
  assert.deepEqual(await api.status(id), { running: false, awaiting: false, background: 1 });
  emit({ ...task, status: 'completed' });
  await eventually(lease, value => value.background === undefined);
  await live.close();
});

test('a steer the runtime refuses before writing is a typed 409 the page reads as a refusal with its reason', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const live = await watch(api, id);
  assert.equal((await live.next()).type, 'connected');
  await api.command(id, { type: 'prompt', message: 'hold' });
  await eventually(() => api.status(id), lease => lease.running);
  const refused = await postAgent(raw, id, cookie, { type: 'prompt', message: 'self-started', streamingBehavior: 'steer' });
  assert.equal(refused.status, 409);
  assert.deepEqual(await jsonOf(refused), {
    error: 'Claude started this turn by itself; it takes no message until it ends.', accepted: false, reason: 'claude-self-started' });
  await assert.rejects(api.command(id, { type: 'prompt', message: 'self-started', streamingBehavior: 'steer' }),
    (error: unknown) => error instanceof WriteRefused && error.message === '这一轮由 Claude 自行发起，暂不能插话；这一轮结束后自动发送。');
  assert.deepEqual(await api.status(id), { running: true, awaiting: false });
  await api.command(id, { type: 'prompt', message: '顺便看下日志', streamingBehavior: 'steer' });
  assert.deepEqual(calls.delivered, ['self-started', 'self-started', '顺便看下日志']);
  await live.close();
});

test('a steer the host cannot deliver now names why, and the page reads it as one that goes after the turn', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('claude', workspace);
  const live = await watch(api, id);
  assert.equal((await live.next()).type, 'connected');
  await api.command(id, { type: 'prompt', message: '你好' });
  await eventually(() => api.status(id), lease => !lease.running);
  const ended = await postAgent(raw, id, cookie, { type: 'prompt', message: '晚到的插话', streamingBehavior: 'steer' });
  assert.equal(ended.status, 409);
  assert.deepEqual(await jsonOf(ended), { error: 'The session cannot accept a message during this turn.', accepted: false, reason: 'turn-ended' });
  await assert.rejects(api.command(id, { type: 'prompt', message: '晚到的插话', streamingBehavior: 'steer' }),
    (error: unknown) => error instanceof TurnRefused && error.message === '这一轮刚结束；接着作为下一条消息自动发送。');
  await api.command(id, { type: 'prompt', message: 'ask' });
  await eventually(() => api.status(id), lease => lease.awaiting);
  const busy = await postAgent(raw, id, cookie, { type: 'prompt', message: '等回答时插话', streamingBehavior: 'steer' });
  assert.deepEqual([busy.status, (await jsonOf(busy)).reason], [409, 'turn-busy']);
  assert.deepEqual(calls.delivered, []);
  await live.close();
});

test('concurrent prompts have one writer; reconnect replays only the active dialog', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { promise, resolve } = Promise.withResolvers<void>();
  const { adapter, calls } = fakeAdapter({ onStart: () => promise });
  const { api } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('pi', workspace);
  const live = await watch(api, id);
  assert.equal((await live.next()).type, 'connected');
  const results = await Promise.allSettled([api.command(id, { type: 'prompt', message: 'ask' }), api.command(id, { type: 'prompt', message: 'ask' })]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1);
  assert.equal(calls.starts.length, 1);
  assert.deepEqual(await api.status(id), { running: true, awaiting: false });
  resolve();
  const dialog = await live.until('extension_ui_request');
  assert.notEqual(dialog.id, 'native-again');
  assert.deepEqual(await api.status(id), { running: true, awaiting: true });
  await live.close();
  const resumed = await watch(api, id);
  const hello = await resumed.next() as Record<string, unknown>;
  assert.deepEqual(hello, { type: 'connected', sessionId: id, isStreaming: true, epoch: hello.epoch, seq: hello.seq, resumed: false });
  assert.deepEqual(await resumed.next(), dialog);
  await assert.rejects(api.command(id, { type: 'extension_ui_response', id: String(dialog.id), value: 'bad' }));
  const answer = { type: 'extension_ui_response' as const, id: String(dialog.id), confirmed: false };
  await api.command(id, answer);
  await resumed.until('prompt_done');
  assert.deepEqual(calls.answers, [['native-again', { confirmed: false }]]);
  await api.command(id, { type: 'prompt', message: 'ask' });
  const nextDialog = await resumed.until('extension_ui_request');
  assert.notEqual(nextDialog.id, dialog.id);
  await assert.rejects(api.command(id, answer));
  await api.command(id, { type: 'abort' });
  assert.equal((await resumed.until('agent_settled')).aborted, true);
  assert.equal(calls.aborts, 1);
  assert.equal((await api.status(id)).awaiting, false);
  await resumed.close();
});

test('explicit resume preserves interrupted restart history and shares startup with concurrent commands', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const first = fakeAdapter();
  const one = await serve(t, config, first.adapter);
  await one.api.authenticate(authorization);
  const { id } = await one.api.create('pi', workspace);
  const stream = await watch(one.api, id);
  await stream.next();
  await one.api.command(id, { type: 'prompt', message: 'hold' });
  await stream.until('message_end');
  const { stateDir, onEvent } = first.calls.starts[0];
  const identity = { toolCallId: 'reused', toolName: 'read' };
  onEvent({ type: 'tool_execution_end', toolCallId: 'done', toolName: 'read', isError: false, result: 'completed before restart' });
  await stream.until('tool_execution_end');
  onEvent({ type: 'tool_execution_start', ...identity });
  const unfinished = await stream.until('tool_execution_start');
  const originalHistory = await one.api.history(id);
  const native = join(stateDir, 'native.jsonl');
  await writeFile(native, 'native fixture\n');
  await stream.close();
  await one.close();
  assert.equal(first.calls.closes, 1);
  const projection = join(stateDir, '..', 'history.jsonl');
  await appendFile(projection, '{"torn":');
  const beforeResume = await readFile(projection, 'utf8');
  const gate = Promise.withResolvers<void>();
  const starting = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const second = fakeAdapter({ onStart: () => { starting.resolve(); return gate.promise; } });
  const two = await serve(t, config, second.adapter);
  teardowns.get(t)!.push(() => gate.resolve());
  await two.api.authenticate(authorization);
  const cookie = await stationCookie(two.raw);
  const lease = async () => (await two.raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } })).json();
  const sessions = async () => jsonOf(await two.raw('/api/sessions', { headers: { cookie } }));
  const interrupted = { success: true, running: false, awaitingInput: false, interrupted: true };
  assert.deepEqual(await lease(), interrupted);
  assert.equal((await sessions()).sessions[0].interrupted, true);
  const history = await two.api.history(id);
  assert.deepEqual(history, originalHistory);
  assert.deepEqual(history.messages.map(row => row.text), ['hold']);
  assert.deepEqual(history.tools.map(({ status, result }) => [status, result]), [
    ['success', 'completed before restart'], ['unknown', undefined],
  ]);
  const events = await watch(two.api, id);
  assert.equal((await events.next()).isStreaming, false);
  assert.equal((await resume(two.raw, id)).status, 401);
  assert.equal((await resume(two.raw, 'missing', cookie)).status, 404);
  assert.equal(second.calls.starts.length, 0);

  const opening = resume(two.raw, id, cookie);
  const duplicate = resume(two.raw, id, cookie);
  await starting.promise;
  await assert.rejects(two.api.command(id, { type: 'prompt', message: 'too early' }), busy);
  await two.api.command(id, { type: 'abort' });
  assert.deepEqual(await lease(), interrupted);
  gate.resolve();
  for (const response of await Promise.all([opening, duplicate, resume(two.raw, id, cookie)])) {
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { success: true });
  }
  assert.equal(second.calls.starts.length, 1);
  assert.deepEqual(second.calls.prompts, []);
  assert.equal(second.calls.aborts, 0);
  assert.equal(second.calls.starts[0].stateDir, stateDir);
  assert.equal(await readFile(native, 'utf8'), 'native fixture\n');
  assert.equal(await readFile(projection, 'utf8'), beforeResume);
  assert.deepEqual(await two.api.history(id), history);
  assert.deepEqual(await lease(), interrupted);
  await events.close();
  await two.close();

  const third = fakeAdapter();
  const three = await serve(t, config, third.adapter);
  await three.api.authenticate(authorization);
  const continued = await watch(three.api, id);
  assert.equal((await continued.next()).isStreaming, false);
  assert.equal(third.calls.starts.length, 0);
  await three.api.command(id, { type: 'prompt', message: 'hold' });
  await continued.until('message_end');
  third.calls.starts[0].onEvent({ type: 'tool_execution_end', ...identity, isError: false, result: 'completed after restart' });
  const completed = await continued.until('tool_execution_end');
  assert.notEqual(completed.toolKey, unfinished.toolKey);
  await three.api.command(id, { type: 'abort' });
  await continued.until('agent_settled');
  await three.api.command(id, { type: 'prompt', message: 'continue' });
  await continued.until('agent_settled');
  assert.equal(third.calls.starts[0].stateDir, stateDir);
  assert.equal(await readFile(native, 'utf8'), 'native fixture\n');
  const afterRestart = await three.api.history(id);
  assert.deepEqual(afterRestart.messages.map(row => row.text), ['hold', 'hold', 'continue', '收到\n[图片]']);
  assert.deepEqual(afterRestart.tools.slice(0, 2), history.tools);
  assert.equal(afterRestart.tools[2].result, 'completed after restart');
  assert.doesNotMatch(await readFile(projection, 'utf8'), /"torn"/);
  const after = await stationCookie(three.raw);
  assert.equal((await jsonOf(await three.raw('/api/sessions', { headers: { cookie: after } }))).sessions[0].interrupted, false);
  await continued.close();
});

test('resume joins prompt startup and an abort before dispatch sends no native command', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const gate = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const { adapter, calls } = fakeAdapter({ onStart: () => gate.promise });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const events = await watch(api, id);
  await events.next();
  await api.command(id, { type: 'prompt', message: 'not sent' });
  const opening = resume(raw, id, cookie);
  await api.command(id, { type: 'abort' });
  gate.resolve();
  assert.equal((await opening).status, 200);
  assert.deepEqual(await events.next(), { type: 'prompt_done', aborted: true });
  assert.deepEqual(calls.prompts, []);
  assert.equal(calls.aborts, 0);
  assert.deepEqual((await api.history(id)).messages, []);
  await api.command(id, { type: 'prompt', message: 'after abort' });
  await events.until('agent_settled');
  assert.deepEqual(calls.prompts, ['after abort']);
  assert.equal(calls.starts.length, 1);
  await events.close();
});

test('resumed native turns use scoped permission requests and can be aborted during startup', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const gate = Promise.withResolvers<void>();
  const starting = Promise.withResolvers<void>();
  t.after(() => gate.resolve());
  const { adapter, calls } = fakeAdapter({ onStart: () => { starting.resolve(); return gate.promise; } });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const events = await watch(api, id);
  await events.next();
  const opening = resume(raw, id, cookie);
  await starting.promise;
  const { onEvent } = calls.starts[0];
  const ask = () => {
    onEvent({ type: 'agent_start' });
    onEvent({ type: 'extension_ui_request', id: 'native-again', method: 'confirm', title: 'Continue?', message: 'Proceed?' });
  };
  ask();
  const first = await events.until('extension_ui_request');
  assert.deepEqual(await api.status(id), { running: true, awaiting: true });
  const reconnect = await watch(api, id);
  assert.equal((await reconnect.next()).isStreaming, true);
  assert.deepEqual(await reconnect.next(), first);
  const aborts = [api.command(id, { type: 'abort' }), api.command(id, { type: 'abort' })];
  await Promise.race(aborts);
  await assert.rejects(api.command(id, { type: 'prompt', message: 'too early' }), busy);
  gate.resolve();
  assert.equal((await opening).status, 200);
  await Promise.all(aborts);
  assert.equal((await events.until('agent_settled')).aborted, true);
  assert.equal(calls.aborts, 1);
  assert.deepEqual(await api.status(id), { running: false, awaiting: false });

  ask();
  const dialog = await events.until('extension_ui_request');
  assert.notEqual(dialog.id, first.id);
  assert.notEqual(dialog.id, 'native-again');
  assert.equal((await resume(raw, id, cookie)).status, 200);
  const stale = await postAgent(raw, id, cookie, { type: 'extension_ui_response', id: first.id, confirmed: true });
  assert.equal(stale.status, 409);
  onEvent({ type: 'message_end', message: { role: 'assistant', content: 'native output' } });
  await api.command(id, { type: 'extension_ui_response', id: String(dialog.id), confirmed: false });
  await events.until('prompt_done');
  assert.deepEqual(calls.answers, [['native-again', { confirmed: false }]]);
  assert.deepEqual(calls.prompts, []);
  assert.equal(calls.starts.length, 1);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['native output']);
  assert.deepEqual(await api.status(id), { running: false, awaiting: false });
  await events.close();
  await reconnect.close();
});

test('failed resume releases startup without recording a prompt or changing history', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  let fail = true;
  const { adapter, calls } = fakeAdapter({ onStart: async () => {
    if (fail) throw new Error('private adapter diagnostic');
  } });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const response = await resume(raw, id, cookie);
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'Could not start the session runtime.', accepted: false });
  const lease = await (await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } })).json();
  assert.deepEqual(lease, { success: true, running: false, awaitingInput: false, interrupted: false });
  fail = false;
  assert.equal((await resume(raw, id, cookie)).status, 200);
  assert.equal(calls.starts.length, 2);
  assert.deepEqual(calls.prompts, []);
  assert.deepEqual((await api.history(id)).messages, []);
});

test('a startup refusal preserves the absence of an interrupted turn', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter({ onStart: async () => { throw new Error('fixture refuses startup'); } });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const events = await watch(api, id);
  await events.next();
  await api.command(id, { type: 'prompt', message: 'not sent' });
  assert.match(String((await events.until('prompt_error')).errorMessage), /Could not start/);
  assert.equal((await events.until('prompt_done')).interrupted, false);
  assert.equal((await jsonOf(await raw('/api/sessions', { headers: { cookie } }))).sessions[0].interrupted, false);
  assert.deepEqual(calls.prompts, []);
  await events.close();
});

test('a start the service itself refuses keeps its status and reason: a saved Effort the model no longer supports is a 409 that says so', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const claude = fakeAdapter();
  let efforts = ['low', 'high'];
  claude.adapter.catalog = async () => ({ models: [{ id: 'fixture-model', name: 'Fixture', efforts }], defaultModel: { id: 'fixture-model' } });
  const { api, raw } = await serve(t, config, fakeAdapter().adapter, claude.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const save = (field: string, value: string) => raw('/api/settings/session-defaults', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'claude', field, value }) });
  assert.equal((await save('model', 'fixture-model')).status, 200);
  assert.equal((await save('effort', 'high')).status, 200);
  const { id } = await api.create('claude', workspace);
  efforts = ['low'];
  const response = await resume(raw, id, cookie);
  assert.equal(response.status, 409);
  assert.deepEqual(await response.json(), { error: '主机未报告当前模型支持此 Effort。', accepted: false });
  const events = await watch(api, id);
  await events.next();
  await api.command(id, { type: 'prompt', message: 'not sent' });
  assert.equal((await events.until('prompt_error')).errorMessage, '主机未报告当前模型支持此 Effort。');
  await events.close();
  assert.equal(claude.calls.starts.length, 0);
});

function testHome(t: TestContext, root: string): string {
  const home = join(root, 'home');
  const previous = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.HOME;
    else process.env.HOME = previous;
  });
  return home;
}

test('deleting an idle session with a live runtime waits for the runtime to exit before removing its files', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  const home = testHome(t, root);
  const seen: string[] = [];
  let transcript = '';
  let sessionDir = '';
  const look = (when: string) => seen.push(`${when}: transcript ${existsSync(transcript)}, session ${existsSync(sessionDir)}`);
  const fake = fakeAdapter();
  const start = fake.adapter.start;
  fake.adapter.start = async input => {
    const runtime = await start(input);
    return { ...runtime, close() {
      look('close');
      setTimeout(() => { look('exit'); input.onExit(); }, 50);
    } };
  };
  const { api } = await serve(t, config, fakeAdapter().adapter, fake.adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('claude', workspace);
  const project = join(home, '.claude', 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  transcript = join(project, `${id}.jsonl`);
  sessionDir = join(state, 'sessions', id);
  await writeFile(transcript, '{}\n');
  const events = await watch(api, id);
  await events.until('connected');
  await api.command(id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  await events.close();
  assert.equal((await api.status(id)).running, false);
  await api.deleteSessionWithHistory(id);
  assert.deepEqual(seen, ['close: transcript true, session true', 'exit: transcript true, session true']);
  assert.equal(existsSync(transcript), false);
  assert.equal(existsSync(sessionDir), false);
});

test('deleting a Pi session removes its background commands\' logs and sub-agents\' records, after its runtime exited', { timeout: 10_000 }, async t => {
  const { config, root, workspace } = await setup(t);
  const home = testHome(t, root);
  const { api } = await serve(t, config, fakeAdapter({ exitOnClose: true }).adapter);
  await api.authenticate(authorization);
  const kept = await api.create('pi', workspace);
  const { id } = await api.create('pi', workspace);
  const data = join(home, '.pi', 'agent', 'polyforge');
  for (const session of [id, kept.id]) {
    await mkdir(join(data, 'bg-tasks', session, 'task-1'), { recursive: true });
    await writeFile(join(data, 'bg-tasks', session, 'task-1', 'log'), 'build output\n');
    await mkdir(join(data, 'subagents', session, 'agent-1'), { recursive: true });
    await writeFile(join(data, 'subagents', session, 'agent-1', 'agent.json'), '{}\n');
  }
  const events = await watch(api, id);
  await events.until('connected');
  await api.command(id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  await events.close();
  await api.deleteSessionWithHistory(id);
  assert.equal(existsSync(join(data, 'bg-tasks', id)), false);
  assert.equal(existsSync(join(data, 'subagents', id)), false);
  assert.equal(existsSync(join(data, 'bg-tasks', kept.id, 'task-1', 'log')), true);
  assert.equal(existsSync(join(data, 'subagents', kept.id, 'agent-1', 'agent.json')), true);
});

test('a retiring runtime holds the writer until exit and its stale events are ignored', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter: next, calls } = fakeAdapter();
  let old: RuntimeInput | undefined;
  let closeCalls = 0;
  const adapter: Adapter = {
    available: next.available,
    async start(input) {
      if (old) return next.start(input);
      old = input;
      return {
        async prompt() { throw new Error('fixture failure'); },
        async abort() {},
        close() { closeCalls++; },
      };
    },
  };
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const events = await watch(api, id);
  await events.next();
  await api.command(id, { type: 'prompt', message: 'fail' });
  await events.until('prompt_error');
  assert.equal((await events.until('prompt_done')).interrupted, true);
  assert.equal(closeCalls, 1);
  await assert.rejects(api.command(id, { type: 'prompt', message: 'too early' }), busy);
  assert.equal((await resume(raw, id, cookie)).status, 409);
  assert.equal(calls.starts.length, 0);
  old!.onExit();
  assert.equal((await resume(raw, id, cookie)).status, 200);
  await api.command(id, { type: 'prompt', message: 'continue' });
  old!.onEvent({ type: 'message_end', message: { role: 'assistant', content: 'stale' } });
  await events.until('agent_settled');
  assert.equal(calls.starts.length, 1);
  assert.deepEqual((await api.history(id)).messages.map(row => row.text), ['continue', '收到\n[图片]']);
  await events.close();
});

test('cwd is constrained at creation and checked again before runtime startup', { timeout: 10_000 }, async t => {
  const { config, root, workspace } = await setup(t);
  const outside = join(root, 'work-tail');
  const project = join(workspace, 'project');
  await mkdir(outside);
  await mkdir(project);
  await symlink(outside, join(workspace, 'escape'));
  const { adapter, calls } = fakeAdapter();
  const { api, raw } = await serve(t, config, adapter, fakeAdapter({ available: false }).adapter);
  await api.authenticate(authorization);
  await assert.rejects(api.create('claude', workspace), /503/);
  await assert.rejects(api.create('pi', outside), /403/);
  await assert.rejects(api.create('pi', join(workspace, 'escape')), /403/);
  const { id } = await api.create('pi', project);
  await rm(project, { recursive: true });
  await symlink(outside, project);
  await assert.rejects(api.command(id, { type: 'prompt', message: 'outside' }), /no longer authorized/);
  const cookie = await stationCookie(raw);
  assert.equal((await resume(raw, id, cookie)).status, 403);
  assert.equal((await fork(raw, id, cookie, 'row')).status, 403);
  assert.equal((await edit(raw, id, cookie, 'row')).status, 403);
  assert.equal(calls.starts.length, 0);
});

test('configuration requires a password and an HTTP or HTTPS origin on any host name', async t => {
  const { workspace, state } = await setup(t);
  const env = { PF_STATION_PASSWORD: password, PF_STATION_WORKSPACE: workspace, PF_STATION_STATE: state };
  assert.throws(() => readConfig({}), /PF_STATION_PASSWORD/);
  assert.throws(() => readConfig(env), /PF_STATION_ORIGIN/);
  for (const bad of ['https://station.test/../', 'http://station.test/app', 'http://user:pw@station.test', 'ftp://station.test',
    'http://station.test?x=1', 'station.test']) {
    assert.throws(() => readConfig({ ...env, PF_STATION_ORIGIN: bad }), /PF_STATION_ORIGIN/, bad);
  }
  const result = readConfig({ ...env, PF_STATION_ORIGIN: 'http://127.0.0.1:30141' });
  assert.equal(result.host, '127.0.0.1');
  assert.equal(result.port, 30141);
  const remote = readConfig({ ...env, PF_STATION_ORIGIN: 'http://office.example.test:30141', PF_STATION_HOST: '0.0.0.0' });
  assert.equal(remote.origin.origin, 'http://office.example.test:30141');
  assert.equal(readConfig({ ...env, PF_STATION_ORIGIN: 'http://192.168.1.20:8080/' }).origin.host, '192.168.1.20:8080');
});

test('over plain HTTP the login cookie has no Secure flag, and Host and Origin are still checked', { timeout: 10_000 }, async t => {
  const { workspace, state, root } = await setup(t);
  const httpOrigin = 'http://office.example.test:30141';
  const config = readConfig({ PF_STATION_PASSWORD: password, PF_STATION_ORIGIN: httpOrigin, PF_STATION_STATE: state,
    PF_STATION_WORKSPACE: workspace, PF_STATION_PF: join(root, 'absent-pf'), PF_STATION_HOST: '0.0.0.0' });
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  const browser = { origin: httpOrigin, 'sec-fetch-site': 'same-origin' };
  assert.equal((await login(raw, { ...browser, host: 'other.example.test:30141' })).status, 403);
  assert.equal((await login(raw, { origin: 'http://evil.test', 'sec-fetch-site': 'cross-site' })).status, 403);
  const res = await login(raw, browser);
  assert.equal(res.status, 200);
  const [setCookie, portCookie] = res.headers.getSetCookie();
  assert.match(setCookie, /^pi_web_session=[^;]+; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  assert.equal(portCookie, setCookie.replace(/^pi_web_session=/, 'pi_web_session_30141='));
  const cookie = setCookie.split(';', 1)[0];
  assert.equal((await raw('/api/sessions', { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await raw('/api/sessions', { headers: { cookie, host: 'office.example.test' } })).status, 403);
  assert.equal((await raw('/api/sessions', { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);
  const logout = await raw('/api/web-auth', { method: 'DELETE', headers: { cookie, ...browser } });
  assert.deepEqual(logout.headers.getSetCookie(), ['pi_web_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0',
    'pi_web_session_30141=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0']);
});

test('sessions carry their registered workspace and the general flag; new sessions need the root or a registered workspace', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  const project = join(workspace, 'project');
  const unregistered = join(workspace, 'loose');
  for (const dir of [join(project, 'src'), unregistered, join(root, 'outside')]) await mkdir(dir, { recursive: true });
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const general = await api.create('pi', workspace);
  const inside = await api.create('claude', join(project, 'src'));
  await assert.rejects(api.create('pi', unregistered), /403/);
  await assert.rejects(api.create('pi', join(root, 'outside')), /403/);
  await assert.rejects(api.create('pi', join(workspace, 'missing')), /403/);
  const earlier = new SessionStore(state).create('pi', unregistered);
  const restarted = await serve(t, config, fakeAdapter().adapter);
  const list = await jsonOf(await restarted.raw('/api/sessions', { headers: { cookie } }));
  const rows = new Map(list.sessions.map((row: { id: string; workspace: string | null; general: boolean }) => [row.id, [row.workspace, row.general]]));
  assert.deepEqual(rows.get(general.id), [null, true]);
  assert.deepEqual(rows.get(inside.id), [project, false]);
  assert.deepEqual(rows.get(earlier.id), [null, false]);
  assert.equal(list.defaultCwd, workspace);
});

test('an unused session is deleted with its directory and stream; a used, running or missing one is refused and kept', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw, close } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const remove = (id: string, query = '') => raw(`/api/sessions/${id}${query}`, { method: 'DELETE', headers: { cookie } });
  const refused = async (response: Response, status: number, error: string, extra = {}) => {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error, ...extra, ok: false, outcome: 'refused' });
  };
  const listed = async () => (await api.list()).sessions.map(row => row.id);

  const unused = await api.create('pi', workspace);
  const page = await pageStream(raw, cookie);
  t.after(() => page.close());
  assert.equal((await page.post('watch', { channel: 'unused', session: unused.id })).status, 200);
  const hello = (await page.frames.next()).value as { channel: string; event: Record<string, unknown> };
  assert.deepEqual(hello, { channel: 'unused', event: { type: 'connected', sessionId: unused.id, isStreaming: false, epoch: hello.event.epoch, seq: 0, resumed: false } });
  await api.deleteSession(unused.id);
  assert.deepEqual((await page.frames.next()).value, { channel: 'unused', end: true });
  assert.equal(existsSync(join(state, 'sessions', unused.id)), false);
  assert.deepEqual((await readdir(join(state, 'sessions'))).filter(name => name.startsWith('.removed-')), []);
  assert.equal((await listed()).includes(unused.id), false);
  await refused(await remove(unused.id), 404, 'Session not found.');
  await assert.rejects(api.deleteSession(unused.id), (error: Error) => error instanceof WriteRefused && error.message === 'Session not found.');

  const used = await api.create('pi', workspace);
  const events = await watch(api, used.id);
  await events.until('connected');
  await api.command(used.id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  await refused(await remove(used.id), 409, '会话已有消息，不能删除。');
  await assert.rejects(api.deleteSession(used.id), (error: Error) => error instanceof WriteRefused && /已有消息/.test(error.message));

  const running = await api.create('pi', workspace);
  const runningEvents = await watch(api, running.id);
  await runningEvents.until('connected');
  await api.command(running.id, { type: 'prompt', message: 'hold' });
  await refused(await remove(running.id), 409, '会话正在运行，不能删除。');
  await api.command(running.id, { type: 'abort' });
  await runningEvents.until('agent_settled');

  const idle = await api.create('claude', workspace);
  await refused(await remove(idle.id, '?force=1'), 400, '删除会话不接受查询参数。');
  await expectMaintenance(await maintenance(raw, cookie, 'enter', { origin }), true);
  await refused(await remove(idle.id), 409, '主机正在维护，请稍后再试。', { accepted: false });
  await expectMaintenance(await maintenance(raw, cookie, 'leave', { origin }), false);
  assert.deepEqual(new Set(await listed()), new Set([used.id, running.id, idle.id]));
  await events.close();
  await runningEvents.close();

  await close();
  const restarted = await serve(t, config, fakeAdapter().adapter);
  await restarted.api.authenticate(authorization);
  assert.deepEqual(new Set((await restarted.api.list()).sessions.map(row => row.id)), new Set([used.id, running.id, idle.id]));
  await restarted.api.deleteSession(idle.id);
  assert.deepEqual(new Set((await restarted.api.list()).sessions.map(row => row.id)), new Set([used.id, running.id]));
});

test('a start removes the trash and staging directories a crash left behind and keeps every other entry', { timeout: 10_000 }, async t => {
  const { root, state, workspace } = await setup(t);
  const sessions = join(state, 'sessions');
  const store = new SessionStore(state);
  const kept = store.create('pi', workspace);
  const gone = store.create('pi', workspace);
  await mkdir(join(sessions, '.removed-abc123'));
  await rename(join(sessions, gone.id), join(sessions, '.removed-abc123', gone.id));
  const forked = store.stage('pi', workspace);
  await writeFile(join(forked.stateDir, 'transcript'), 'half a copy');
  const staged = basename(dirname(forked.stateDir));
  assert.match(staged, /^\.new-[A-Za-z0-9]{6}$/);
  for (const name of ['.removed-XY90zq', '.removed-stuck1', '.removed', '.removed-abc12', '.removed-abc1234', '.removed-ab_123',
    '.new-abc123', '.new-stuck1', '.new', '.new-abc12', '.new-abc1234', '.new-ab_123', 'new-abc123']) {
    await mkdir(join(sessions, name));
  }
  for (const name of ['.keep', '.removed-file01', '.new-file01']) await writeFile(join(sessions, name), '');
  await mkdir(join(root, 'outside'));
  await writeFile(join(root, 'outside', 'kept.txt'), 'kept');
  await symlink(join(root, 'outside'), join(sessions, '.removed-link01'));
  await symlink(join(root, 'outside'), join(sessions, '.new-link01'));
  const start = () => {
    const lines: string[] = [];
    const write = t.mock.method(process.stdout, 'write', (chunk: string) => { lines.push(chunk); return true; });
    try { return { store: new SessionStore(state), lines }; }
    finally { write.mock.restore(); }
  };

  const stuck = [join(sessions, '.removed-stuck1'), join(sessions, '.new-stuck1')];
  const rmSync = fsSync.rmSync;
  const intercept = t.mock.method(fsSync, 'rmSync', (path: fsSync.PathLike, options?: fsSync.RmOptions) => {
    if (stuck.includes(String(path))) throw Object.assign(new Error('injected removal failure'), { code: 'EBUSY' });
    return rmSync(path, options);
  });
  syncBuiltinESMExports();
  let first: ReturnType<typeof start>;
  try { first = start(); }
  finally {
    intercept.mock.restore();
    syncBuiltinESMExports();
  }
  assert.deepEqual(first.lines, ['Removed 2 of 3 leftover session trash directories.\n',
    'Removed 2 of 3 leftover session staging directories.\n']);
  assert.deepEqual([...first.store.sessions.keys()], [kept.id]);
  assert.equal(first.store.sessions.has(forked.id), false);
  const untouched = ['.keep', '.new', '.new-ab_123', '.new-abc12', '.new-abc1234', '.new-file01', '.new-link01', '.removed',
    '.removed-ab_123', '.removed-abc12', '.removed-abc1234', '.removed-file01', '.removed-link01', 'new-abc123', kept.id].sort();
  assert.deepEqual((await readdir(sessions)).sort(), [...untouched, '.new-stuck1', '.removed-stuck1'].sort());
  assert.equal(await readFile(join(root, 'outside', 'kept.txt'), 'utf8'), 'kept');

  assert.deepEqual(start().lines, ['Removed 1 of 1 leftover session trash directories.\n',
    'Removed 1 of 1 leftover session staging directories.\n']);
  assert.deepEqual(start().lines, []);
  assert.deepEqual((await readdir(sessions)).sort(), untouched);
  assert.deepEqual(await readdir(join(root, 'outside')), ['kept.txt']);
});

test('a Harness switch before the first message deletes the unused session, even with a terminal running in its directory, which keeps running', {
  timeout: 10_000,
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/bin/bash'),
}, async t => {
  const { config, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const page = await pageStream(raw, cookie);
  t.after(() => page.close());
  const shell = await page.post('shell', { channel: 'terminal', type: 'open', session: id, cols: 80, rows: 24 });
  assert.equal(shell.status, 200);
  const { id: switched } = await api.create('claude', workspace);
  const removed = await raw(`/api/sessions/${id}`, { method: 'DELETE', headers: { cookie } });
  assert.equal(removed.status, 200);
  assert.deepEqual(await removed.json(), { ok: true, sessionId: id });
  const { sessions } = await (await raw('/api/sessions', { headers: { cookie } })).json() as { sessions: { id: string }[] };
  const listed = sessions.map(session => session.id);
  assert.ok(listed.includes(switched) && !listed.includes(id), JSON.stringify(listed));
  assert.equal((await page.post('shell', { channel: 'terminal', type: 'input', data: "printf 'STILL_%s\\n' RUNNING; pwd\r" })).status, 200);
  let output = '';
  while (!output.replace(/\x1b\[\?2004[hl]/g, '').includes(`STILL_RUNNING\r\n${workspace}\r\n`)) {
    const { value, done } = await page.frames.next();
    assert.equal(done, false, `The stream ended after ${JSON.stringify(output)}`);
    const frame = value as Event;
    if (frame.channel !== 'terminal') continue;
    const event = frame.event as Event;
    assert.ok(event && event.type !== 'exit', JSON.stringify(frame));
    if (event.type === 'output') output += Buffer.from(event.data as string, 'base64').toString();
  }
});

test('a registered workspace is listed with its place id, which opens its files and a terminal below it without any session', {
  timeout: 10_000,
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/python3') || !existsSync('/bin/bash'),
}, async t => {
  const { config, workspace } = await setup(t);
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  const cookie = await stationCookie(raw);
  const [{ id, path }] = (await jsonOf(await raw('/api/workspaces', { headers: { cookie } }))).workspaces;
  assert.equal(path, join(workspace, 'project'));
  await mkdir(path, { recursive: true });
  const made = await raw(`/api/sessions/${id}/file-entry`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ parent: '', name: 'docs', kind: 'directory' }) });
  assert.equal(made.status, 201);
  const page = await pageStream(raw, cookie);
  t.after(() => page.close());
  assert.equal((await page.post('shell', { channel: 'terminal', type: 'open', session: id, path: 'docs', cols: 80, rows: 24 })).status, 200);
  assert.equal((await page.post('shell', { channel: 'terminal', type: 'input', data: 'pwd\r' })).status, 200);
  let output = '';
  while (!output.replace(/\x1b\[\?2004[hl]/g, '').includes(`${path}/docs\r\n`)) {
    const { value, done } = await page.frames.next();
    assert.equal(done, false, `The stream ended after ${JSON.stringify(output)}`);
    const event = (value as Event).event as Event | undefined;
    if (event?.type === 'output') output += Buffer.from(event.data as string, 'base64').toString();
  }
  assert.equal((await page.post('watch', { channel: 'watch', session: id })).status, 404);
});

test('workspace routes sit behind login, refuse writes during maintenance and report pf as unavailable without an engine', { timeout: 10_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  assert.equal((await raw('/api/workspaces')).status, 401);
  const cookie = await stationCookie(raw);
  const index = await jsonOf(await raw('/api/workspaces', { headers: { cookie } }));
  assert.equal(index.root, workspace);
  assert.equal(index.hostRoot, null);
  assert.deepEqual(index.workspaces, [{ id: workspacePlaceId(join(workspace, 'project')), path: join(workspace, 'project'), name: 'project', bindings: [] }]);
  assert.match(index.unavailable, /DAEMON-410: the station engine is not running/);
  await expectMaintenance(await maintenance(raw, cookie, 'enter', { origin }), true);
  await mkdir(join(workspace, 'next'));
  const register = await raw('/api/workspaces/register', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ path: join(workspace, 'next') }) });
  assert.equal(register.status, 409);
  assert.deepEqual((await jsonOf(await raw('/api/workspaces', { headers: { cookie } }))).workspaces.map((row: { name: string }) => row.name), ['project']);
});

test('the lane list and the editor need a host login, which a step agent never holds; retired AIHub workflow routes are absent', { timeout: 20_000 }, async t => {
  const { config } = await setup(t);
  const { raw } = await serve(t, config, fakeAdapter().adapter);
  const list = '/api/lanes';
  for (const path of [list, '/api/lanes/read?name=develop']) {
    const anonymous = await raw(path);
    assert.equal(anonymous.status, 401, path);
    assert.equal((await jsonOf(anonymous)).error, '主机登录已失效，请重新登录。', path);
  }
  const cookie = await stationCookie(raw);
  const listed = await raw(list, { headers: { cookie } });
  assert.equal(listed.status, 200);
  const body = await jsonOf(listed);
  assert.deepEqual([body.lanes.filter((l: { source: string }) => l.source === 'workspace'), body.hubs], [[], undefined]);
});

test('login cookies survive a restart in a 0600 file without the cookie or password, and a new password revokes them', { timeout: 10_000 }, async t => {
  const { config, state } = await setup(t);
  const first = await serve(t, config, fakeAdapter().adapter);
  const cookie = await stationCookie(first.raw);
  const loggedOut = await stationCookie(first.raw);
  assert.equal((await first.raw('/api/web-auth', { method: 'DELETE', headers: { cookie: loggedOut } })).status, 200);
  await first.close();
  const file = join(state, 'auth-sessions.json');
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const saved = await readFile(file, 'utf8');
  assert.ok(!saved.includes(cookie.split('=')[1]));
  assert.ok(!saved.includes(password));
  assert.equal(JSON.parse(saved).sessions.length, 1);

  const second = await serve(t, config, fakeAdapter().adapter);
  assert.equal((await second.raw('/api/sessions', { headers: { cookie } })).status, 200);
  assert.deepEqual(await (await second.raw('/api/web-auth', { headers: { cookie } })).json(), { enabled: true, authenticated: true });
  assert.equal((await second.raw('/api/sessions', { headers: { cookie: loggedOut } })).status, 401);
  await second.close();

  const third = await serve(t, { ...config, password: 'a different password' }, fakeAdapter().adapter);
  assert.equal((await third.raw('/api/sessions', { headers: { cookie } })).status, 401);
  await third.close();
  const fourth = await serve(t, config, fakeAdapter().adapter);
  assert.equal((await fourth.raw('/api/sessions', { headers: { cookie } })).status, 401);
});

test('the station links the Bundle skill for the harness sessions at start, and the health check names an operator entry it kept', { timeout: 10_000 }, async t => {
  const { root, config } = await setup(t);
  const home = join(root, 'home');
  const skill = join(root, 'components', 'releases', '11111111-1111-4111-8111-111111111111', 'station', 'skills', 'polyforge');
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, 'SKILL.md'), '---\nname: polyforge\n---\n');
  await mkdir(join(home, '.claude', 'skills', 'polyforge'), { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const { raw } = await serve(t, { ...config, skill }, fakeAdapter().adapter);
  const cookie = await stationCookie(raw);
  const settings = await jsonOf(await raw('/api/settings', { headers: { cookie } }));
  assert.equal('skill' in settings.issues, false);
  const headers = { cookie, 'content-type': 'application/json', origin: config.origin.origin };
  assert.equal((await raw('/api/host/health', { method: 'POST', headers, body: '{"action":"run"}' })).status, 200);
  const { run } = await eventually(async () => jsonOf(await raw('/api/host/health', { headers: { cookie } })), read => Boolean(read.run.skills));
  assert.deepEqual(run.skills, [{ skill: 'polyforge', place: '~/.claude/skills', outcome: 'kept' }]);
  assert.equal(await fs.readlink(join(home, '.pi', 'agent', 'skills', 'polyforge')), skill);
  assert.equal((await fs.lstat(join(home, '.claude', 'skills', 'polyforge'))).isDirectory(), true);
});

const skillNames = ['ticket-talk', 'output-format', 'lane-authoring', 'agent-authoring', 'skill-authoring', 'project-onboarding', 'polyforge', 'polyforge-feedback'];

async function skillRelease(root: string) {
  const station = join(root, 'components', 'releases', '11111111-1111-4111-8111-111111111111', 'station', 'skills');
  for (const name of skillNames) {
    await mkdir(join(station, name), { recursive: true });
    await writeFile(join(station, name, 'SKILL.md'), await readFile(new URL(`../../../skills/${name}/SKILL.md`, import.meta.url)));
  }
  return join(station, 'polyforge');
}

test('skills are readable and editable only after login, with versions and an editing session that stays off lists', { timeout: 20_000 }, async t => {
  const { root, config, state } = await setup(t);
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const skill = await skillRelease(root);
  const { raw } = await serve(t, { ...config, skill }, fakeAdapter({ exitOnClose: true }).adapter);
  const list = (cookie?: string) => raw('/api/settings/skills', { headers: cookie ? { cookie } : {} });
  const post = (url: string, cookie: string, body: unknown) => raw(url, {
    method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  assert.equal((await list()).status, 401);
  assert.equal((await raw('/api/settings/skills/ticket-talk/versions')).status, 401);
  const cookie = await stationCookie(raw);
  const initial = await jsonOf(await list(cookie)) as { skills: { id: string; fixed?: string }[]; drafts: unknown[] };
  assert.deepEqual(initial.skills.map(({ id }) => id), skillNames);
  assert.deepEqual(initial.skills.filter(row => !row.fixed).map(({ id }) => id), skillNames.slice(0, 6));
  const fixed = initial.skills.find(row => row.id === 'polyforge')!;
  assert.ok(fixed.fixed);
  const refused = await post('/api/settings/skills', cookie, { action: 'draft', id: 'polyforge' });
  assert.equal(refused.status, 409);
  assert.equal((await refused.json() as { error: string }).error, fixed.fixed);

  const opened = await jsonOf(await post('/api/settings/skills', cookie, { action: 'draft', id: 'ticket-talk' }));
  assert.equal(opened.saved, 'ticket-talk');
  assert.deepEqual(opened.drafts, [{ id: 'ticket-talk', text: (await readFile(new URL('../../../skills/ticket-talk/SKILL.md', import.meta.url), 'utf8')).split('---\n\n').slice(1).join('---\n\n'), untouched: true }]);
  const changed = await jsonOf(await post('/api/settings/skills', cookie, { action: 'draft-change', id: 'ticket-talk', text: '我改过的正文\n' }));
  assert.equal(changed.drafts[0].text, '我改过的正文\n');
  const saved = await jsonOf(await post('/api/settings/skills', cookie, { action: 'draft-save', id: 'ticket-talk' }));
  assert.equal(saved.saved, 'ticket-talk');
  assert.equal(saved.skills.find((row: { id: string }) => row.id === 'ticket-talk').text, '我改过的正文\n');
  const versions = await jsonOf(await raw('/api/settings/skills/ticket-talk/versions', { headers: { cookie } }));
  assert.deepEqual(versions.versions.map(({ text }: { text: { text: string } }) => text), [{ text: '我改过的正文\n' }]);
  assert.ok(versions.versions[0].changes.length > 0);
  assert.equal((await raw('/api/settings/skills/gone/versions', { headers: { cookie } })).status, 404);

  await post('/api/settings/skills', cookie, { action: 'draft', id: 'ticket-talk' });
  const editing = await jsonOf(await postAgent(raw, 'new', cookie, { type: 'ensure_session', skill: 'ticket-talk' }));
  const cwd = join(state, 'skill-drafts', 'ticket-talk');
  assert.equal(editing.cwd, cwd);
  const meta = JSON.parse(await readFile(join(state, 'sessions', editing.sessionId as string, 'meta.json'), 'utf8'));
  assert.deepEqual([meta.agent.id, meta.agent.prompt, meta.agent.name], ['skill-authoring', SKILL_DRAFT_RULES, '编辑技能']);
  assert.equal((await jsonOf(await raw('/api/sessions', { headers: { cookie } }))).sessions.some((row: { id: string }) => row.id === editing.sessionId), false);
  await post('/api/settings/skills', cookie, { action: 'draft-change', id: 'ticket-talk', text: '二\n' });
  await post('/api/settings/skills', cookie, { action: 'draft-save', id: 'ticket-talk' });
  assert.equal(JSON.parse(await readFile(join(state, 'sessions', editing.sessionId as string, 'meta.json'), 'utf8')).archived, true);

  await post('/api/settings/skills', cookie, { action: 'draft', id: 'ticket-talk' });
  await post('/api/settings/skills', cookie, { action: 'draft-change', id: 'ticket-talk', text: '三\n' });
  const changedUse = await jsonOf(await post('/api/settings/skills', cookie, { action: 'use', id: 'ticket-talk' }));
  assert.equal(changedUse.drafts[0].moved, true);
  const refusedSave = await post('/api/settings/skills', cookie, { action: 'draft-save', id: 'ticket-talk' });
  assert.equal(refusedSave.status, 409);
  assert.equal((await refusedSave.json() as { error: string }).error, '开始编辑以后，在用的内容换过了，没有保存。');
  const anyway = await jsonOf(await post('/api/settings/skills', cookie, { action: 'draft-save', id: 'ticket-talk', anyway: true }));
  assert.equal(anyway.skills.find((row: { id: string }) => row.id === 'ticket-talk').text, '三\n');
});

test('the health check reads the latest skill link result after a save', { timeout: 20_000 }, async t => {
  const { root, config } = await setup(t);
  const home = join(root, 'home');
  await mkdir(home, { recursive: true });
  const previousHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  });
  const skill = await skillRelease(root);
  const { raw } = await serve(t, { ...config, skill }, fakeAdapter().adapter);
  const cookie = await stationCookie(raw);
  const target = join(home, '.pi', 'agent', 'skills', 'ticket-talk');
  await eventually(async () => { try { return await fs.readlink(target); } catch { return ''; } }, value => value.endsWith('station/skills/ticket-talk'));
  const linked = join(home, '.pi', 'agent', 'skills');
  await eventually(async () => {
    try {
      await rm(linked, { recursive: true, force: true });
      await writeFile(linked, 'not a directory\n');
      return true;
    } catch { return false; }
  }, replaced => replaced);
  const headers = { cookie, 'content-type': 'application/json' };
  const healthHeaders = { ...headers, origin: config.origin.origin };
  await raw('/api/settings/skills', { method: 'POST', headers, body: JSON.stringify({ action: 'draft', id: 'ticket-talk' }) });
  await raw('/api/settings/skills', { method: 'POST', headers, body: JSON.stringify({ action: 'draft-change', id: 'ticket-talk', text: '改\n' }) });
  await raw('/api/settings/skills', { method: 'POST', headers, body: JSON.stringify({ action: 'draft-save', id: 'ticket-talk' }) });
  assert.equal((await raw('/api/host/health', { method: 'POST', headers: healthHeaders, body: '{"action":"run"}' })).status, 200);
  const { run } = await eventually(async () => jsonOf(await raw('/api/host/health', { headers: { cookie } })),
    read => Array.isArray(read.run?.skills) && read.run.skills.some((row: { skill: string }) => row.skill === 'ticket-talk'));
  const problem = run.skills.find((row: { skill: string }) => row.skill === 'ticket-talk');
  assert.partialDeepStrictEqual(problem, { place: '~/.pi/agent/skills', outcome: 'failed' });
  assert.match(problem.why, /ENOTDIR/);
});

test('session rows report their last activity as modified: the later of the history and metadata times', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id: quiet } = await api.create('pi', workspace);
  const { id: active } = await api.create('pi', workspace);
  const file = (id: string, name: string) => join(state, 'sessions', id, name);
  const at = (ms: number) => new Date(ms);
  const earlier = Date.parse('2026-01-02T03:04:05.000Z');
  for (const id of [quiet, active]) await fs.utimes(file(id, 'meta.json'), at(earlier), at(earlier));
  const list = async () => {
    const body = await jsonOf(await raw('/api/sessions', { headers: { cookie } }));
    assert.equal(Object.hasOwn(body, 'stationIssue'), false);
    return new Map<string, { modified: number; createdAt: number }>(body.sessions.map((row: { id: string }) => [row.id, row]));
  };
  assert.equal((await list()).get(active)?.modified, earlier);
  await fs.appendFile(file(active, 'history.jsonl'), '{"id":"later","message":{"role":"user","content":[{"type":"text","text":"later"}]}}\n');
  await fs.utimes(file(active, 'history.jsonl'), at(earlier + 60_000), at(earlier + 60_000));
  let rows = await list();
  assert.equal(rows.get(active)?.modified, earlier + 60_000);
  assert.equal(rows.get(quiet)?.modified, earlier);
  await fs.utimes(file(active, 'meta.json'), at(earlier + 120_000), at(earlier + 120_000));
  assert.equal((await list()).get(active)?.modified, earlier + 120_000);
  await rm(file(quiet, 'meta.json'));
  rows = await list();
  assert.equal(rows.get(quiet)?.modified, rows.get(quiet)?.createdAt);
});

test('the sidebar renames, archives and restores a session, records what was seen, and deletes one with its native file, a running one stopped first', { timeout: 10_000 }, async t => {
  const { config, root, state, workspace } = await setup(t);
  const oldHome = process.env.HOME;
  process.env.HOME = join(root, 'home');
  t.after(() => {
    if (oldHome === undefined) delete process.env.HOME;
    else process.env.HOME = oldHome;
  });
  const adapter = fakeAdapter({ exitOnClose: true });
  const first = await serve(t, config, adapter.adapter);
  const { api, raw } = first;
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const patch = (id: string, body: unknown, query = '') => raw(`/api/sessions/${id}${query}`, {
    method: 'PATCH', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const refused = async (response: Response, status: number, error: string) => {
    assert.equal(response.status, status);
    assert.deepEqual(await response.json(), { error, ok: false, outcome: 'refused' });
  };
  const rows = async (lister = raw) => new Map<string, Record<string, any>>(
    (await jsonOf(await lister('/api/sessions', { headers: { cookie } }))).sessions.map((row: { id: string }) => [row.id, row]));
  const file = (id: string, name: string) => join(state, 'sessions', id, name);

  const used = await api.create('pi', workspace);
  const events = await watch(api, used.id);
  await events.until('connected');
  await api.command(used.id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  const earlier = Date.parse('2026-11-02T03:04:05.000Z');
  await fs.utimes(file(used.id, 'history.jsonl'), new Date(earlier), new Date(earlier));
  let row = (await rows()).get(used.id)!;
  assert.deepEqual([row.name, row.archived, row.lastMessageAt, row.seenAt], ['你好', false, earlier, earlier]);
  for (const until = Date.now() + 5_000; row.messageCount === undefined && Date.now() < until;) row = (await rows()).get(used.id)!;
  assert.equal(row.messageCount, 2);

  assert.equal(await api.updateSession(used.id, { name: '  发布检查  ' }), '发布检查');
  row = (await rows()).get(used.id)!;
  assert.deepEqual([row.name, row.lastMessageAt], ['发布检查', earlier]);
  assert.equal((await api.list()).sessions.find(item => item.id === used.id)?.title, '发布检查');
  await refused(await patch(used.id, { name: 'x'.repeat(201) }), 400, '会话名称须为一行文字，最多 200 个字符。');
  await refused(await patch(used.id, { name: '第一行\n第二行' }), 400, '会话名称须为一行文字，最多 200 个字符。');
  await refused(await patch(used.id, { name: 'a', archived: true }), 400, '请只修改会话名称、归档状态、是否公开、是否固定或已读位置中的一项。');
  await refused(await patch(used.id, { name: 'a' }, '?force=1'), 400, '会话设置不接受查询参数。');
  await refused(await patch('missing', { name: 'a' }), 404, 'Session not found.');
  await assert.rejects(api.updateSession(used.id, { archived: 'yes' as unknown as boolean }),
    (error: Error) => error instanceof WriteRefused && error.message === '归档状态无效。');

  const before = Date.now();
  assert.equal(await api.updateSession(used.id, { seenAt: earlier + 1_000 }), '发布检查');
  assert.equal(JSON.parse(await readFile(file(used.id, 'meta.json'), 'utf8')).seenAt, earlier + 1_000);
  await api.updateSession(used.id, { seenAt: earlier });
  assert.equal((await rows()).get(used.id)!.seenAt, earlier + 1_000);
  await api.updateSession(used.id, { seenAt: Date.now() + 3_600_000 });
  const seen = (await rows()).get(used.id)!.seenAt;
  assert.ok(seen >= before && seen <= Date.now(), `seenAt ${seen} is not clamped to now`);
  await refused(await patch(used.id, { seenAt: -1 }), 400, '已读位置无效。');

  assert.equal((await rows()).get(used.id)!.public, true);
  await refused(await patch(used.id, { public: 'yes' }), 400, '公开状态无效。');
  assert.equal((await jsonOf(await patch(used.id, { public: false }))).public, undefined);
  assert.equal((await rows()).get(used.id)!.public, undefined);
  assert.equal((await jsonOf(await patch(used.id, { public: true }))).public, true);
  assert.equal((await rows()).get(used.id)!.public, true);

  assert.equal((await rows()).get(used.id)!.pinnedAt, undefined);
  const pinning = Date.now();
  await api.updateSession(used.id, { pinned: true });
  row = (await rows()).get(used.id)!;
  const pinnedAt = row.pinnedAt;
  assert.ok(pinnedAt >= pinning && pinnedAt <= Date.now(), `pinnedAt ${pinnedAt} is not the host's time`);
  assert.equal(row.lastMessageAt, earlier);
  assert.equal((await api.list()).sessions.find(item => item.id === used.id)?.pinnedAt, pinnedAt);
  await delay(5);
  await api.updateSession(used.id, { pinned: true });
  assert.equal((await rows()).get(used.id)!.pinnedAt, pinnedAt);
  await refused(await patch(used.id, { pinned: 'yes' }), 400, '固定状态无效。');

  await api.updateSession(used.id, { archived: true });
  assert.equal((await rows()).get(used.id)!.archived, true);
  assert.equal((await api.list()).sessions.find(item => item.id === used.id)?.archived, true);
  const running = await api.create('pi', workspace);
  const runningEvents = await watch(api, running.id);
  await runningEvents.until('connected');
  await api.command(running.id, { type: 'prompt', message: 'hold' });
  await api.updateSession(running.id, { archived: true });
  assert.equal((await runningEvents.until('prompt_error')).errorMessage, '会话已归档，本轮已停止。');
  await runningEvents.until('prompt_done');
  assert.deepEqual([(await rows()).get(running.id)!.archived, (await api.status(running.id)).running, adapter.calls.closes], [true, false, 2]);
  await api.updateSession(running.id, { archived: false });
  await api.command(running.id, { type: 'prompt', message: 'hold' });
  assert.equal(await api.updateSession(running.id, { name: '长任务' }), '长任务');
  assert.equal((await api.status(running.id)).running, true);
  const starts = adapter.calls.starts.length;
  await api.deleteSessionWithHistory(running.id);
  const stopped = await runningEvents.until('prompt_error');
  assert.equal(stopped.errorMessage, '会话已删除，本轮已停止。');
  assert.equal(adapter.calls.closes, 3);
  assert.equal(adapter.calls.starts.length, starts);
  assert.equal(existsSync(join(state, 'sessions', running.id)), false);
  assert.equal((await rows()).has(running.id), false);
  await runningEvents.close();
  await events.close();

  await first.close();
  const restarted = await serve(t, config, fakeAdapter().adapter);
  await restarted.api.authenticate(authorization);
  const again = await rows(restarted.raw);
  assert.deepEqual([again.get(used.id)!.name, again.get(used.id)!.archived, again.get(used.id)!.seenAt], ['发布检查', true, seen]);
  assert.equal(again.get(used.id)!.public, true);
  assert.equal(again.get(used.id)!.pinnedAt, pinnedAt);
  await restarted.api.updateSession(used.id, { pinned: false });
  assert.equal((await rows(restarted.raw)).get(used.id)!.pinnedAt, undefined);
  await restarted.api.updateSession(used.id, { archived: false });
  assert.equal((await rows(restarted.raw)).get(used.id)!.archived, false);
  await restarted.api.updateSession(used.id, { name: '' });
  assert.equal((await rows(restarted.raw)).get(used.id)!.name, '你好');

  const removeAt = (id: string, query = '', method = 'POST') => restarted.raw(`/api/sessions/${id}/delete${query}`, { method, headers: { cookie } });
  await writeFile(join(state, 'sessions', used.id, 'runtime', 'native.jsonl'), '{}\n');
  await refused(await removeAt(used.id, '?force=1'), 400, '删除会话不接受查询参数。');
  assert.equal((await removeAt(used.id, '', 'DELETE')).status, 405);
  await restarted.api.deleteSessionWithHistory(used.id);
  assert.equal(existsSync(join(state, 'sessions', used.id)), false);
  await refused(await removeAt(used.id), 404, 'Session not found.');
  const claude = await restarted.api.create('claude', workspace);
  const project = join(root, 'home', '.claude', 'projects', 'fixture');
  await mkdir(project, { recursive: true });
  await writeFile(join(project, `${claude.id}.jsonl`), '{}\n');
  await writeFile(join(project, 'other.jsonl'), '{}\n');
  await restarted.api.deleteSessionWithHistory(claude.id);
  assert.deepEqual(await readdir(project), ['other.jsonl']);
  assert.equal((await rows(restarted.raw)).has(claude.id), false);
  assert.ok(existsSync(workspace));
});

test('native deregistration refuses an in-use external workspace and leaves a stopped session as history', async t => {
  const { config, root, workspace, state } = await setup(t);
  const project = join(root, 'external');
  await mkdir(project);
  await writeFile(join(project, 'marker'), 'untouched');
  const pf = fakeStation({ root: join(root, 'pf'), cells: { default: {} } });
  t.after(() => pf.close());
  const pi = fakeAdapter({ exitOnClose: true });
  const { raw } = await serve(t, { ...config, pfCalls: pf.pf, native: {
    local: config.origin, localPreview: new URL('https://station.test:8443'), installRoot: join(root, 'install'),
    release: { version: '0.3.0-rc.5', minClient: '0.3.0-rc.5' },
  } }, pi.adapter);
  const cookie = await stationCookie(raw);
  const writeWorkspace = (action: string) => raw(`/api/workspaces/${action}`, {
    method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' }, body: JSON.stringify({ path: project }),
  });
  const start = () => postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd: project });
  assert.equal((await start()).status, 403);
  assert.equal((await writeWorkspace('register')).status, 200);
  const created = await start();
  assert.equal(created.status, 200);
  const { sessionId } = await jsonOf(created);
  assert.equal((await postAgent(raw, sessionId, cookie, { type: 'prompt', message: 'hold' })).status, 200);
  const blocked = await writeWorkspace('deregister');
  assert.equal(blocked.status, 409);
  assert.match((await jsonOf(blocked)).blockers.join('\n'), /会话.*正在运行/);
  assert.equal(pi.calls.starts[0]?.cwd, project);
  assert.equal(await readFile(join(project, 'marker'), 'utf8'), 'untouched');
  assert.equal((await postAgent(raw, sessionId, cookie, { type: 'abort' })).status, 200);
  if (process.platform === 'linux' && existsSync('/usr/bin/python3') && existsSync('/bin/bash')) {
    const page = await pageStream(raw, cookie);
    try {
      const shell = await page.post('shell', { channel: 'shell', type: 'open', session: sessionId, cols: 80, rows: 24 });
      assert.equal(shell.status, 200);
      const terminal = await writeWorkspace('deregister');
      assert.equal(terminal.status, 409);
      assert.match((await jsonOf(terminal)).blockers.join('\n'), /终端开在此目录/);
      assert.equal((await page.post('close', { channel: 'shell' })).status, 200);
    } finally { page.close(); }
  }
  const done = await writeWorkspace('deregister');
  assert.equal(done.status, 200);
  assert.deepEqual(await done.json(), { deregistered: true, sessions: 1 });
  assert.equal((await start()).status, 403);
  assert.equal((await postAgent(raw, sessionId, cookie, { type: 'prompt', message: 'refused' })).status, 409);
  assert.equal((await raw(`/api/sessions/${sessionId}`, { headers: { cookie } })).status, 200);
  assert.equal((await raw(`/api/sessions/${sessionId}/file-download?path=marker`, { headers: { cookie } })).status, 200);
  assert.equal((await stat(project)).isDirectory(), true);
  assert.equal(await readFile(join(project, 'marker'), 'utf8'), 'untouched');
  assert.deepEqual(pi.calls.prompts, ['hold']);
  assert.equal((await jsonOf(await raw('/api/sessions', { headers: { cookie } }))).defaultCwd, workspace);
});

test('a disabled workspace takes no new session; a deregistered workspace\'s sessions are read-only history that the one delete removes with their messages', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const project = join(workspace, 'project');
  const gone = join(workspace, 'gone');
  for (const dir of [project, gone]) await mkdir(dir, { recursive: true });
  await registeredFolders(state, [project, gone]);
  const first = await serve(t, config, fakeAdapter().adapter);
  await first.api.authenticate(authorization);
  const used = await first.api.create('pi', gone);
  const events = await watch(first.api, used.id);
  await events.until('connected');
  await first.api.command(used.id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  await first.close();
  await forgetFolder(state, workspace, gone);
  const file = configFile(config.pfCalls!.configPath);
  await file.update({ workspace: project }, { disabled: true }, file.read({ workspace: project }));
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const list = await jsonOf(await raw('/api/sessions', { headers: { cookie } }));
  const row = list.sessions.find((item: { id: string }) => item.id === used.id);
  assert.deepEqual([row.workspace, row.general, row.deletedWorkspace], [null, false, 'gone']);
  assert.equal((await raw(`/api/sessions/${used.id}`, { headers: { cookie } })).status, 200);
  const prompt = await raw(`/api/agent/${used.id}`, { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'prompt', message: '继续' }) });
  assert.equal(prompt.status, 409);
  assert.deepEqual(await prompt.json(), { error: '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。', accepted: false });
  const created = await raw('/api/agent/new', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'ensure_session', harness: 'pi', cwd: project }) });
  assert.equal(created.status, 409);
  assert.deepEqual(await created.json(), { error: '工作空间已停用，请先在「设置 → 工作空间」启用。' });
  await assert.rejects(api.deleteSession(used.id), (error: Error) => error instanceof WriteRefused && error.message === '会话已有消息，不能删除。');
  assert.equal(existsSync(join(state, 'sessions', used.id)), true);
  await api.deleteSessionWithHistory(used.id);
  assert.equal(existsSync(join(state, 'sessions', used.id)), false);
});

test('archiving stops what the session runs, its timers too; restoring starts nothing until the next message', { timeout: 20_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter({ exitOnClose: true });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const archived = async (id: string) => (await api.list()).sessions.find(row => row.id === id)?.archived;
  const idle = await api.create('claude', workspace);
  await api.updateSession(idle.id, { archived: true });
  assert.deepEqual([await archived(idle.id), calls.closes], [true, 0]);

  const { id } = await api.create('claude', workspace);
  const page = await pageStream(raw, await stationCookie(raw));
  t.after(() => page.close());
  const timer = async () => {
    for (;;) {
      const frame = (await page.frames.next()).value as Event;
      if (frame.type !== 'background' || frame.session !== id) continue;
      const task = frame.task as Event;
      return [task.taskId, task.status];
    }
  };
  const answered = (count: number) => eventually(async () => (await api.history(id)).messages.filter(row => row.text.startsWith('收到')).length, seen => seen === count);
  await api.command(id, { type: 'prompt', message: '每 5 分钟看一次时间' });
  await answered(1);
  calls.starts.at(-1)!.onEvent({ type: 'background_task', taskId: 'cron-1', kind: 'cron', label: '看时间', status: 'running', nextAt: 1_798_383_361_177 });
  assert.deepEqual(await timer(), ['cron-1', 'running']);
  await api.updateSession(id, { archived: true });
  assert.deepEqual([await archived(id), calls.closes], [true, 1]);
  assert.deepEqual(await timer(), ['cron-1', 'stopped']);

  await api.updateSession(id, { archived: false });
  await delay(100);
  assert.deepEqual([await archived(id), calls.starts.length], [false, 1]);
  await api.command(id, { type: 'prompt', message: '继续' });
  await answered(2);
  assert.deepEqual([calls.starts.length, calls.prompts.at(-1)], [2, '继续']);
});

test('deregistering stops a session that only holds timers', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const project = join(workspace, 'project');
  await mkdir(project, { recursive: true });
  await registeredFolders(state, [project]);
  const { adapter, calls } = fakeAdapter({ exitOnClose: true });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const { id } = await api.create('claude', project);
  const events = await watch(api, id);
  await events.until('connected');
  await api.command(id, { type: 'prompt', message: '每 5 分钟看一次时间' });
  await events.until('agent_settled');
  const page = await pageStream(raw, await stationCookie(raw));
  t.after(() => page.close());
  const timer = async () => {
    for (;;) {
      const frame = (await page.frames.next()).value as Event;
      if (frame.type === 'background' && frame.session === id) return (frame.task as Event).status;
    }
  };
  calls.starts.at(-1)!.onEvent({ type: 'background_task', taskId: 'cron-1', kind: 'cron', label: '看时间', status: 'running', nextAt: 1_798_383_361_177 });
  assert.equal(await timer(), 'running');
  assert.deepEqual(await api.deregisterWorkspace(project), { deregistered: true, sessions: 1 });
  assert.equal(calls.closes, 1);
  assert.equal(await timer(), 'stopped');
  await events.close();
});

test('a workspace with a session that does not stop within 10 s stays registered', { timeout: 30_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const project = join(workspace, 'project');
  await mkdir(project, { recursive: true });
  await registeredFolders(state, [project]);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', project);
  const events = await watch(api, id);
  await events.until('connected');
  await api.command(id, { type: 'prompt', message: '你好' });
  await events.until('agent_settled');
  const response = await raw('/api/workspaces/deregister', { method: 'POST', headers: { cookie, origin, 'content-type': 'application/json' },
    body: JSON.stringify({ path: project }) });
  assert.deepEqual([response.status, (await jsonOf(response)).error], [504, '会话没能在 10 秒内停止，未注销。']);
  const row = (await jsonOf(await raw('/api/sessions', { headers: { cookie } }))).sessions.find((item: { id: string }) => item.id === id);
  assert.deepEqual([row.workspace, row.deletedWorkspace], [project, undefined]);
  await events.close();
});

test('a session that does not stop within 10 s is not archived', { timeout: 30_000 }, async t => {
  const { config, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  await api.command(id, { type: 'prompt', message: 'hold' });
  const response = await raw(`/api/sessions/${id}`, { method: 'PATCH', headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ archived: true }) });
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: '会话没能在 10 秒内停止，未归档。', ok: false, outcome: 'refused' });
  assert.equal((await api.list()).sessions.find(row => row.id === id)?.archived, false);
});

test('deleting a running session whose runtime does not stop within 10 s is refused with the reason, and nothing is deleted', { timeout: 30_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const session = await api.create('pi', workspace);
  const events = await watch(api, session.id);
  await events.until('connected');
  await api.command(session.id, { type: 'prompt', message: 'hold' });
  const response = await raw(`/api/sessions/${session.id}/delete`, { method: 'POST', headers: { cookie } });
  assert.equal(response.status, 504);
  assert.deepEqual(await response.json(), { error: '会话没能在 10 秒内停止，未删除。', ok: false, outcome: 'refused' });
  assert.equal(existsSync(join(state, 'sessions', session.id)), true);
  assert.equal((await api.list()).sessions.some(row => row.id === session.id), true);
  await events.close();
});

test('history images: a session serves its own images by name to a logged-in page, typed and long cached; a delete takes them along', { timeout: 10_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const pi = fakeAdapter({ exitOnClose: true });
  const { api, raw } = await serve(t, config, pi.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const { id } = await api.create('pi', workspace);
  const other = await api.create('pi', workspace);
  const picture = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a5xkAAAAASUVORK5CYII=' } as const;
  const shot = { mimeType: 'image/png', data: 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAIAAAB7QOjdAAAAD0lEQVR4nGM4wcDAwHACAAV/AZEUKhLIAAAAAElFTkSuQmCC' };
  const bytes = (image: { data: string }) => Buffer.from(image.data, 'base64');
  const sha = (image: { data: string }) => createHash('sha256').update(bytes(image)).digest('hex');
  const events = await watch(api, id);
  let toolEnd: Event = {};
  try {
    await events.until('connected');
    await api.command(id, { type: 'prompt', message: 'hold', images: [picture] });
    const sent = await events.until('message_end');
    const [input] = pi.calls.starts;
    assert.ok(!JSON.stringify(sent).includes(picture.data));
    const reference = input.saveImage!(shot);
    input.onEvent({ type: 'tool_execution_start', toolCallId: 'read-1', toolName: 'read', args: { path: 'shot.png' } });
    input.onEvent({ type: 'tool_execution_end', toolCallId: 'read-1', toolName: 'read', isError: false,
      result: { content: [{ type: 'text', text: 'Read image file [image/png]' }, { type: 'image' }] },
      images: [reference, { type: 'image', omitted: 'too-large' }, { type: 'image' }, { type: 'image', sha256: 'bad' }] });
    toolEnd = await events.until('tool_execution_end');
    input.onEvent({ type: 'agent_settled' });
    await events.until('agent_settled');
  } finally { await events.close(); }
  const stored = { sha256: sha(shot), mimeType: 'image/png', size: bytes(shot).length, width: 2, height: 1 };
  assert.deepEqual(toolEnd.images, [{ type: 'image', ...stored }, { type: 'image', omitted: 'too-large' }]);
  const history = await api.history(id);
  assert.deepEqual(history.messages[0].images, [{ sha256: sha(picture), mimeType: 'image/png', size: bytes(picture).length, width: 1, height: 1 }]);
  assert.equal(history.messages[0].text, 'hold');
  const tool = history.tools.find(row => row.ended);
  assert.deepEqual(tool?.images, [stored, { omitted: 'too-large' }]);
  assert.equal(tool?.result, 'Read image file [image/png]\n[图片]');

  const url = `/api/sessions/${id}/images/${sha(shot)}.png`;
  const response = await raw(url, { headers: { cookie } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'image/png');
  assert.equal(response.headers.get('content-length'), String(bytes(shot).length));
  assert.equal(response.headers.get('cache-control'), 'private, max-age=31536000, immutable');
  assert.equal(response.headers.get('etag'), `"${sha(shot)}"`);
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), bytes(shot));
  const head = await raw(url, { method: 'HEAD', headers: { cookie } });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), String(bytes(shot).length));
  const unchanged = await raw(url, { headers: { cookie, 'if-none-match': `"${sha(shot)}"` } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.headers.get('etag'), `"${sha(shot)}"`);
  assert.equal((await raw(url, { headers: { cookie, 'sec-fetch-site': 'same-origin' } })).status, 200);
  assert.equal((await raw(url, { headers: { cookie, 'sec-fetch-site': 'cross-site' } })).status, 403);
  assert.equal((await raw(url)).status, 401);
  assert.equal((await raw(url, { method: 'POST', headers: { cookie } })).status, 405);
  assert.equal((await raw(`/api/sessions/${other.id}/images/${sha(shot)}.png`, { headers: { cookie } })).status, 404);
  assert.equal((await raw(`/api/sessions/00000000-0000-4000-8000-000000000000/images/${sha(shot)}.png`, { headers: { cookie } })).status, 404);
  assert.equal((await raw(`/api/sessions/${id}/images/${sha(shot)}.jpg`, { headers: { cookie } })).status, 404);
  assert.equal((await raw(`/api/sessions/${id}/images/${'0'.repeat(64)}.png`, { headers: { cookie } })).status, 404);
  for (const name of [`${sha(shot).toUpperCase()}.png`, `${sha(shot)}.svg`, `${sha(shot)}.png.tmp`, '..%2Fmeta.json', '%2e%2e%2fhistory.jsonl',
    `..%2F..%2F${other.id}%2Fimages%2F${sha(shot)}.png`, 'meta.json', '']) {
    assert.equal((await raw(`/api/sessions/${id}/images/${name}`, { headers: { cookie } })).status, 400, name);
  }
  const planted = 'f'.repeat(64);
  await symlink(join(state, 'sessions', id, 'meta.json'), join(state, 'sessions', id, 'images', `${planted}.png`));
  assert.equal((await raw(`/api/sessions/${id}/images/${planted}.png`, { headers: { cookie } })).status, 404);

  await api.deleteSessionWithHistory(id);
  assert.equal(existsSync(join(state, 'sessions', id)), false);
  assert.equal((await raw(url, { headers: { cookie } })).status, 404);
});

const agentPrompt = '把上一版到现在的改动整理成发布说明。';

test('an agent opens a session with its own settings and the host\'s for the rest, and the rows name it without its prompt', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  assert.equal((await raw('/api/settings/agents')).status, 401);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const model = { provider: 'fixture', id: 'pi-standard' };
  await writeFile(join(state, 'session-defaults.json'), JSON.stringify({
    pi: { requested: { model, effort: 'high' }, access: presets.guard }, claude: { requested: { model: { id: 'opus' }, effort: 'max' } },
  }));
  const open = async (agent: string) => {
    const { id, harness, agent: named } = await api.create({ agent }, workspace);
    const { requested, access, public: shared } = JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
    return { id, harness, named, saved: { requested, access, public: shared } };
  };
  const own = (picks: object) => saveAgent(input => api.changeAgent(input), { name: '发布说明', prompt: agentPrompt, ...picks });
  const docsId = await saveAgent(input => api.changeAgent(input), { name: '写文档', prompt: '按现有代码写说明。' });
  const reviewId = await saveAgent(input => api.changeAgent(input), { name: '代码审查', prompt: '只看不改。', access: 'look' });

  const docs = await open(docsId);
  assert.deepEqual([docs.harness, docs.named], ['pi', { id: docsId, name: '写文档' }]);
  assert.deepEqual(docs.saved, { requested: { model, effort: 'high' }, access: presets.guard, public: 'host' });
  assert.deepEqual((await open(reviewId)).saved, { requested: { model, effort: 'high' }, access: presets.look, public: 'host' });
  const picked = await open(await own({ models: [{ harness: 'claude', model: { id: 'sonnet' } }], access: 'ask', public: true }));
  assert.equal(picked.harness, 'claude');
  assert.deepEqual(picked.saved, { requested: { model: { id: 'sonnet' } }, access: presets.ask, public: true });
  assert.deepEqual((await open(await own({ models: [{ harness: 'claude', effort: 'low' }], public: false }))).saved,
    { requested: { model: { id: 'opus' }, effort: 'low' }, access: undefined, public: false });
  assert.deepEqual((await open(await own({ models: [{ harness: 'pi', model, effort: 'low' }], access: 'allow-all' }))).saved,
    { requested: { model, effort: 'low' }, access: undefined, public: 'host' });
  await assert.rejects(api.create({ agent: 'missing' }, workspace), { status: 404, message: '这个智能体已经不在了。' });

  const plain = await jsonOf(await postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd: workspace }));
  assert.equal('agent' in plain, false);
  const listed = await (await raw('/api/sessions', { headers: { cookie } })).text();
  const rows = (JSON.parse(listed).sessions as { id: string; agent?: object }[]);
  assert.deepEqual(rows.find(row => row.id === picked.id)!.agent, picked.named);
  assert.equal('agent' in rows.find(row => row.id === plain.sessionId)!, false);
  assert.equal(listed.includes(agentPrompt), false);
});

test('the versions of an agent are read by a page that signed in', { timeout: 20_000 }, async t => {
  const { config } = await setup(t);
  const { api, raw } = await serve(t, config, fakeAdapter().adapter);
  const path = (id: string) => `/api/settings/agents/${encodeURIComponent(id)}/versions`;
  assert.equal((await raw(path('liaison'))).status, 401);
  await api.authenticate(authorization);
  const headers = { cookie: await stationCookie(raw) };
  const id = await saveAgent(input => api.changeAgent(input), { name: '发布说明', prompt: agentPrompt });
  const own = await (await raw(path(id), { headers })).json() as AgentVersions;
  assert.deepEqual(own.versions.map(({ text, changes }) => [text, changes]), [[{ note: '', prompt: agentPrompt }, []]]);
  const builtin = await (await raw(path('liaison'), { headers })).json() as AgentVersions;
  assert.deepEqual([builtin.versions, builtin.official!.text.note], [[], '收下队友没写给哪个会话的信，转给对的会话']);
  const gone = await raw(path('gone'), { headers });
  assert.deepEqual([gone.status, (await gone.json() as { error: string }).error], [404, '这个智能体已经不在了。']);
});

test('an agent\'s session starts on a Harness that is ready, and says which one is missing', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const missing = () => fakeAdapter({ available: false }).adapter;
  const { api, close } = await serve(t, config, missing(), missing());
  await api.authenticate(authorization);
  const reviewId = await saveAgent(input => api.changeAgent(input), { name: '代码审查', prompt: '只看不改。', access: 'look' });
  const docsId = await saveAgent(input => api.changeAgent(input), { name: '写文档', prompt: '写说明。' });
  await assert.rejects(api.create({ agent: reviewId }, workspace), { status: 409, message: '没有可用的 Harness，请先在设置中安装' });
  await api.changeAgent({ action: 'change', id: docsId, change: { picks: { models: [{ harness: 'claude' }] } } });
  await assert.rejects(api.create({ agent: docsId }, workspace), { status: 409, message: 'Claude Code 尚未就绪，请查看模型设置中的安装状态。' });
  assert.equal((await api.list()).sessions.length, 0);
  await close();

  const second = await serve(t, config, missing(), fakeAdapter().adapter);
  await second.api.authenticate(authorization);
  assert.equal((await second.api.create({ agent: reviewId }, workspace)).harness, 'claude');
  await second.api.changeAgent({ action: 'change', id: docsId, change: { picks: { models: [{ harness: 'pi' }] } } });
  await assert.rejects(second.api.create({ agent: docsId }, workspace), { status: 409, message: 'Pi 尚未就绪，请查看模型设置中的安装状态。现在能用的：Claude Code。' });
  const damaged = '{"own": [';
  await writeFile(join(state, 'agents.json'), damaged);
  const message = `智能体的文件读不出来，没有改动它：${join(state, 'agents.json')}`;
  await assert.rejects(second.api.agents(), { message });
  await assert.rejects(second.api.create({ agent: reviewId }, workspace), { message });
  await second.api.create('claude', workspace);
  assert.equal(await readFile(join(state, 'agents.json'), 'utf8'), damaged);
});

test('an agent runs on Codex: alone it is picked, an empty session switches to it, and prompt and permission go along', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const missing = () => fakeAdapter({ available: false }).adapter;
  const meta = async (id: string) => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
  const only = await serve(t, config, missing(), missing(), undefined, fakeAdapter().adapter);
  await only.api.authenticate(authorization);
  const reviewId = await saveAgent(input => only.api.changeAgent(input), { name: '代码审查', prompt: '只看不改。', access: 'look' });
  const alone = await only.api.create({ agent: reviewId }, workspace);
  assert.equal(alone.harness, 'codex');
  const { access, agent } = await meta(alone.id);
  assert.deepEqual([access, agent.id], [presets.look, reviewId]);
  assert.match(agent.prompt, /只看不改/);
  const saved = await saveAgent(input => only.api.changeAgent(input),
    { name: '跑测试', prompt: agentPrompt, models: [{ harness: 'codex', model: { id: 'gpt-6.1-sol' }, effort: 'high' }] });
  const own = await only.api.create({ agent: saved }, workspace);
  assert.deepEqual([own.harness, (await meta(own.id)).requested], ['codex', { model: { id: 'gpt-6.1-sol' }, effort: 'high' }]);
  await only.close();

  const { api } = await serve(t, config, fakeAdapter().adapter, missing(), undefined, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const { id, harness } = await api.create({ agent: reviewId }, workspace);
  assert.equal(harness, 'pi');
  const moved = await api.create('codex', workspace, id);
  assert.deepEqual([moved.harness, (await meta(moved.id)).access, (await meta(moved.id)).agent], ['codex', presets.look, agent]);
});

test("an agent that follows the host's model drops an Effort it lacks", { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const missing = () => fakeAdapter({ available: false }).adapter;
  const codex = fakeAdapter();
  const five = ['low', 'medium', 'high', 'xhigh', 'max'];
  codex.adapter.catalog = async () => ({ defaultModel: { id: 'astra' },
    models: [{ id: 'astra', name: 'Astra', efforts: [...five, 'ultra', 'persistent'] }, { id: 'luna', name: 'Luna', efforts: five }] });
  const { api, raw } = await serve(t, config, missing(), missing(), undefined, codex.adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const save = async (field: string, value: string) => (await raw('/api/settings/session-defaults', { method: 'POST',
    headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ harness: 'codex', field, value }) })).status;
  const agent = await saveAgent(input => api.changeAgent(input), { name: '夜里跑', prompt: agentPrompt, models: [{ harness: 'codex', effort: 'persistent' }] });
  const requested = async () => {
    const { id } = await api.create({ agent }, workspace);
    return JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8')).requested;
  };
  assert.deepEqual(await requested(), { effort: 'persistent' });
  assert.equal(await save('model', 'astra'), 200);
  assert.deepEqual(await requested(), { model: { id: 'astra' }, effort: 'persistent' });
  assert.equal(await save('model', 'luna'), 200);
  assert.deepEqual(await requested(), { model: { id: 'luna' } });
  assert.equal(await save('effort', 'high'), 200);
  assert.deepEqual(await requested(), { model: { id: 'luna' }, effort: 'high' });
});

test('an agent runs on Antigravity: picked before Codex, saved with a model and no effort', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const missing = () => fakeAdapter({ available: false }).adapter;
  const meta = async (id: string) => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
  const { api } = await serve(t, config, missing(), missing(), fakeAdapter().adapter, fakeAdapter().adapter);
  await api.authenticate(authorization);
  const reviewId = await saveAgent(input => api.changeAgent(input), { name: '代码审查', prompt: '只看不改。', access: 'look' });
  const picked = await api.create({ agent: reviewId }, workspace);
  assert.equal(picked.harness, 'antigravity');
  const { access, agent } = await meta(picked.id);
  assert.deepEqual([access, agent.id], [presets.look, reviewId]);
  assert.match(agent.prompt, /只看不改/);
  const saved = await saveAgent(input => api.changeAgent(input), { name: '跑测试', prompt: agentPrompt, models: [{ harness: 'antigravity', model: { id: 'gemini-4-neon-low' } }] });
  const own = await api.create({ agent: saved }, workspace);
  assert.deepEqual([own.harness, (await meta(own.id)).requested], ['antigravity', { model: { id: 'gemini-4-neon-low' } }]);
});

test("an agent's draft has one session, on this host's page and a phone alike, that works in the draft's directory", { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const { adapter, calls } = fakeAdapter({ exitOnClose: true });
  const { api, raw } = await serve(t, config, adapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  await writeFile(join(state, 'session-defaults.json'), JSON.stringify({ pi: { access: presets.guard } }));
  const { saved: id } = await api.changeAgent({ action: 'draft' });
  const cwd = join(state, 'agent-drafts', id!), open = { type: 'ensure_session', draft: id };
  const { url } = await jsonOf(await raw('/api/devices/pairing', { method: 'POST', body: '{}',
    headers: { cookie, origin, 'content-type': 'application/json' } })) as { url: string };
  const claimed = await raw('/api/devices/claim', { method: 'POST', headers: { origin, 'content-type': 'application/json' },
    body: JSON.stringify({ ticket: /#v1\.([\w-]{43})/.exec(url)![1], name: 'Pixel 7', platform: 'android' }) });
  const phone = claimed.headers.get('set-cookie')!.split(';', 1)[0]!;
  const [mine, second, again] = await Promise.all([cookie, phone, cookie].map(async who => jsonOf(await postAgent(raw, 'new', who, open))));
  assert.deepEqual([mine, second, again], Array(3).fill({ success: true, sessionId: mine!.sessionId, harness: 'pi', cwd }));

  const session = mine!.sessionId as string;
  for (const who of [cookie, phone]) assert.equal((await postAgent(raw, session, who, { type: 'prompt', message: '帮我写一个' })).status, 200);
  assert.deepEqual(calls.prompts, ['帮我写一个', '帮我写一个']);
  const [started] = calls.starts;
  assert.deepEqual([started!.cwd, started!.agentPrompt, started!.access], [cwd, AGENT_DRAFT_RULES, presets.guard]);
  assert.deepEqual((await api.list()).sessions, []);
  assert.deepEqual((await jsonOf(await raw('/api/local-agents', { headers: { cookie } }))).agents, []);
  assert.equal((await postAgent(raw, 'new', cookie, { type: 'ensure_session', harness: 'pi', cwd })).status, 403);

  await writeFile(join(cwd, 'agent.json'), '{"name": "代审"}');
  await writeFile(join(cwd, 'prompt.md'), '你负责审查。');
  const { agents, drafts, saved } = await api.changeAgent({ action: 'draft-save', id: id! });
  assert.deepEqual([agents.at(-1)!.name, drafts, saved], ['代审', [], id]);
  assert.equal(JSON.parse(await readFile(join(state, 'sessions', session, 'meta.json'), 'utf8')).archived, true);
  await assert.rejects(api.agentDraftSession(id!), { status: 404, message: '这份草稿已经不在了。' });
  assert.equal((await api.create({ agent: id! }, workspace)).harness, 'pi');

  await api.changeAgent({ action: 'draft', id });
  assert.equal((await api.agentDraftSession(id!)).id, session);
  assert.equal((await postAgent(raw, session, cookie, { type: 'prompt', message: '上次为什么这么写' })).status, 200);
  assert.deepEqual([calls.prompts.at(-1), calls.starts.at(-1)!.cwd, calls.starts.at(-1)!.id], ['上次为什么这么写', cwd, session]);
  assert.match(JSON.stringify(await api.history(session)), /帮我写一个[^]*上次为什么这么写/);
});

test('an agent\'s session keeps the name, prompt and permission it was opened with, on another Harness and after a restart too', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const first = await serve(t, config, fakeAdapter().adapter, fakeAdapter().adapter, fakeAdapter().adapter);
  await first.api.authenticate(authorization);
  const change = (input: AgentChange) => first.api.changeAgent(input);
  const agent = { id: await saveAgent(change, { name: '发布说明', prompt: agentPrompt, models: [{ harness: 'pi' }], access: 'look', public: false }), name: '发布说明' };
  const meta = async (id: string) => JSON.parse(await readFile(join(state, 'sessions', id, 'meta.json'), 'utf8'));
  await writeFile(join(state, 'session-defaults.json'), JSON.stringify({ claude: { requested: { model: { id: 'opus' }, effort: 'max' }, access: presets.ask } }));
  const { id } = await first.api.create({ agent: agent.id }, workspace);
  await saveAgent(change, { name: '改过的名字', prompt: '改过的提示词' }, agent.id);
  await change({ action: 'delete', id: agent.id });

  const moved = await first.api.create('claude', workspace, id);
  assert.deepEqual([moved.harness, moved.agent], ['claude', agent]);
  const { requested, access, public: shared, agent: kept } = await meta(moved.id);
  assert.deepEqual({ requested, access, public: shared, kept },
    { requested: { model: { id: 'opus' }, effort: 'max' }, access: presets.look, public: false, kept: { ...agent, prompt: agentPrompt } });
  const onAgy = await meta((await first.api.create('antigravity', workspace, id)).id);
  assert.deepEqual([onAgy.harness, onAgy.access, onAgy.public, onAgy.agent], ['antigravity', presets.look, false, { ...agent, prompt: agentPrompt }]);

  const plain = await first.api.create('pi', workspace);
  await first.api.updateSession(plain.id, { public: false });
  const swapped = await meta((await first.api.create('claude', workspace, plain.id)).id);
  assert.deepEqual([swapped.access, swapped.public, swapped.agent], [presets.ask, false, undefined]);

  await first.close();
  const claude = fakeAdapter(), pi = fakeAdapter();
  claude.adapter.accessCapability = pi.adapter.accessCapability = async () => ({ refusal: () => undefined });
  const { api, raw } = await serve(t, config, pi.adapter, claude.adapter);
  await api.authenticate(authorization);
  assert.deepEqual((await api.list()).sessions.find(row => row.id === id)!.agent, agent);
  const again = await stationCookie(raw);
  assert.equal((await resume(raw, id, again)).status, 200);
  assert.equal((await resume(raw, plain.id, again)).status, 200);
  assert.deepEqual(pi.calls.starts.map(input => input.agentPrompt), [agentPrompt, undefined]);
});

test('a due timer in state opens its session when createStation starts, and closing stops timers first', { timeout: 20_000 }, async t => {
  const { config, state, workspace } = await setup(t);
  const projectDir = join(workspace, 'project');
  await mkdir(projectDir, { recursive: true });
  const due = Date.now() - 5_000;
  await mkdir(state, { recursive: true });
  await writeFile(join(state, 'agents.json'), JSON.stringify({
    builtin: { migrated: { retiredBuiltins: true } },
    own: [{ id: 'review', name: '代码审查', note: '只看不改', prompt: '只看不改。', picks: { access: 'look' } }],
  }));
  await writeFile(join(state, 'agent-timers.json'), JSON.stringify({
    review: {
      on: true,
      timers: [{ id: 't-boot', at: '09:00', zone: 'Asia/Shanghai', workspace: projectDir, text: '自动巡检', next: due }],
    },
  }));
  const pi = fakeAdapter(), claude = fakeAdapter();
  const first = await serve(t, config, pi.adapter, claude.adapter);
  const cookie = await stationCookie(first.raw);
  const listed = await eventually(async () => jsonOf(await first.raw('/api/sessions', { headers: { cookie } })), value => value.sessions.length === 1);
  assert.equal(listed.sessions[0]!.agent?.id, 'review');
  assert.equal(listed.sessions[0]!.timed, true);
  assert.deepEqual(pi.calls.prompts, ['自动巡检']);

  await first.close();
  const nextDue = Date.now() - 2_000;
  await writeFile(join(state, 'agent-timers.json'), JSON.stringify({
    review: {
      on: true,
      timers: [{ id: 't-close', at: '09:00', zone: 'Asia/Shanghai', workspace: projectDir, text: '关机不该跑', next: nextDue }],
    },
  }));
  const pi2 = fakeAdapter(), claude2 = fakeAdapter();
  const station = createStation({ config, adapters: { pi: pi2.adapter, claude: claude2.adapter } });
  await station.close();
  await delay(50);
  assert.equal(pi2.calls.prompts.length, 0);
});

test('a session switching harnesses reports running in the list, lease, and dashboard, and hides its fallback offer', { timeout: 20_000 }, async t => {
  const { config, workspace } = await setup(t);
  const piBase = fakeAdapter({ exitOnClose: true });
  const piAdapter: Adapter = {
    ...piBase.adapter,
    async start(input) {
      const runtime = await piBase.adapter.start(input);
      return {
        ...runtime,
        async prompt(text, images) {
          if (text !== 'fail') return runtime.prompt(text, images);
          input.onEvent({ type: 'agent_start' });
          input.onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
          input.onEvent({ type: 'prompt_error', errorMessage: '402: You have hit your usage limit.' });
          input.onEvent({ type: 'agent_settled' });
        },
      };
    },
  };
  let holdAvailable: Promise<void> | undefined;
  let onAvailableEntered: (() => void) | undefined;
  const claudeBase = fakeAdapter({ exitOnClose: true });
  const claudeAdapter: Adapter = {
    ...claudeBase.adapter,
    async available() {
      onAvailableEntered?.();
      if (holdAvailable) await holdAvailable;
      return true;
    },
  };
  const { api, raw } = await serve(t, config, piAdapter, claudeAdapter);
  await api.authenticate(authorization);
  const cookie = await stationCookie(raw);
  const agentId = await saveAgent(
    (input: AgentChange) => api.changeAgent(input),
    { name: '切换检查', prompt: '看改动。', models: [{ harness: 'pi' }, { harness: 'claude' }] },
  );
  const { id } = await api.create({ agent: agentId }, workspace);
  const failed = await postAgent(raw, id, cookie, { type: 'prompt', message: 'fail' });
  assert.equal(failed.status, 200);
  const listBefore = await eventually(
    async () => jsonOf(await raw('/api/sessions', { headers: { cookie } })),
    body => {
      const row = body.sessions.find((item: { id: string }) => item.id === id);
      return Boolean(row?.modelOut?.next?.harness === 'claude') && !body.runningSessionIds.includes(id);
    },
  );
  assert.equal(listBefore.runningSessionIds.includes(id), false);
  const leaseBefore = await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } });
  assert.equal(leaseBefore.status, 200);
  assert.equal((await jsonOf(leaseBefore)).running, false);
  const runsBefore = await jsonOf(await raw(`/api/dashboard/runs?from=0&to=${Date.now() + 60_000}`, { headers: { cookie } }));
  assert.equal(runsBefore.runs.find((item: { session: string }) => item.session === id)?.state, 'failed');

  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  holdAvailable = gate.promise;
  onAvailableEntered = entered.resolve;
  const switching = postAgent(raw, id, cookie, { type: 'prompt', message: '继续', harness: 'claude' });
  try {
    await entered.promise;
    const listDuring = await jsonOf(await raw('/api/sessions', { headers: { cookie } }));
    assert.equal(listDuring.runningSessionIds.includes(id), true);
    assert.equal(listDuring.sessions.find((item: { id: string }) => item.id === id)?.modelOut, undefined);
    const leaseDuring = await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } });
    assert.equal(leaseDuring.status, 200);
    assert.equal((await jsonOf(leaseDuring)).running, true);
    const runsDuring = await jsonOf(await raw(`/api/dashboard/runs?from=0&to=${Date.now() + 60_000}`, { headers: { cookie } }));
    assert.equal(runsDuring.runs.find((item: { session: string }) => item.session === id)?.state, 'running');
  } finally {
    holdAvailable = undefined;
    onAvailableEntered = undefined;
    gate.resolve();
  }
  const switched = await switching;
  assert.equal(switched.status, 200);
  const switchedBody = await jsonOf(switched);
  assert.notEqual(switchedBody.sessionId, id);

  const leaseAfter = await raw(`/api/agent/${id}/lease`, { method: 'POST', headers: { cookie } });
  assert.equal(leaseAfter.status, 409);
  assert.deepEqual(await jsonOf(leaseAfter), { error: 'Session is not running.', code: 'not-running' });
  const listAfter = await jsonOf(await raw('/api/sessions', { headers: { cookie } }));
  assert.equal(listAfter.runningSessionIds.includes(id), false);
});
