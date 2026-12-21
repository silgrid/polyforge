import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sameModel, type Catalog } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { createHarnesses, piCatalog } from '@polyforge/session';
import type { SessionLifecycle } from '@polyforge/session/service';
import type { ProjectSettings } from '@polyforge/settings';
import { projectButlerModels } from '@polyforge/workspace';
import { readPi } from '@polyforge/settings/service';
import { butlerHandbookPreface, type workflow } from '@polyforge/workflow';
import { candidatePicks, contentFactsOf, projectButler, readyLanes, type Guard } from '../index.ts';
import type { StationWiring } from './connect.ts';

// The owner the butler's session turns run as (the app's services keep their own).
const owner = { kind: 'user' } as const;

export function projectDrivers(c: HubEngine, station: StationWiring, guard: Guard, tokens: TokenRegistry,
  root: string, workflowFor: (project: string) => ReturnType<typeof workflow>, settings: (project: string) => Promise<Partial<ProjectSettings>>) {
  const { bus, sessions, log } = station;
  const { profile: hub, hub: client } = c;
  const machine = c.cfg.machineID;
  const rows = new Map<string, ReturnType<typeof create>>();
  const submissions = new Map<string, Set<string>>();
  // A session restart or project settings change doesn't lift a refusal on this hub connection.
  const denied = new Set<string>();
  async function ready(project: string, machine: string) {
    if (denied.has(project)) return [];
    try {
      return await client.readyItems(project, machine, contentFactsOf);
    } catch (error) {
      if (!(error instanceof AihubError) || ![401, 403, 404].includes(error.httpStatus)) throw error;
      denied.add(project);
      bus.publish(topics.hub(hub), 'queue_fetch_denied', { project, class: 'authorization' });
      log(`${hub}/${project}: queue_fetch_denied (${error.code})`);
      return [];
    }
  }
  const primary = async () => JSON.parse(String(await client.me())).primary_machine_id;
  const projectChain = (config: Partial<ProjectSettings>) => projectButlerModels(config, config.models);
  const driverKey = (cwd: string, config: Partial<ProjectSettings>) =>
    JSON.stringify([cwd, projectChain(config), config.butler?.auto_run, config.butler?.file]);
  let closed = false;
  function create(project: string, cwd: string, config: Partial<ProjectSettings>) {
    const scope = { hub, project };
    const pair = { profile: hub, project, workspace: cwd };
    const old = [...sessions.store.sessions.values()].filter(s => s.butler?.cell === hub && s.butler?.project === project)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
    let generation = old?.butler?.generation ?? 0;
    let id = old?.cwd === cwd ? old.id : undefined;
    let token: string | undefined;
    let state = 'starting', reason: string | undefined, lastHandoverAt: string | undefined;
    let opening: Promise<string> | undefined, retry: NodeJS.Timeout | undefined;
    let unwatch: (() => void) | undefined, failures = 0;
    let switching: Promise<void> | undefined;
    let pendingHandover: string | undefined;
    let consumingHandover = false;
    const source = workflowFor(project);
    const abort = new AbortController();
    function detach() {
      unwatch?.();
      unwatch = undefined;
      const stopped = id ? sessions.stop(owner, { id }) : undefined;
      if (token) tokens.revoke(token);
      token = undefined;
      return stopped;
    }
    async function select() {
      const chain = projectChain(config);
      if (!chain?.length) return await station.available('pi', 'butler') ? { harness: 'pi' as const, requested: undefined } : undefined;
      let catalog: ReturnType<typeof piCatalog> | undefined;
      let agyCatalog: Catalog | null | undefined;
      for (const candidate of chain) {
        const pick = candidatePicks(candidate);
        if (!pick || !await station.available(pick.harness, 'butler').catch(() => false)) continue;
        if (pick.harness === 'pi') {
          if (catalog === undefined) catalog = piCatalog(await readPi(cwd, createHarnesses({ workspace: cwd }).executable('pi')));
          const model = pick.requested.model!;
          if (catalog && !catalog.models.some(m => m.id === model.id && (!model.provider || m.provider === model.provider))) continue;
        }
        if (pick.harness === 'antigravity') {
          if (agyCatalog === undefined) agyCatalog = station.catalog ? await station.catalog(pick.harness, cwd).catch(() => null) : null;
          if (agyCatalog && !agyCatalog.models.some(m => sameModel(m, pick.requested.model))) continue;
        }
        return pick;
      }
    }
    function failed(error: unknown) {
      if (abort.signal.aborted || retry || state === 'stopped') return;
      detach();
      reason = errorText(error);
      if (++failures >= 5) {
        state = 'stopped';
        reason = `连续 ${failures} 次没能拉起：${reason}`;
        return;
      }
      state = 'restarting';
      retry = setTimeout(() => { retry = undefined; void attach().catch(onError); }, 5000 * 2 ** (failures - 1));
      retry.unref?.();
    }
    async function attach() {
      if (retry || state === 'stopped') throw new Error(reason);
      if (opening) return opening;
      if (id && token && sessions.hosts.has(id)) return id;
      opening = open().catch(error => {
        if (state !== 'no-model') failed(error);
        throw error;
      }).finally(() => { opening = undefined; });
      return opening;
    }
    async function open() {
      await detach();
      abort.signal.throwIfAborted();
      const pick = await select();
      abort.signal.throwIfAborted();
      if (!pick) {
        state = 'no-model';
        reason = '项目的模型链里没有本机可用的模型';
        throw new Error(reason);
      }
      if (state === 'no-model') state = 'starting';
      const saved = id ? sessions.store.sessions.get(id) : undefined;
      const resuming = Boolean(saved && saved.harness === pick.harness && sameModel(saved.requested?.model, pick.requested?.model) &&
        saved.requested?.effort === pick.requested?.effort);
      if (!resuming) id = undefined;
      const expectedGeneration = resuming ? saved!.butler!.generation : generation + 1;
      token = tokens.mint({ kind: 'butler', cell: hub, project, wi: '', step: '', spawnN: expectedGeneration, round: 0 });
      const profile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath } };
      const lifecycle = lifecycleFor();
      const session = resuming ? await sessions.resume(owner, { id: saved!.id, profile, lifecycle }, abort.signal) :
        await sessions.start(owner, { ...pick, cwd, profile, lifecycle, butler: { cell: hub, project, generation: generation + 1 } }, abort.signal);
      id = session.id;
      generation = session.butler!.generation;
      tokens.bindSession(token, id);
      unwatch = sessions.hosts.get(id)!.watchExit(() => failed(new Error('会话进程退出了')));
      state = 'running';
      reason = undefined;
      await station.mailbox.migrate(scope, { session: id, generation }).catch(onError);
      return id;
    }
    function onError(error: unknown) {
      log(`${hub}/${project}: ${errorText(error)}`);
    }
    const readProjectHandbook = async () => (await station.handbook?.read(pair))?.text;
    function waitUsage(ready: Promise<void>, ms = 2_000): Promise<void> {
      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(finish, ms);
        timer.unref?.();
        ready.then(finish, finish);
      });
    }
    function lifecycleFor(): SessionLifecycle {
      return {
        async prepare() {
          const [parts, projectText] = await Promise.all([
            Promise.all(butlerHandbookPreface.map(part => source.handbook.read(part).catch(() => undefined))),
            readProjectHandbook().catch(() => undefined),
          ]);
          const handbooks = [...parts, projectText].filter((text): text is string => typeof text === 'string' && text.length > 0)
            .join('\n\n');
          if (pendingHandover) consumingHandover = true;
          return { ...(handbooks ? { handbooks } : {}), ...(pendingHandover ? { handover: pendingHandover } : {}) };
        },
        consumed() {
          if (!consumingHandover) return;
          consumingHandover = false;
          pendingHandover = undefined;
          lastHandoverAt = new Date().toISOString();
        },
        ended(round) {
          if (round.error || abort.signal.aborted) return;
          const decide = () => {
            if (abort.signal.aborted) return;
            const bound = sessions.store.sessions.get(round.id);
            if (!bound || bound.id !== id || bound.butler?.generation !== generation) return;
            const captured = bound.butler.generation;
            const usage = sessions.contextUsage(owner, { id: round.id });
            if (!usage?.usedTokens || usage.usedTokens < Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8)) return;
            const work = handover(round.id, captured);
            switching = work;
            return work.finally(() => { if (switching === work) switching = undefined; });
          };
          if (!round.usage) return decide();
          const work = waitUsage(round.usage).then(decide);
          switching = work;
          return work.finally(() => { if (switching === work) switching = undefined; });
        },
      };
    }
    async function handover(from: string, captured: number) {
      const bound = sessions.store.sessions.get(from);
      if (!bound || bound.id !== id || bound.butler?.generation !== captured) return;
      try {
        const mark = sessions.store.history(from, 1).entryIds.at(-1);
        await sessions.lifecycleTurn(owner, { id: from, text: '请简要记录本轮交接、未决事项和下一步。' }, abort.signal);
        let page = sessions.store.history(from, 100);
        if (mark && !page.entryIds.includes(mark)) page = sessions.store.history(from, Number.MAX_SAFE_INTEGER);
        const at = mark ? page.entryIds.lastIndexOf(mark) : -1;
        const rows = page.messages.flatMap((message, i) => i > at && (message as { role?: string } | null)?.role === 'assistant'
          ? [{ kind: 'message', message: { ...(message as Record<string, unknown>), entryId: page.entryIds[i] } }] : []);
        pendingHandover = `上一代管家交接：${JSON.stringify({ rows, hasMore: false })}`;
        consumingHandover = false;
        await detach();
        id = undefined;
        await attach();
      } catch (error) {
        if (!abort.signal.aborted && state !== 'no-model' && state !== 'restarting' && state !== 'stopped') failed(error);
      }
    }
    const pendingSubmissions = submissions.get(project) ?? new Set<string>();
    submissions.set(project, pendingSubmissions);
    const driver = projectButler({ ...scope, machine, root, bus, guard, pendingSubmissions, settings: config.butler,
      queue: { ready }, capabilities: () => c.capabilities.facts(cwd),
      filing: { primary, count: async ([cmd, ...args]) => (await promisify(execFile)(cmd, args, { cwd, signal: abort.signal })).stdout,
        async createReady({ project, lane, goal, idem }) {
          if (!readyLanes(cwd).includes(lane) || await primary() !== machine) throw new PfError('AUTH-403', 'Cannot file ready');
          await client.createWorkItemIdempotent({ project, goal, bundle_name: lane, status: 'ready', idempotency_key: idem }, 'butler');
        } },
      async turn({ prompt }) {
        if (switching) await switching;
        let current = await attach();
        if (switching) { await switching; current = await attach(); }
        const runtime = sessions.hosts.get(current);
        try {
          await sessions.turn(owner, { id: current, text: prompt, source: 'workflow-system' }, abort.signal);
          failures = 0;
        } catch (error) {
          if (runtime && sessions.hosts.get(current) === runtime) failed(error);
          throw error;
        }
      }, onError });
    return { pair, source, driver, autoStart: config.butler?.auto_run === true, key: driverKey(cwd, config),
      attach: () => attach(),
      async start() { await Promise.all([driver.start(), attach().catch(onError)]); },
      async refresh() {
        if (state === 'no-model') await attach().catch(onError);
        await driver.refresh();
      },
      async restart() {
        clearTimeout(retry); retry = undefined; failures = 0; state = 'starting';
        await detach();
        await attach(); await driver.refresh();
      },
      stop() { clearTimeout(retry); abort.abort(); driver.stop(); return detach(); },
      view() {
        const session = id && state !== 'no-model' ? sessions.store.sessions.get(id) : undefined;
        const model = session?.requested?.model;
        return { cell: hub, project, state, reason, generation, sessionId: session?.id, cwd, lastHandoverAt,
          harness: session?.harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id };
      } };
  }
  async function ensure(project: string, cwd: string, config: Partial<ProjectSettings>) {
    const existing = rows.get(project);
    if (closed || existing?.pair.workspace === cwd) return;
    if (existing) {
      rows.delete(project);
      await existing.stop();
      if (closed || rows.has(project)) return;
    }
    const row = create(project, cwd, config);
    rows.set(project, row);
    await row.start();
  }
  async function reconcile() {
    if (closed) return;
    const wanted = new Set(c.executionDisabled() ? [] : c.plan().projects());
    for (const project of submissions.keys()) if (!wanted.has(project)) submissions.delete(project);
    for (const project of new Set([...wanted, ...rows.keys()])) {
      if (closed) break;
      const cwd = wanted.has(project) ? c.plan().workspaceFor(project) : '';
      const enabled = cwd && !station.disabled(cwd);
      let config: Partial<ProjectSettings> | undefined;
      let failure: PfError | undefined;
      try { if (enabled) config = await settings(project); }
      catch (error) {
        if (!(error instanceof PfError)) throw error;
        failure = error;
      }
      if (closed) break;
      const old = rows.get(project);
      if (failure) {
        if (failure.code === 'DAEMON-414') {
          log(`${hub}/${project}: ${errorText(failure)}`);
          // Only a same-workspace edit can leave frozen runs with this driver.
          if (old?.pair.workspace === cwd) { await old.refresh(); continue; }
        } else if (failure.code !== 'DAEMON-412') throw failure;
      }
      if (config && old?.key === driverKey(cwd, config)) { await old.refresh(); continue; }
      if (old) {
        rows.delete(project);
        await old.stop();
        if (closed) break;
      }
      if (config) await ensure(project, cwd, config);
    }
  }
  async function stop() {
    closed = true;
    const stopping = Array.from(rows.values(), row => row.stop());
    rows.clear();
    await Promise.all(stopping);
  }
  const autoStart = () => [...rows.values()].some(row => row.autoStart);
  return { rows, reconcile, ensure, stop, autoStart };
}
