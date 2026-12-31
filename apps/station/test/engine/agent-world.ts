import { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { Router, TokenRegistry } from '@polyforge/identity';
import { run } from '@polyforge/pf/kernel';
import type { Catalog } from '@polyforge/contract';
import type { Access, Adapter, Harness, SessionOptions } from '@polyforge/session/host';
import { saveAgent } from '../../../../test/fixtures/agents.ts';
import { eventually, later } from '../../../../test/fixtures/teardown.ts';
import { executionRoutes } from '../../src/engine/routes.ts';
import { listenStation } from '../../src/faces/socket.ts';
import { owner } from '../../src/services.ts';
import { wiredServices } from './wired.ts';

export type Live = { id: string; harness: Harness; requested?: { model?: { id: string }; effort?: string }; access?: Access; agentPrompt?: string; carried?: string; echo(): void; agents?: Parameters<Adapter['start']>[0]['agents']; prompts: string[]; busy?: boolean; say(text: string): void; settle(extra?: object): void;
  background(status: 'running' | 'completed'): void; turn(): void; crash(): void; killed(): void; exit(): void; raw(event: Record<string, unknown> & { type: string }): void };

/** The host's own socket and `pf`, over harnesses the test speaks for. */
export async function agentWorld(t: TestContext, { antigravity, claude, codexBinary, projects = [], idleExit, catalog, given }: { antigravity?: Adapter; claude?: Adapter; codexBinary?: string; projects?: string[]; idleExit?: { after: number; every: number }; catalog?: Catalog; given?: Pick<SessionOptions, 'skill' | 'workflowCopyDir'> } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'pf-agents-'));
  later(t, () => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const live: Live[] = [], broken = new Set<string>(), absent = new Set<Harness>(), stuck = new Set<string>(), slow = new Map<Harness, Promise<void>>(), checking = new Map<Harness, Promise<void>>(), late = new Set<Harness>(), handled = new Set<Harness>(), defaults: Partial<Record<Harness, { requested?: { model: { id: string } }; access?: Access }>> = {};
  const gone: { at?: string; disabled?: boolean } = {}, places: string[] = [], bound = new Map<string, string[]>();
  const adapter = (harness: Harness): Adapter => ({ available: async () => { await checking.get(harness); return !absent.has(harness); }, accessCapability: async () => ({ refusal: () => undefined }), ...(catalog && { catalog: async () => catalog }),
    async start({ id, requested, access, agentPrompt, carried, agents, onEvent, onExit }: Parameters<Adapter['start']>[0]) {
      if (broken.has(harness) || broken.has(requested?.model?.id ?? '')) throw new Error('no such binary');
      const session: Live = { id, harness, requested, access, agentPrompt, carried, agents, prompts: [],
        echo() { onEvent({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: session.prompts.at(-1)! }] } }); },
        say(text) { onEvent({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text }] } }); },
        settle(extra = {}) { onEvent({ type: 'agent_settled', ...extra }); },
        background(status) { onEvent({ type: 'background_task', taskId: 'b1', kind: 'bash', status, label: 'npm test' }); },
        turn() { onEvent({ type: 'agent_start' }); }, crash() { onExit(new Error('boom')); }, killed() { onExit(new Error('harness exited (SIGKILL)')); }, exit: onExit, raw: onEvent };
      live.push(session);
      await slow.get(harness);
      return {
        async prompt(text: string) {
          session.prompts.push(text);
          onEvent({ type: 'agent_start' });
          if (handled.has(harness)) session.settle();
          else if (!late.has(harness)) session.echo();
        },
        permissionsBusy: () => session.busy === true,
        async deliver() {}, async abort() { session.settle({ aborted: true }); }, close() { if (!stuck.has(id)) setImmediate(() => onExit()); },
      };
    } }) as Adapter;
  const lines = new Proxy({ auto: true, messages: 1800, megabytes: 300, since: 0 }, { set(target, key, value) {
    mkdirSync(join(root, 'state', 'butler'), { recursive: true });
    writeFileSync(join(root, 'state', 'butler', 'settings.json'), JSON.stringify(Object.assign(target, { [key]: value })));
    return true;
  } });
  const boundPairs = () => [...bound].flatMap(([workspace, names]) => names.map(name => {
    const [profile, project] = name.split('/') as [string, string];
    return { workspace, profile, project };
  }));
  const boot = () => {
    const services = wiredServices({ ...given, home: root, state: join(root, 'state'), workspace: root, idleExit, publicByDefault: () => false, initialOptions: (harness: Harness) => defaults[harness],
      workspaces: { of: (cwd: string) => gone.at ? undefined : [...places, ...bound.keys()].find(place => cwd.startsWith(place)) ?? root, roots: () => [...bound.keys()],
        pairs: boundPairs,
        bound: async () => boundPairs().map(({ workspace, profile: hub, project }) => ({ hub, project, workspace })),
        projects: async (at: string) => bound.get(at) ?? projects, protectedPath: () => false, disabledAt: () => gone.disabled, deletedAt: () => gone.at },
      adapters: { pi: adapter('pi'), claude: claude ?? adapter('claude'), codex: { ...adapter('codex'), ...(codexBinary && { taskLaunch: async () => ({ binary: codexBinary }) as never }) }, antigravity: antigravity ?? adapter('antigravity') } }, undefined, () => {});
    later(t, async () => {
      services.sessions.stopTimers?.();
      await Promise.all([...services.sessions.hosts.values()].map(host => host.close()));
    });
    return services;
  };
  let services = boot();
  const router = new Router({ hubs: { resolve: () => ({ profile: 'default' }) } } as never);
  for (const row of executionRoutes.filter(row => row.scope === 'host' && (row.path.startsWith('/agent/') || row.path.startsWith('/msg/local/')))) {
    router.registerRoute(row.method, row.path, row.scope, req => row.handler({ services } as never)(req));
  }
  const socket = join(root, 's');
  const server = await listenStation({ socket, router, tokens: new TokenRegistry() });
  later(t, () => server.close());
  const pf = async (session: string | undefined, args: string[]) => {
    let stdout = '', stderr = '';
    const code = await run(args, { stdin: { readAll: () => Buffer.alloc(0) }, cwd: root,
      stdout: { write: (text: string) => { stdout += text; return true; } }, stderr: { write: (text: string) => { stderr += text; return true; } },
      env: { PATH: process.env.PATH ?? '', HOME: root, XDG_CONFIG_HOME: join(root, 'config'), POLYFORGE_DATA_DIR: join(root, 'data'), PF_DAEMON_SOCKET: socket,
        ...(session && { PF_STATION_SESSION: session })} } as never);
    return { code, stdout, stderr };
  };
  const latest = (id: string) => live.findLast(session => session.id === id)!;
  return { root, gone, places, bound, lines, live, broken, absent, stuck, slow, checking, late, handled, defaults, pf, latest, eventually,
    makeAgent: (agent: Parameters<typeof saveAgent>[1]) => saveAgent(input => services.sessions.agents.change(owner, input), agent),
    get services() { return services; },
    async session(harness: Harness = 'claude', name = '修登录超时') {
      const { id } = await services.sessions.start(owner, { cwd: root, harness });
      await services.sessions.patch(owner, { id, name });
      return id;
    },
    async start(parent: string, ...args: string[]) {
      const { code, stdout, stderr } = await pf(parent, ['agent', 'start', ...args]);
      if (code !== 0) throw new Error(stderr);
      return /agent:([0-9a-f-]+)@localhost/.exec(stdout)![1]!;
    },
    ask: (from: string, to: string, text: string) => pf(from, ['msg', 'send', '--to', `agent:${to}@localhost`, '--text', text]),
    /** What came back to a session, in order, each without its letterhead. */
    results: (id: string) => live.filter(session => session.id === id).flatMap(({ prompts }) => prompts)
      .filter(text => text.includes(' id=result:')).map(text => text.split('\n').slice(2).join('\n').replace(/\n\nReply with id [\s\S]*$/, '')),
    /** The new host starts over what the old one left, as after `kill -9`; `stop` closes the old one first. */
    async restart({ stop = false, ready }: { stop?: boolean; ready?(next: typeof services): unknown } = {}) {
      services.sessions.stopTimers?.();
      if (stop) await Promise.all([...services.sessions.hosts.values()].map(host => host.close()));
      services = boot();
      await ready?.(services);
      await services.catchUp();
      return services;
    } };
}
