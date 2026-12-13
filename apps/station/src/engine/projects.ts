import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { candidatePicks, contentFactsOf, projectButler, type Guard } from '@polyforge/execution';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { butlerAddress } from '@polyforge/messaging';
import type { ProjectSettings } from '@polyforge/settings';
import type { workflow } from '@polyforge/workflow';
import { readyLanes } from '../../../pf/src/verbs/file/butler.ts';
import { owner, type StationServices } from '../services.ts';

export function projectDrivers(c: HubEngine, station: StationServices, guard: Guard, tokens: TokenRegistry,
  root: string, workflowFor: (project: string) => ReturnType<typeof workflow>, settings: (project: string) => Partial<ProjectSettings>) {
  const { bus, mailbox, sessions, log } = station;
  const { profile: hub, hub: client } = c;
  const machine = c.cfg.machineID;
  const rows = new Map<string, ReturnType<typeof create>>();
  const primary = async () => JSON.parse(String(await client.me())).primary_machine_id;
  let closed = false;
  function create(project: string, cwd: string, config: Partial<ProjectSettings>) {
    const scope = { hub, project };
    const pair = { profile: hub, project, workspace: cwd };
    const old = [...sessions.store.sessions.values()].filter(s => s.butler?.cell === hub && s.butler?.project === project)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
    let generation = old?.butler?.generation ?? 0;
    let id = old?.cwd === cwd ? old.id : undefined;
    let token: string | undefined;
    let state = 'starting', reason: string | undefined;
    const source = workflowFor(project);
    const abort = new AbortController();
    function detach() {
      if (id) sessions.stop(owner, { id });
      if (token) tokens.revoke(token);
      token = undefined;
    }
    async function attach() {
      if (id && token && sessions.hosts.has(id)) return id;
      detach();
      abort.signal.throwIfAborted();
      const pick = config.models?.length ? candidatePicks(config.models[0]) : { harness: 'pi' as const };
      if (!pick || !await station.available(pick.harness)) {
        state = 'no-model';
        throw new Error('No available project model');
      }
      abort.signal.throwIfAborted();
      token = tokens.mint({ kind: 'butler', cell: hub, project, wi: '', step: '', spawnN: generation, round: 0 });
      const profile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath } };
      const session = id ? await sessions.resume(owner, { id, profile }, abort.signal) :
        await sessions.start(owner, { ...pick, cwd, profile, butler: { cell: hub, project, generation: ++generation } }, abort.signal);
      id = session.id;
      tokens.bindSession(token, id);
      state = 'running';
      reason = undefined;
      return id;
    }
    function onError(error: unknown) {
      reason = errorText(error);
      log(`${hub}/${project}: ${reason}`);
    }
    const driver = projectButler({ ...scope, machine, root, bus, guard, settings: config.butler, handbook: source.handbook,
      projectHandbook: async () => (await station.handbook?.read(pair))?.text,
      mailbox: { address: butlerAddress(scope), box: mailbox.for({ kind: 'butler' }, scope) },
      queue: { ready: (p, m) => client.readyItems(p, m, contentFactsOf) }, capabilities: () => c.capabilities.facts(cwd),
      filing: { primary, count: async ([cmd, ...args]) => (await promisify(execFile)(cmd, args, { cwd, signal: abort.signal })).stdout,
        async createReady({ project, lane, goal, idem }) {
          if (!readyLanes(cwd).includes(lane) || await primary() !== machine) throw new PfError('AUTH-403', 'Cannot file ready');
          await client.createWorkItemIdempotent({ project, goal, bundle_name: lane, status: 'ready', idempotency_key: idem }, 'butler');
        } },
      async turn({ prompt }) {
        const current = await attach();
        try {
          await sessions.turn(owner, { id: current, text: prompt }, abort.signal);
          const usage = sessions.contextUsage(owner, { id: current });
          if (usage?.usedTokens && usage.usedTokens >= Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8)) {
            await sessions.turn(owner, { id: current, text: '请简要记录本轮交接、未决事项和下一步。' }, abort.signal);
            const handover = sessions.history(owner, { id: current, tail: 8 });
            detach(); id = undefined;
            await sessions.turn(owner, { id: await attach(), text: `上一代管家交接：${JSON.stringify(handover)}` }, abort.signal);
          }
        } catch (error) { detach(); state = 'restarting'; throw error; }
      }, onError });
    return { pair, source, driver, key: JSON.stringify([cwd, config]),
      async start() { await driver.start(); },
      async restart() { detach(); id = undefined; await attach(); await driver.refresh(); },
      stop() { abort.abort(); driver.stop(); detach(); },
      view() {
        const session = id && sessions.store.sessions.get(id);
        return { cell: hub, project, state, reason, generation, sessionId: id, cwd,
          harness: session ? session.harness : undefined, model: session ? session.requested?.model?.id : undefined };
      } };
  }
  async function reconcile() {
    if (closed) return;
    const wanted = new Set(c.executionDisabled() ? [] : c.plan().projects());
    for (const project of new Set([...wanted, ...rows.keys()])) {
      if (closed) break;
      const cwd = wanted.has(project) ? c.plan().workspaceFor(project) : '';
      const enabled = cwd && !station.disabled(cwd);
      const config = enabled ? settings(project) : {};
      const old = rows.get(project);
      if (enabled && old?.key === JSON.stringify([cwd, config])) { await old.driver.refresh(); continue; }
      old?.stop(); rows.delete(project);
      if (!enabled) continue;
      const row = create(project, cwd, config);
      rows.set(project, row);
      await row.start();
    }
  }
  return { rows, reconcile, stop() { closed = true; for (const row of rows.values()) row.stop(); rows.clear(); } };
}
