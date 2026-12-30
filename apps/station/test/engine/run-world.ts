import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WorkflowRun } from '@polyforge/contract';
import { run } from '@polyforge/pf/kernel';
import type { Access, Adapter } from '@polyforge/session/host';
import { readConfig } from '@polyforge/settings/host';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { assembleCalls } from '../../src/assemble.ts';
import { createEngine } from '../../src/engine/index.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { owner, stationServices } from '../../src/services.ts';
import { createStation } from '../../src/station.ts';
import { cookieOf, jsonApi } from '../faces/http-station.ts';

const builtins = fileURLToPath(new URL('../../../../workflows', import.meta.url));
export type Live = { id: string; env: Record<string, string>; prompts: string[]; seen: number; closed: boolean; access?: Access; say(text: string): void; settle(): void; exit(): void; fail(error: string): void };
export type Answer = (uri: string, body: string) => unknown;

export async function world(t: TestContext, name: string, files: Record<string, string>, given: Record<string, string> = {}, answer: Answer = () => undefined,
  { pages = false, aihub: linked = true }: { pages?: boolean; aihub?: boolean } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-run-'));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ws = join(root, 'ws'), data = join(root, 'data'), home = join(root, 'home'), sock = join(root, 's'), bin = join(root, 'bin');
  const config = join(home, '.config', 'polyforge', 'config.toml'), custom = join(data, 'custom-workflows', name);
  for (const dir of [ws, join(config, '..'), custom, bin]) await mkdir(dir, { recursive: true });
  const asked: string[] = [];
  const aihub = createServer(async (req, res) => {
    asked.push(req.url!);
    const found = answer(req.url!, Buffer.concat(await req.toArray()).toString());
    res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' }).end(found ? JSON.stringify(found) : '{"code":"CORE-404","error":"no such ticket"}');
  });
  await new Promise<void>(resolve => aihub.listen(0, '127.0.0.1', resolve));
  later(t, () => aihub.close());
  const server = `http://127.0.0.1:${(aihub.address() as AddressInfo).port}`;
  await writeFile(config, `${linked ? `[hub.default]\nserver = "${server}"\nuser_id = "usr_owner"\n${pages ? 'api_key = "fixture"\n' : ''}` : ''}[host]\ndefault_models = ["pi:fixture/one"]\n[workspace."${ws}"]\nname = "ws"\n${linked ? 'project.note.hub = "default"\n' : ''}`, { mode: 0o600 });
  await writeFile(join(bin, 'pf'), '#!/bin/sh\n', { mode: 0o755 });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(custom, path)), { recursive: true });
    await writeFile(join(custom, path), text);
  }

  let live: Live[] = [];
  const ends: string[] = [], held: { opening?: Promise<void>; delivering?: Promise<void>; closing?: Promise<void>; broken?: string } = {};
  const adapter = { available: async () => { await held.opening; return true; }, accessCapability: async () => ({ refusal: () => undefined }), catalog: async () => ({ models: [{ provider: 'fixture', id: 'one' }] }),
    async start({ id, env, access, dispatch, onEvent, onExit }: Parameters<Adapter['start']>[0]) {
      if (id === held.broken || held.broken === 'all') throw new Error('no such binary');
      const session: Live = { id, env: { ...env, ...dispatch?.env } as Live['env'], access, prompts: [], seen: 0, closed: false,
        say(text) { onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }); }, settle() { onEvent({ type: 'agent_settled' }); }, exit() { onExit(); },
        fail(error) { onEvent({ type: 'prompt_error', errorMessage: error }); onEvent({ type: 'agent_settled' }); } };
      const take = (text: string) => {
        session.prompts.push(text);
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      };
      live.push(session);
      return {
        async prompt(text: string) { onEvent({ type: 'agent_start' }); take(text); }, async deliver(text: string) { await held.delivering; take(text); },
        permissionsBusy: () => false, async abort() { onEvent({ type: 'agent_settled', aborted: true }); }, close() { ends.push(id); session.closed = true; setImmediate(() => void Promise.resolve(held.closing).then(() => onExit())); },
      };
    } } as unknown as Adapter;
  const boot = async () => {
    let engine: Awaited<ReturnType<typeof createEngine>> | undefined;
    const setup = pages ? readConfig({ PF_STATION_PASSWORD: 'fixture password', PF_STATION_ORIGIN: 'https://host.test', PF_STATION_STATE: join(root, 'state'), PF_STATION_WORKSPACE: home }) : undefined;
    const station = setup && createStation({ adapters: { pi: adapter, claude: adapter }, config: { ...setup, factoryWorkflows: builtins, customWorkflows: join(data, 'custom-workflows'),
      pfCalls: assembleCalls({ engine: () => engine?.router ?? null, env: {}, configPath: config }) } });
    if (station) await once(station.server.listen(0, '127.0.0.1'), 'listening');
    const services = station?.services ?? stationServices({ state: join(root, 'state'), workspace: ws, publicByDefault: () => false, adapters: { pi: adapter, claude: adapter },
      workspaces: { of: (cwd: string) => cwd.startsWith(ws) ? ws : undefined, projects: async () => [], protectedPath: () => false, disabledAt: () => false, deletedAt: () => undefined } } as never, undefined, () => {});
    const launch = parseEngineArgs(['--config', config, '--data-dir', data, '--socket', sock, '--workflows-dir', builtins, '--machine-id', 'm', '--heartbeat-every', '0']);
    if (!station) void services.catchUp();
    engine = await createEngine(launch, { env: { PATH: `${bin}:${process.env.PATH}`, ...given }, home, cwd: root, log() {} }, services);
    await engine.start();
    return { services, engine, station };
  };
  let host = await boot();
  const close = async () => {
    await host.services.mailbox.close(0);
    await host.engine.shutdown('test');
    if (host.station) return host.station.close();
    await Promise.all([...host.services.sessions.hosts.values()].map(session => session.close()));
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
  return { root, ws, config, asked, ends, held, pf, ok, latest, heard,
    get live() { return live; }, get engine() { return host.engine; }, get services() { return host.services; }, get runs() { return host.services.runs(); },
    page(cookie = '') {
      const call = jsonApi((host.station!.server.address() as AddressInfo).port, 'host.test'), headers = { origin: 'https://host.test' };
      return {
        async signIn() { return cookieOf(await call('POST', '/api/web-auth', headers, { password: 'fixture password' })); },
        async phone() {
          const { body: { url } } = await call('POST', '/api/devices/pairing', { ...headers, cookie }, {});
          return cookieOf(await call('POST', '/api/devices/claim', headers, { ticket: /#v1\.([\w-]{43})/.exec(url)![1], name: 'Pixel 7', platform: 'android' }));
        },
        ask: (method: string, path: string, body?: unknown) => call(method, path, { ...headers, cookie }, body),
      };
    },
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
  const { step, round } = await w.show(wi);
  return w.ok(it, 'run', 'decide', wi, ...args, '--expect', `${step ?? ''}@${round}`);
};
