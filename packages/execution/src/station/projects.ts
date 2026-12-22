import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { canonicalAgentAddress, sameModel, type Catalog } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { createHarnesses, piCatalog } from '@polyforge/session';
import type { SessionLifecycle } from '@polyforge/session/service';
import type { ProjectSettings } from '@polyforge/settings';
import { projectButlerModels, ticketButlerModels } from '@polyforge/workspace';
import { readPi } from '@polyforge/settings/service';
import { addressBook, stepDuty, type AddressBookEntry } from '@polyforge/messaging';
import { butlerHandbookPreface, type workflow } from '@polyforge/workflow';
import { candidatePicks, contentFactsOf, projectButler, readyLanes, ticketButler, ticketOpen, type Guard, type Run } from '../index.ts';
import type { StationWiring } from './connect.ts';

// The owner the butler's session turns run as (the app's services keep their own).
const owner = { kind: 'user' } as const;

export type TicketBinding = { cwd?: string; context?: string; candidate?: string };

/** The ticket's address book: every member step and the ticket butler, with duties from step brief headings. */
export function ticketAddressBook(guard: Pick<Guard, 'list' | 'members'>, root: string, wi: string): string {
  const members = guard.members(wi);
  const run = guard.list().find(row => row.wi === wi);
  const steps = (run?.lane as { header?: { steps?: readonly { id: string; brief?: string }[] } } | undefined)?.header?.steps ?? [];
  const ordered = [...steps.map(step => step.id).filter(id => id in members.agents),
    ...Object.keys(members.agents).filter(id => !steps.some(step => step.id === id))];
  const entries: AddressBookEntry[] = [];
  for (const step of ordered) {
    const id = members.agents[step];
    if (!id) continue;
    let duty = step;
    const brief = steps.find(row => row.id === step)?.brief;
    if (brief) {
      try { duty = stepDuty(readFileSync(join(root, wi, 'lane', brief), 'utf8'), step); }
      catch { duty = step; }
    }
    try { entries.push({ member: step, address: canonicalAgentAddress(id), duty }); } catch { /* skip invalid id */ }
  }
  if (members.butler) {
    try { entries.push({ member: 'butler', address: canonicalAgentAddress(members.butler), duty: '票管家' }); } catch { /* skip invalid id */ }
  }
  return addressBook(entries);
}

export function projectDrivers(c: HubEngine, station: StationWiring, guard: Guard, tokens: TokenRegistry,
  root: string, workflowFor: (project: string) => ReturnType<typeof workflow>, settings: (project: string) => Promise<Partial<ProjectSettings>>) {
  const { bus, sessions, log } = station;
  const { profile: hub, hub: client } = c;
  const machine = c.cfg.machineID;
  const rows = new Map<string, ReturnType<typeof create>>();
  const tickets = new Map<string, Map<string, ReturnType<typeof create>>>();
  const ticketOwners = new Map<string, string>();
  const bindings = new Map<string, TicketBinding>();
  let closed = false;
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
  const ticketChain = (config: Partial<ProjectSettings>) => ticketButlerModels(config, config.models);
  const driverKey = (cwd: string, config: Partial<ProjectSettings>) =>
    JSON.stringify([cwd, projectChain(config), config.butler?.auto_run, config.butler?.file]);
  const bindingKey = (project: string, wi: string) => `${project}\0${wi}`;
  function rowFor(project: string, wi?: string) {
    return wi === undefined ? rows.get(project) : tickets.get(project)?.get(wi);
  }
  function create(project: string, cwd: string, config: Partial<ProjectSettings>, role: { wi?: string } = {},
    initialBinding: TicketBinding = {}, onRemoved?: () => void) {
    const wi = role.wi;
    const ticket = wi !== undefined;
    const scope = { hub, project };
    const pair = { profile: hub, project, workspace: cwd };
    const matches = (session: { kind?: string; butler?: { cell: string; project: string; wi?: string } }) =>
      session.kind === 'butler' && session.butler?.cell === hub && session.butler?.project === project &&
      (session.butler?.wi ?? undefined) === wi;
    const allMatching = () => [...sessions.store.sessions.values()].filter(matches);
    const maxGeneration = () => allMatching().reduce((max, session) => Math.max(max, session.butler!.generation), 0);
    const activeSaved = () => allMatching().filter(session => !session.archived)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
    const saved = activeSaved();
    let generation = saved ? saved.butler!.generation : maxGeneration() + 1;
    let id = saved?.cwd === cwd ? saved.id : undefined;
    let token: string | undefined;
    let state = 'starting', reason: string | undefined, lastHandoverAt: string | undefined;
    let opening: Promise<string> | undefined, retry: NodeJS.Timeout | undefined;
    let unwatch: (() => void) | undefined, failures = 0;
    let switching: Promise<void> | undefined;
    let pendingHandover: string | undefined;
    let consumingHandover = false;
    let binding: TicketBinding = { ...initialBinding };
    let pendingRemoval = false, removed = false;
    const source = workflowFor(project);
    const abort = new AbortController();
    const roleKey = ticket ? 'ticket' as const : 'project' as const;
    const currentRun = () => wi === undefined ? undefined
      : guard.list().find(run => run.wi === wi && run.lane.project === project);
    function detach() {
      unwatch?.();
      unwatch = undefined;
      const stopped = id ? sessions.stop(owner, { id }) : undefined;
      if (token) tokens.revoke(token);
      token = undefined;
      return stopped;
    }
    async function select() {
      const chain = binding.candidate ? [binding.candidate] : ticket ? ticketChain(config) : projectChain(config);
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
      if (removed) throw new Error('票行已撤下');
      if (opening) return opening;
      if (id && token && sessions.hosts.has(id)) return id;
      opening = open().catch(error => {
        if (state !== 'no-model') failed(error);
        throw error;
      }).finally(() => { opening = undefined; });
      return opening;
    }
    async function readBooks() {
      const [parts, projectText] = await Promise.all([
        Promise.all(butlerHandbookPreface[roleKey].map(part => source.handbook.read(part).catch(() => undefined))),
        station.handbook?.read(pair).catch(() => undefined),
      ]);
      const handbooks = [...parts, projectText?.text].filter((text): text is string => typeof text === 'string' && text.length > 0).join('\n\n');
      const book = createHash('sha256').update(handbooks).digest('hex');
      return { handbooks, book };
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
      const { handbooks, book } = await readBooks();
      const previous = id ? sessions.store.sessions.get(id) : undefined;
      let resuming = Boolean(previous && previous.harness === pick.harness &&
        sameModel(previous.requested?.model, pick.requested?.model) && previous.requested?.effort === pick.requested?.effort);
      let bookChanged = false;
      if (previous && resuming) {
        if (!previous.butler?.book) resuming = false;
        else if (previous.butler.book !== book) bookChanged = true;
      }
      if (!resuming) id = undefined;
      const expectedGeneration = resuming ? previous!.butler!.generation : maxGeneration() + 1;
      token = tokens.mint({ kind: 'butler', cell: hub, project, wi: wi ?? '', step: '', spawnN: expectedGeneration, round: 0 });
      const profile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath } };
      const lifecycle = lifecycleFor(handbooks, book);
      const butlerKey = { cell: hub, project, generation: expectedGeneration, ...(wi !== undefined && { wi }), book };
      const session = resuming ? await sessions.resume(owner, { id: previous!.id, profile, lifecycle }, abort.signal) :
        await sessions.start(owner, { ...pick, cwd, profile, lifecycle, butler: butlerKey }, abort.signal);
      id = session.id;
      generation = session.butler!.generation;
      tokens.bindSession(token, id);
      unwatch = sessions.hosts.get(id)!.watchExit(() => failed(new Error('会话进程退出了')));
      state = 'running';
      reason = undefined;
      if (bookChanged) {
        const oldId = id;
        let summary: string | undefined;
        try { summary = await summaryOf(oldId, generation); }
        catch (error) { if (!abort.signal.aborted) log(`${hub}/${project}: 手册换代交接：${errorText(error)}`); }
        pendingHandover = summary;
        consumingHandover = false;
        await detach();
        abort.signal.throwIfAborted();
        id = undefined;
        const nextGeneration = Math.max(generation, maxGeneration()) + 1;
        token = tokens.mint({ kind: 'butler', cell: hub, project, wi: wi ?? '', step: '', spawnN: nextGeneration, round: 0 });
        const nextProfile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath } };
        const nextLifecycle = lifecycleFor(handbooks, book);
        const nextKey = { cell: hub, project, generation: nextGeneration, ...(wi !== undefined && { wi }), book };
        const next = await sessions.start(owner, { ...pick, cwd, profile: nextProfile, lifecycle: nextLifecycle, butler: nextKey }, abort.signal);
        id = next.id;
        generation = next.butler!.generation;
        tokens.bindSession(token, id);
        unwatch = sessions.hosts.get(id)!.watchExit(() => failed(new Error('会话进程退出了')));
        state = 'running';
        reason = undefined;
      }
      if (previous && previous.id !== id) await station.mailbox.migrateSession(scope, previous.id, wi).catch(onError);
      await station.mailbox.migrate(scope, { session: id, generation }, wi).catch(onError);
      return id;
    }
    function onError(error: unknown) {
      log(`${hub}/${project}: ${errorText(error)}`);
    }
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
    function lifecycleFor(handbooks: string, _book: string): SessionLifecycle {
      return {
        async prepare() {
          if (pendingHandover) consumingHandover = true;
          const book = ticket && wi !== undefined ? ticketAddressBook(guard, root, wi) : '';
          const preface = [handbooks, binding.context, book].filter((text): text is string => typeof text === 'string' && text.length > 0).join('\n\n');
          return { ...(preface ? { handbooks: preface } : {}), ...(pendingHandover ? { handover: pendingHandover } : {}) };
        },
        consumed() {
          if (!consumingHandover) return;
          consumingHandover = false;
          pendingHandover = undefined;
          lastHandoverAt = new Date().toISOString();
        },
        ended(round) {
          if (ticket) {
            const run = currentRun();
            if (pendingRemoval || (run && !ticketOpen(run))) { finishRemove(); return; }
          }
          if (round.error || abort.signal.aborted) return;
          const decide = async () => {
            if (abort.signal.aborted) return;
            const bound = sessions.store.sessions.get(round.id);
            if (!bound || bound.id !== id || bound.butler?.generation !== generation) return;
            const captured = bound.butler.generation;
            const usage = sessions.contextUsage(owner, { id: round.id });
            if (usage?.usedTokens && usage.usedTokens >= Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8)) {
              await handover(round.id, captured);
              if (ticket && currentRun()?.status === 'needs_owner' && !abort.signal.aborted) await detach();
              return;
            }
            if (ticket && currentRun()?.status === 'needs_owner') await detach();
          };
          if (!round.usage) {
            const usage = sessions.contextUsage(owner, { id: round.id });
            const handoverDue = Boolean(usage?.usedTokens && usage.usedTokens >= Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8));
            if (!handoverDue && !(ticket && currentRun()?.status === 'needs_owner')) return;
            const work = decide();
            switching = work;
            return work.finally(() => { if (switching === work) switching = undefined; });
          }
          const work = waitUsage(round.usage).then(decide);
          switching = work;
          return work.finally(() => { if (switching === work) switching = undefined; });
        },
      };
    }
    async function summaryOf(from: string, captured: number) {
      const bound = sessions.store.sessions.get(from);
      if (!bound || bound.id !== id || bound.butler?.generation !== captured) return undefined;
      const mark = sessions.store.history(from, 1).entryIds.at(-1);
      await sessions.lifecycleTurn(owner, { id: from, text: '请简要记录本轮交接、未决事项和下一步。' }, abort.signal);
      let page = sessions.store.history(from, 100);
      if (mark && !page.entryIds.includes(mark)) page = sessions.store.history(from, Number.MAX_SAFE_INTEGER);
      const at = mark ? page.entryIds.lastIndexOf(mark) : -1;
      const rows = page.messages.flatMap((message, i) => i > at && (message as { role?: string } | null)?.role === 'assistant'
        ? [{ kind: 'message', message: { ...(message as Record<string, unknown>), entryId: page.entryIds[i] } }] : []);
      return `上一代管家交接：${JSON.stringify({ rows, hasMore: false })}`;
    }
    async function handover(from: string, captured: number) {
      try {
        const summary = await summaryOf(from, captured);
        if (!summary) return;
        pendingHandover = summary;
        consumingHandover = false;
        await detach();
        const replaced = id;
        id = undefined;
        await attach();
        if (replaced) await station.mailbox.migrateSession(scope, replaced, wi).catch(onError);
      } catch (error) {
        if (!abort.signal.aborted && state !== 'no-model' && state !== 'restarting' && state !== 'stopped') failed(error);
      }
    }
    const pendingSubmissions = submissions.get(project) ?? new Set<string>();
    submissions.set(project, pendingSubmissions);
    const driver = ticket ? ticketButler({ ...scope, wi, machine, root, bus, guard, pendingSubmissions, settings: config.butler,
      queue: { ready }, capabilities: () => c.capabilities.facts(cwd),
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
      }, onError }) : projectButler({ ...scope, machine, root, bus, guard, pendingSubmissions, settings: config.butler,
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
    function finishRemove() {
      if (removed) return;
      removed = true;
      pendingRemoval = false;
      clearTimeout(retry); retry = undefined;
      abort.abort();
      driver.stop();
      const stopped = detach();
      for (const session of allMatching()) {
        if (!session.archived) sessions.store.update(session, { archived: true });
      }
      onRemoved?.();
      if (stopped instanceof Promise) void stopped.catch(onError);
    }
    function requestRemove(force = false) {
      if (removed || pendingRemoval) return;
      if (!force && id && sessions.hosts.get(id)?.status().running) { pendingRemoval = true; return; }
      finishRemove();
    }
    return { pair, source, driver, config, wi, autoStart: config.butler?.auto_run === true, key: driverKey(cwd, config),
      setBinding(next: TicketBinding) { binding = { ...binding, ...next }; },
      attach: () => attach(),
      async start() { if (ticket) await driver.start(); else await Promise.all([driver.start(), attach().catch(onError)]); },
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
      remove: (force = false) => requestRemove(force),
      view() {
        const session = id && state !== 'no-model' ? sessions.store.sessions.get(id) : undefined;
        const model = session?.requested?.model;
        return { cell: hub, project, ...(wi !== undefined && { wi }), state, reason, generation, sessionId: session?.id, cwd, lastHandoverAt,
          harness: session?.harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id };
      } };
  }
  function ensureTicket(project: string, wi: string) {
    if (closed) return;
    const existing = tickets.get(project)?.get(wi);
    if (existing) return;
    const projectRow = rows.get(project);
    if (!projectRow) return;
    const map = tickets.get(project) ?? new Map<string, ReturnType<typeof create>>();
    tickets.set(project, map);
    const binding = bindings.get(bindingKey(project, wi)) ?? {};
    bindings.delete(bindingKey(project, wi));
    const row = create(project, binding.cwd ?? projectRow.pair.workspace, projectRow.config, { wi }, binding, () => {
      const current = tickets.get(project);
      if (current?.get(wi) === row) {
        current.delete(wi);
        if (!current.size) tickets.delete(project);
        if (ticketOwners.get(wi) === project) ticketOwners.delete(wi);
      }
    });
    map.set(wi, row);
    ticketOwners.set(wi, project);
    void row.start().catch(error => log(`${hub}/${project}/${wi}: ${errorText(error)}`));
  }
  function removeTicket(project: string, wi: string, force = false) {
    const row = tickets.get(project)?.get(wi);
    if (row) row.remove(force);
  }
  function removeTickets(project: string) {
    for (const row of [...(tickets.get(project)?.values() ?? [])]) row.remove(true);
  }
  function syncTicket(event: Run | { wi: string; removed: true }) {
    if ('removed' in event) {
      const project = ticketOwners.get(event.wi);
      if (project) removeTicket(project, event.wi);
      return;
    }
    if (closed) return;
    const run = event;
    const { project } = run.lane;
    if (!ticketOpen(run)) {
      removeTicket(project, run.wi);
      return;
    }
    rows.get(project)?.driver.watch(run.wi);
    ensureTicket(project, run.wi);
  }
  function bindTicket(project: string, wi: string, binding: TicketBinding) {
    bindings.set(bindingKey(project, wi), { ...bindings.get(bindingKey(project, wi)), ...binding });
    tickets.get(project)?.get(wi)?.setBinding(binding);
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
    for (const project of new Set([...wanted, ...rows.keys(), ...tickets.keys()])) {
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
      else removeTickets(project);
    }
    if (!closed) for (const run of guard.list()) syncTicket(run);
  }
  async function stop() {
    closed = true;
    const stopping = [...rows.values(), ...[...tickets.values()].flatMap(map => [...map.values()])].map(row => row.stop());
    rows.clear();
    tickets.clear();
    ticketOwners.clear();
    bindings.clear();
    await Promise.all(stopping);
  }
  const autoStart = () => [...rows.values()].some(row => row.autoStart);
  return { rows, tickets, rowFor, reconcile, ensure, syncTicket, bindTicket,
    ticketsOf: (project: string) => [...(tickets.get(project)?.values() ?? [])], stop, autoStart };
}
