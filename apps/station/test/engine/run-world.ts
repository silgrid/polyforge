import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isRunID, sse, type WorkflowRun } from '@polyforge/contract';
import { run } from '@polyforge/pf/kernel';
import type { Connection } from '@polyforge/execution';
import type { Adapter, Session, SessionOptions } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { assembleCalls } from '../../src/assemble.ts';
import { createEngine, type EngineHost } from '../../src/engine/index.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { owner, stationServices } from '../../src/services.ts';
import { createStation } from '../../src/station.ts';
import { cookieOf, jsonApi } from '../faces/http-station.ts';

export const T = { timeout: 120_000 };
const builtins = fileURLToPath(new URL('../../../../workflows', import.meta.url));
const lane = `---
lane: note
format: 1
summary: 边写边审，写成一页说明
max_rework: 2
acceptance: none
params: {topic: ""}
done: [{file: artifacts/note.md}, {handoff: verdict}]
steps:
  - {id: write, run: session, brief: steps/write.md, owes: [{file: artifacts/note.md}]}
  - {id: check, run: session, brief: steps/check.md, back: [write], owes: [{handoff: verdict}]}
---
写好一页，审过才算完。
`;
const note = { 'LANE.md': lane, ...Object.fromEntries(['write', 'check'].map(step => [`steps/${step}.md`, `${step} 的说明。\n`])) };
type Ticket = Record<'id' | 'slug' | 'project' | 'goal' | 'content' | 'status' | 'bundle_name' | 'priority' | 'created_at', string> & { seq: number; attrs?: Record<string, unknown> };
export type Live = Pick<Session, 'requested' | 'access'> & { id: string; env: Record<string, string>; prompts: string[]; seen: number; closed: boolean; say(text: string): void; settle(extra?: object): void; exit(): void; fail(error: string, resetsAt?: number): void };
export type Answer = (uri: string, body: string) => unknown;

export async function world(t: TestContext, name = 'note', files: Record<string, string> = note, given: Record<string, string> = {},
  own: { pages?: boolean; origin?: string; aihub?: boolean; answer?: Answer } & Pick<SessionOptions, 'idleExit'> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-run-'));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ws = join(root, 'ws'), data = join(root, 'data'), home = join(root, 'home'), sock = join(root, 's'), bin = join(root, 'bin');
  const config = join(home, '.config', 'polyforge', 'config.toml'), custom = join(data, 'custom-workflows', name);
  for (const dir of [ws, join(config, '..'), custom, bin]) await mkdir(dir, { recursive: true });
  const asked: string[] = [], bound: string[] = [], cleanly = new Set<string>(), holders = new Map<string, string>();
  const tickets = new Map<string, Ticket>(), ended: { wi: string; status: string }[] = [], refuse: { end?: number; claim?: number } = {};
  const aihub = createServer(async (req, res) => {
    const uri = decodeURIComponent(req.url!), chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    asked.push(req.url!);
    const json = (value: unknown, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(value)); };
    const answered = own.answer?.(req.url!, Buffer.concat(chunks).toString());
    if (answered) return json(answered);
    const row = [...tickets.values()].find(({ id, slug }) => uri.includes(id) || uri.includes(slug));
    if (uri.endsWith('/session-end') && !row) return json({ code: 'CORE-404' }, 404);
    if (row) {
      const said = JSON.parse(Buffer.concat(chunks).toString() || '{}');
      if (/\/(session-)?claim$/.test(uri)) {
        if (refuse.claim) return json({ code: 'CORE-409', detail: 'refused' }, refuse.claim);
        row.status = 'running';
        if (typeof said.session_id === 'string') holders.set(row.id, said.session_id);
        return json({ claim: { repos: [] }, work_item: { ...row, lane_pin: said.lane_pin } });
      }
      if (uri.endsWith('/session-end')) {
        if (refuse.end) return json({ code: 'CORE-500', detail: 'refused' }, refuse.end);
        row.status = said.status;
        if (said.clean_pause) cleanly.add(row.id);
        else cleanly.delete(row.id);
        if (said.status !== 'paused' && said.status !== 'wrapping') holders.delete(row.id);
        ended.push({ wi: row.id, status: said.status });
        return json({});
      }
      if (uri.endsWith('/session-verify')) {
        const matches = holders.has(row.id) && holders.get(row.id) === said.session_id;
        return json({ matches, status: row.status, clean_pause: cleanly.has(row.id) });
      }
      if (said.clean_pause === false) cleanly.delete(row.id);
      if (uri.endsWith('/session-attach')) {
        if (!holders.has(row.id) || holders.get(row.id) !== said.session_id) {
          return json({
            code: 'CORE-403', detail: 'session does not match the current holder',
            extra: { reason: 'STALE_SESSION' },
          }, 403);
        }
        if (row.status !== 'paused' || cleanly.has(row.id)) {
          return json({
            code: 'CORE-409', detail: 'attach requires a paused, non-clean-paused work item',
            extra: { reason: 'NOT_ATTACHABLE' },
          }, 409);
        }
        row.status = 'running';
      }
      if (uri.endsWith('/attrs')) row.attrs = { ...row.attrs, [said.key]: said.value };
      if (uri.endsWith('/resume-parked')) row.status = said.to;
      if (uri.endsWith('/cancel')) {
        if (row.status === 'running') return json({ code: 'CORE-409', detail: 'ILLEGAL_TRANSITION' }, 409);
        row.status = 'canceled';
        holders.delete(row.id);
      }
      return json(row);
    }
    if (tickets.size && uri.includes('/ready-queue')) return json({ view: 'items', items: [...tickets.values()].filter(({ status }) => status === 'ready').map(item => ({ ...item, held_by: '' })) });
    if (tickets.size && (uri.includes('/work-items') || uri.includes('/memories/search'))) return json({ items: [], total: 0, next_cursor: '' });
    return json({ code: 'CORE-404', error: 'no such ticket' }, 404);
  });
  await new Promise<void>(resolve => aihub.listen(0, '127.0.0.1', resolve));
  later(t, () => aihub.close());
  const server = `http://127.0.0.1:${(aihub.address() as AddressInfo).port}`;
  await writeFile(config, `${own.aihub === false ? '' : `[hub.default]\nserver = "${server}"\nuser_id = "usr_owner"\napi_key = "fixture"\n`}[host]\ndefault_models = ["pi:fixture/one"]\n[workspace."${ws}"]\nname = "ws"\n${own.aihub === false ? '' : 'project.note.hub = "default"\n'}`, { mode: 0o600 });
  await writeFile(join(bin, 'pf'), '#!/bin/sh\n', { mode: 0o755 });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(custom, path)), { recursive: true });
    await writeFile(join(custom, path), text);
  }

  let live: Live[] = [];
  const slow: { start?: Promise<void> } = {}, ends: string[] = [];
  const held: { opening?: Promise<void>; delivering?: Promise<void>; closing?: Promise<void>; broken?: string } = {};
  const adapter = { available: async () => { await held.opening; return true; }, accessCapability: async () => ({ refusal: () => undefined }), catalog: async () => ({ models: ['one', 'two'].map(id => ({ provider: 'fixture', id })) }),
    async start({ id, env, dispatch, requested, access, onEvent, onExit }: Parameters<Adapter['start']>[0]) {
      if (id === held.broken || held.broken === 'all') throw new Error('no such binary');
      if (env?.PF_BUTLER_WI) await slow.start;
      const session: Live = { id, requested, access, env: { ...env, ...dispatch?.env } as Live['env'], prompts: [], seen: 0, closed: false, say(text) { onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }); }, settle(extra = {}) { onEvent({ type: 'agent_settled', ...extra }); }, exit() { onExit(); },
        fail(error, resetsAt) {
          onEvent({ type: 'prompt_error', errorMessage: error, ...(resetsAt && { resetsAt }) });
          onEvent({ type: 'agent_settled' });
        } };
      const take = (text: string) => {
        session.prompts.push(text);
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      };
      live.push(session);
      return {
        async prompt(text: string) { onEvent({ type: 'agent_start' }); take(text); }, async deliver(text: string) { await held.delivering; take(text); },
        permissionsBusy: () => false, async abort() { onEvent({ type: 'agent_settled', aborted: true }); },
        close() { ends.push(id); session.closed = true; setImmediate(() => void Promise.resolve(held.closing).then(() => onExit())); },
      };
    } } as unknown as Adapter;
  const boot = async () => {
    const env = { PATH: `${bin}:${process.env.PATH}`, ...given }, log = () => {};
    const launch = parseEngineArgs(['--config', config, '--data-dir', data, '--socket', sock, '--workflows-dir', builtins, '--machine-id', 'm', '--heartbeat-every', '0', '--git-remote-base', join(root, 'remote')]);
    let engine: EngineHost | undefined;
    const page = readConfig({ PF_STATION_PASSWORD: 'page', PF_STATION_ORIGIN: own.origin ?? 'http://127.0.0.1', PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: home, PF_STATION_PF: join(bin, 'pf') });
    const station = own.pages ? createStation({ adapters: { pi: adapter, claude: adapter }, runtime: { log, env },
      config: Object.assign(page, { factoryWorkflows: builtins, customWorkflows: join(custom, '..'), pfCalls: assembleCalls({ engine: () => engine?.router ?? null, env, configPath: config }) }) }) : undefined;
    const services = station?.services ?? stationServices({ state: join(root, 'state'), workspace: ws, publicByDefault: () => false, adapters: { pi: adapter, claude: adapter }, idleExit: own.idleExit,
      workspaces: { of: (cwd: string) => cwd.startsWith(ws) ? ws : undefined, projects: async () => bound, pairs: () => [], protectedPath: () => false, disabledAt: () => false, deletedAt: () => undefined } } as never, undefined, () => {});
    if (!station) void services.catchUp();
    engine = await createEngine(launch, { env, home, cwd: root, log }, services);
    await engine.start();
    if (station) {
      await new Promise<void>(resolve => station.server.listen(0, '127.0.0.1', resolve));
      if (!own.origin) page.origin.port = String((station.server.address() as AddressInfo).port);
    }
    return { services, engine, station, origin: page.origin.origin };
  };
  let host = await boot();
  const close = async () => {
    await host.services.mailbox.close(0);
    await host.engine.shutdown('test');
    await Promise.all([...host.services.sessions.hosts.values()].map(session => session.close()));
    await host.station?.close();
  };
  later(t, () => close());
  const pf = async (from: Live | string | undefined, ...args: string[]) => {
    let stdout = '', stderr = '';
    const code = await run(args, { stdin: { readAll: () => Buffer.alloc(0) }, cwd: ws,
      stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: (text: string) => { stderr += text; return true; } },
      env: { PATH: process.env.PATH ?? '', HOME: home, XDG_CONFIG_HOME: join(home, '.config'), POLYFORGE_DATA_DIR: data, PF_DAEMON_SOCKET: sock,
        ...(typeof from === 'string' ? { PF_STATION_SESSION: from } : from?.env) } } as never);
    return { code, stdout, stderr };
  };
  const ok = async (from: Live | string | undefined, ...args: string[]) => {
    const { code, stdout, stderr } = await pf(from, ...args);
    assert.equal(code, 0, `${args.join(' ')}: ${stderr}`);
    return stdout;
  };
  const latest = (id: string) => live.findLast(session => session.id === id);
  const heard = (id: string) => live.filter(session => session.id === id).flatMap(({ prompts }) => prompts);
  const cell = (wi: string) => isRunID(wi) ? host.services.runs() : host.services.hub('default');
  return { root, ws, config, custom, bound, asked, pf, ok, latest, heard, slow, ends, held, tickets, ended, refuse, cell,
    ticket(n = 1) {
      const id = `wi_t${n}`;
      tickets.set(id, { id, slug: `note#${n}`, seq: n, project: 'note', goal: '写一页', content: '## 验收\n- AC1 做完。\n', status: 'ready', bundle_name: 'note', priority: 'normal', created_at: '2026-12-30T00:00:00Z' });
      execFileSync('git', ['init', '-q', '--bare', '-b', 'main', join(root, 'remote', `${id}.git`)]);
      return id;
    },
    get live() { return live; }, get engine() { return host.engine; }, get services() { return host.services; }, get hub() { return host.services.hub('default') as Connection; }, get runs() { return host.services.runs(); },
    async session(name = '开它的会话') {
      const { id } = await host.services.sessions.start(owner, { cwd: ws, harness: 'pi' });
      await host.services.sessions.patch(owner, { id, name });
      return id;
    },
    async restart() {
      await close();
      live = [];
      host = await boot();
    },
    client(cookie = '') {
      const { origin } = new URL(host.origin), call = jsonApi((host.station!.server.address() as AddressInfo).port, new URL(origin).host), headers = { origin };
      return {
        async signIn() { return cookieOf(await call('POST', '/api/web-auth', headers, { password: 'page' })); },
        async phone() {
          const { body: { url } } = await call('POST', '/api/devices/pairing', { ...headers, cookie }, {});
          return cookieOf(await call('POST', '/api/devices/claim', headers, { ticket: /#v1\.([\w-]{43})/.exec(url)![1], name: 'Pixel 7', platform: 'android' }));
        },
        ask: (method: string, path: string, body?: unknown) => call(method, path, { ...headers, cookie }, body),
      };
    },
    async page() {
      const { origin } = host, headers = { origin, 'content-type': 'application/json' };
      const login = await fetch(`${origin}/api/web-auth`, { method: 'POST', headers, body: '{"password":"page"}' }), cookie = login.headers.get('set-cookie')!.split(';', 1)[0]!;
      const call = async (path: string, body?: object, more: Record<string, string> = {}) => {
        const reply = await fetch(origin + path, { headers: { ...headers, cookie, ...more }, ...(body && { method: 'POST', body: JSON.stringify(body) }) });
        return { ...await reply.json() as Record<string, any>, status: reply.status } as Record<string, any> & { status: number };
      };
      const say = (id: string, message: string, more: object = {}, key?: string) => call(`/api/agent/${id}`, { type: 'prompt', message, ...more }, key ? { 'idempotency-key': key } : {});
      async function watch(session: string) {
        const cut = new AbortController(), heard: Record<string, any>[] = [];
        later(t, () => cut.abort());
        const { body } = await fetch(`${origin}/api/stream`, { headers: { cookie }, signal: cut.signal });
        const frames = sse(body!) as AsyncGenerator<Record<string, any>>, { value } = await frames.next();
        void (async () => { for await (const frame of frames) if (frame.channel === 'one') heard.push(frame.event); })().catch(() => {});
        const { status } = await call(`/api/stream/${value.id}/watch`, { channel: 'one', session });
        return { status, heard };
      }
      return { call, say, watch };
    },
    show: async (wi: string) => JSON.parse(await ok(undefined, '--json', 'workflow', 'status', wi)) as WorkflowRun,
    async turn(wi: string, kind: string, act: (it: Live) => Promise<unknown>) {
      let it!: Live;
      await eventually(() => {
        it = live.findLast(({ env }) => env.PF_BUTLER_WI === wi)!;
        assert.ok(it && it.prompts.length > it.seen, `waiting for ${kind}`);
      });
      const text = it.prompts[it.seen++]!;
      assert.match(text, new RegExp(`"kind":"${kind}"`));
      await act(it);
      it.settle();
      return text;
    },
    async step(wi: string, step: string) {
      let it!: Live;
      await eventually(() => {
        it = live.findLast(({ env, closed }) => env.PF_WI_ID === wi && env.PF_STEP === step && !closed)!;
        assert.ok(it?.prompts.length, `waiting for ${step}`);
      });
      return it;
    },
    async handoff(it: Live, status: string, body: string) {
      const file = join(root, 'body.md');
      await writeFile(file, body);
      return pf(it, 'step', 'handoff', '--status', status, '--body', `@${file}`);
    } };
}
export type World = Awaited<ReturnType<typeof world>>;
export const dispatch = (w: World, wi: string, step: string) => (it: Live) => w.ok(it, 'agent', 'start', '--role', 'step', wi, step, '--resume');
export const decide = (w: World, wi: string, ...args: string[]) => async (it: Live) => {
  const { step, round } = w.cell(wi).guard.get(wi);
  return w.ok(it, 'run', 'decide', wi, ...args, '--expect', `${step ?? ''}@${round}`);
};
export const address = (text: string, member: string) => new RegExp(`${member}[^\\n]*?(agent:[0-9a-f-]+@localhost)`).exec(text)![1]!;
export const verdict = (word: string) => `---\nverdict: ${word}\n---\n看过了。`;
