import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { WorkflowRun } from '@polyforge/contract';
import { run } from '@polyforge/pf/kernel';
import type { Adapter } from '@polyforge/session/host';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { createEngine } from '../../src/engine/index.ts';
import { parseEngineArgs } from '../../src/engine/launch.ts';
import { owner, stationServices } from '../../src/services.ts';

const builtins = fileURLToPath(new URL('../../../../workflows', import.meta.url));
export type Live = { id: string; env: Record<string, string>; prompts: string[]; seen: number; closed: boolean; settle(): void; exit(): void };

export async function world(t: TestContext, name: string, files: Record<string, string>, given: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-run-'));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const ws = join(root, 'ws'), data = join(root, 'data'), home = join(root, 'home'), sock = join(root, 's'), bin = join(root, 'bin');
  const config = join(home, '.config', 'polyforge', 'config.toml'), custom = join(data, 'custom-workflows', name);
  for (const dir of [ws, join(config, '..'), custom, bin]) await mkdir(dir, { recursive: true });
  const asked: string[] = [];
  const aihub = createServer((req, res) => { asked.push(req.url!); res.writeHead(404, { 'content-type': 'application/json' }).end('{"code":"CORE-404","error":"no such ticket"}'); });
  await new Promise<void>(resolve => aihub.listen(0, '127.0.0.1', resolve));
  later(t, () => aihub.close());
  const server = `http://127.0.0.1:${(aihub.address() as AddressInfo).port}`;
  await writeFile(config, `[hub.default]\nserver = "${server}"\nuser_id = "usr_owner"\n[host]\ndefault_models = ["pi:fixture/one"]\n[workspace."${ws}"]\nname = "ws"\nproject.note.hub = "default"\n`, { mode: 0o600 });
  await writeFile(join(bin, 'pf'), '#!/bin/sh\n', { mode: 0o755 });
  for (const [path, text] of Object.entries(files)) {
    await mkdir(dirname(join(custom, path)), { recursive: true });
    await writeFile(join(custom, path), text);
  }

  let live: Live[] = [];
  const adapter = { available: async () => true, accessCapability: async () => ({ refusal: () => undefined }), catalog: async () => ({ models: [{ provider: 'fixture', id: 'one' }] }),
    async start({ id, env, dispatch, onEvent, onExit }: Parameters<Adapter['start']>[0]) {
      const session: Live = { id, env: { ...env, ...dispatch?.env } as Live['env'], prompts: [], seen: 0, closed: false, settle() { onEvent({ type: 'agent_settled' }); }, exit() { onExit(); } };
      const take = (text: string) => {
        session.prompts.push(text);
        onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text }] } });
      };
      live.push(session);
      return {
        async prompt(text: string) { onEvent({ type: 'agent_start' }); take(text); }, async deliver(text: string) { take(text); },
        permissionsBusy: () => false, async abort() { session.settle(); }, close() { session.closed = true; setImmediate(() => onExit()); },
      };
    } } as unknown as Adapter;
  const boot = async () => {
    const services = stationServices({ state: join(root, 'state'), workspace: ws, publicByDefault: () => false, adapters: { pi: adapter, claude: adapter },
      workspaces: { of: (cwd: string) => cwd.startsWith(ws) ? ws : undefined, projects: async () => [], protectedPath: () => false, disabledAt: () => false, deletedAt: () => undefined } } as never, undefined, () => {});
    const launch = parseEngineArgs(['--config', config, '--data-dir', data, '--socket', sock, '--workflows-dir', builtins, '--machine-id', 'm', '--heartbeat-every', '0']);
    const engine = await createEngine(launch, { env: { PATH: `${bin}:${process.env.PATH}`, ...given }, home, cwd: root, log() {} }, services);
    await engine.start();
    return { services, engine };
  };
  let host = await boot();
  const close = async () => {
    await host.services.mailbox.close(0);
    await host.engine.shutdown('test');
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
  return { root, ws, asked, pf, ok, latest, heard,
    get live() { return live; }, get engine() { return host.engine; }, get services() { return host.services; }, get runs() { return host.services.runs(); },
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
