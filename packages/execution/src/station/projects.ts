import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { promisify } from 'node:util';
import { candidatePicks, sameModel, type Catalog, type SettingsProblems } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { createHarnesses, piCatalog } from '@polyforge/session';
import type { SessionLifecycle } from '@polyforge/session/service';
import type { ProjectSettings } from '@polyforge/settings';
import { ticketButlerModels } from '@polyforge/workspace';
import { readPi } from '@polyforge/settings/service';
import { butlerHandbookPreface, type workflow } from '@polyforge/workflow';
import { contentFactsOf, projectProgram, readTicketHandbook, readyLanes, ticketButler, ticketOpen, type Guard, type Run, type TicketButlerOptions } from '../index.ts';
import type { StationWiring } from './connect.ts';
import type { TicketStarts } from './starts.ts';
import { ticketPreface } from '../addressbook.ts';

// The owner the butler's session turns run as (the app's services keep their own).
const owner = { kind: 'user' } as const;
const handbookWaitMs = 20_000;
async function within<T>(ms: number, task: Promise<T>): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`AIHub 超过 ${ms / 1000} 秒没有回答`)), ms);
  try { return await Promise.race([task, late]); } finally { clearTimeout(timer); }
}

/** AIHub answered a project's settings and they do not parse. */
export class InvalidSettings extends PfError {
  readonly problems: SettingsProblems;
  constructor(detail: string, { unknown, invalid }: SettingsProblems) {
    super('DAEMON-414', detail);
    this.problems = { unknown, ...(invalid !== undefined && { invalid }) };
  }
}

/** A mapped project whose settings cannot be used now: none of its tickets starts. */
export type UnreadProject = { pair: { profile: string; project: string; workspace: string }; reason: string; problems?: SettingsProblems };

export function projectDrivers(c: HubEngine, station: StationWiring, guard: Guard, tokens: TokenRegistry,
  root: string, handbook: ReturnType<typeof workflow>['handbook'], settings: (project: string) => Promise<Partial<ProjectSettings>>,
  { starts, taking, park }: { starts: TicketStarts; taking(wi: string): boolean; park: TicketButlerOptions['park'] }) {
  const { bus, sessions, log } = station;
  const { profile: hub, hub: client } = c;
  const machine = c.cfg.machineID;
  const rows = new Map<string, ReturnType<typeof createProgram>>();
  const tickets = new Map<string, Map<string, ReturnType<typeof createTicket>>>();
  const ticketOwners = new Map<string, string>();
  const unread = new Map<string, UnreadProject>();
  /** The ends under way of the butlers whose ticket is gone. */
  const ending = new Set<Promise<unknown>>();
  let closed = false;
  // A session restart or project settings change doesn't lift a refusal on this hub connection.
  const denied = new Set<string>();
  async function ready(project: string, machine: string) {
    if (denied.has(project)) return undefined;
    try {
      return await client.readyItems(project, machine, contentFactsOf);
    } catch (error) {
      if (!(error instanceof AihubError) || ![401, 403, 404].includes(error.httpStatus)) throw error;
      denied.add(project);
      bus.publish(topics.hub(hub), 'queue_fetch_denied', { project, class: 'authorization' });
      log(`${hub}/${project}: queue_fetch_denied (${error.code})`);
      return undefined;
    }
  }
  /** This AIHub's reminders of tickets that have not started. */
  const reminders = () => station.mailbox.notices('ready-wait:').filter(m => m.hub === hub);
  const primary = async () => JSON.parse(String(await client.me())).primary_machine_id;
  const driverKey = (cwd: string, config: Partial<ProjectSettings>) => JSON.stringify([cwd, config.butler]);
  function rowFor(project: string): ReturnType<typeof createProgram> | undefined;
  function rowFor(project: string, wi: string): ReturnType<typeof createTicket> | undefined;
  function rowFor(project: string, wi?: string) {
    return wi === undefined ? rows.get(project) : tickets.get(project)?.get(wi);
  }
  function createProgram(project: string, cwd: string, config: Partial<ProjectSettings>) {
    const abort = new AbortController();
    const driver = projectProgram({ hub, project, machine, bus, guard, starts, taking, settings: config.butler,
      queue: { ready }, capabilities: () => c.capabilities.facts(cwd),
      remind: (item, reason) => {
        const at = new Date().toISOString();
        void station.mailbox.ingest({ id: `ready-wait:${hub}:${item.id}:${at}`, from: 'user:owner@localhost', to: 'user:owner@localhost',
          text: `${item.slug || item.id} 就绪超过 30 分钟还没开跑：${reason}`, at, read: false, status: 'delivered', source: 'system',
          notice: true, hub, project, ref: { wi: item.id }, ...(item.slug && { slug: item.slug }), reason }).catch(onError);
      },
      reminded: wi => reminders().some(m => m.project === project && m.ref?.wi === wi),
      keep(wis) {
        const mine = reminders().filter(m => m.project === project);
        const newest = new Map(mine.map(m => [m.ref?.wi, m.id]));
        for (const { id, ref } of mine) if (!wis.has(ref?.wi ?? '') || newest.get(ref?.wi) !== id) station.mailbox.retract(id);
      },
      filing: { primary, count: async ([cmd, ...args]) => (await promisify(execFile)(cmd, args, { cwd, signal: abort.signal })).stdout,
        async createReady({ project, lane, goal, idem }) {
          if (!readyLanes(cwd).includes(lane) || await primary() !== machine) throw new PfError('AUTH-403', 'Cannot file ready');
          await client.createWorkItemIdempotent({ project, goal, bundle_name: lane, status: 'ready', idempotency_key: idem }, 'butler');
        } }, onError });
    function onError(error: unknown) { log(`${hub}/${project}: ${errorText(error)}`); }
    return { pair: { profile: hub, project, workspace: cwd }, driver, config,
      autoStart: config.butler?.auto_run === true, key: driverKey(cwd, config),
      stop() { abort.abort(); driver.stop(); } };
  }
  function createTicket(project: string, wi: string, cwd: string, config: Partial<ProjectSettings>, onRemoved: () => void) {
    const scope = { hub, project };
    const pair = { profile: hub, project, workspace: cwd };
    const matches = (session: { kind?: string; butler?: { cell: string; project: string; wi: string } }) =>
      session.kind === 'butler' && session.butler?.cell === hub && session.butler?.project === project &&
      session.butler?.wi === wi;
    const allMatching = () => [...sessions.store.sessions.values()].filter(matches);
    const maxGeneration = () => allMatching().reduce((max, session) => Math.max(max, session.butler!.generation), 0);
    const activeSaved = () => allMatching().filter(session => !session.archived)
      .sort((a, b) => b.butler!.generation - a.butler!.generation)[0];
    const saved = activeSaved();
    let generation = saved ? saved.butler!.generation : maxGeneration() + 1;
    let id = saved?.cwd === cwd ? saved.id : undefined;
    let token: string | undefined;
    let state = 'starting', reason: string | undefined, lastHandoverAt: string | undefined;
    let opening: Promise<string> | undefined, coming: Promise<unknown> | undefined, retry: NodeJS.Timeout | undefined;
    let unwatch: (() => void) | undefined, failures = 0;
    let switching: Promise<void> | undefined;
    let pendingHandover: string | undefined;
    let consumingHandover = false;
    let pendingRemoval = false, removed = false;
    const abort = new AbortController();
    function become(next: string, why?: string) {
      state = next;
      reason = why;
      bus.publish(topics.butler(hub, project), 'butler.state', { wi, state, ...(reason && { reason }) });
    }
    const currentRun = () => guard.list().find(run => run.wi === wi && run.lane.project === project);
    function detach() {
      unwatch?.();
      unwatch = undefined;
      const stopped = id ? sessions.stop(owner, { id }) : undefined;
      if (token) tokens.revoke(token);
      token = undefined;
      return stopped;
    }
    async function select() {
      const chain = ticketButlerModels(config, c.live.getDefaultModels());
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
      const why = errorText(error);
      if (++failures >= 5) { become('stopped', `连续 ${failures} 次没能拉起：${why}`); return; }
      become('restarting', why);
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
      let unread = false;
      const [parts, projectText] = await Promise.all([
        Promise.all(butlerHandbookPreface.map(part => handbook.read(part).catch(() => undefined))),
        within(handbookWaitMs, readTicketHandbook(client, project)).catch(error => {
          unread = true;
          onError(new Error(`项目手册没读到，下一条输入再读：${errorText(error)}`));
          return undefined;
        }),
      ]);
      const handbooks = [...parts, projectText?.text].filter((text): text is string => typeof text === 'string' && text.length > 0).join('\n\n');
      // A failed read is not a handbook change: without a hash the session keeps the one it has.
      const book = unread ? undefined : createHash('sha256').update(handbooks).digest('hex');
      return { handbooks, book };
    }
    async function open() {
      await detach();
      abort.signal.throwIfAborted();
      const pick = await select();
      abort.signal.throwIfAborted();
      if (!pick) {
        become('no-model', '票管家的模型链里没有本机可用的模型');
        throw new Error(reason);
      }
      if (state === 'no-model') become('starting');
      const previous = id ? sessions.store.sessions.get(id) : undefined;
      const resuming = Boolean(previous && previous.harness === pick.harness &&
        sameModel(previous.requested?.model, pick.requested?.model) && previous.requested?.effort === pick.requested?.effort);
      if (!resuming) id = undefined;
      const expectedGeneration = resuming ? previous!.butler!.generation : maxGeneration() + 1;
      token = tokens.mint({ kind: 'butler', cell: hub, project, wi, step: '', spawnN: expectedGeneration, round: 0 });
      const profile = { kind: 'interactive' as const, env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: c.cfg.socketPath } };
      const butlerKey = { cell: hub, project, wi, generation: expectedGeneration };
      const started = resuming ? sessions.resume(owner, { id: previous!.id, profile, lifecycle: lifecycle() }, abort.signal) :
        sessions.start(owner, { ...pick, cwd, profile, lifecycle: lifecycle(), butler: butlerKey }, abort.signal);
      coming = started;
      const session = await started;
      id = session.id;
      generation = session.butler!.generation;
      tokens.bindSession(token, id);
      unwatch = sessions.hosts.get(id)!.watchExit(() => failed(new Error('会话进程退出了')));
      become('running');
      if (previous && previous.id !== id) await station.mailbox.migrateSession(scope, previous.id, wi).catch(onError);
      await station.mailbox.migrate(scope, { session: id, generation }, wi).catch(onError);
      return id;
    }
    function onError(error: unknown) {
      log(`${hub}/${project}/${wi}: ${errorText(error)}`);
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
    function lifecycle(): SessionLifecycle {
      // `carried`: an input took the handbooks without the project's own, which could not be read.
      let sent: string | undefined, carried = false;
      return {
        async prepare() {
          sent = undefined;
          const { handbooks, book } = await readBooks();
          if (carried && book === undefined) return;
          const session = sessions.store.sessions.get(id!);
          const changed = session?.firstMessage !== undefined && book !== undefined && session.butler?.book !== book;
          const current = changed && handbooks ? `手册已更新：以下面这份为准，前文里的旧手册作废。\n\n${handbooks}` : handbooks;
          const preface = ticketPreface({ handbooks: current, guard, root, wi });
          sent = book;
          if (pendingHandover) consumingHandover = true;
          return { ...(preface ? { handbooks: preface } : {}), ...(pendingHandover ? { handover: pendingHandover } : {}) };
        },
        consumed() {
          const session = sent && id ? sessions.store.sessions.get(id) : undefined;
          if (session && session.butler!.book !== sent) sessions.store.update(session, { butler: { ...session.butler!, book: sent! } });
          if (consumingHandover) {
            consumingHandover = false;
            pendingHandover = undefined;
            lastHandoverAt = new Date().toISOString();
          }
          carried = true;
          return sent !== undefined;
        },
        ended(round) {
          const run = currentRun();
          if (pendingRemoval || (run && !ticketOpen(run))) { finishRemove(); return; }
          if (round.error || abort.signal.aborted) return;
          const decide = async () => {
            if (abort.signal.aborted) return;
            const bound = sessions.store.sessions.get(round.id);
            if (!bound || bound.id !== id || bound.butler?.generation !== generation) return;
            const captured = bound.butler.generation;
            const usage = sessions.contextUsage(owner, { id: round.id });
            if (usage?.usedTokens && usage.usedTokens >= Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8)) {
              await handover(round.id, captured);
              if (currentRun()?.status === 'needs_owner' && !abort.signal.aborted) await detach();
              return;
            }
            if (currentRun()?.status === 'needs_owner') await detach();
          };
          if (!round.usage) {
            const usage = sessions.contextUsage(owner, { id: round.id });
            const handoverDue = Boolean(usage?.usedTokens && usage.usedTokens >= Math.min(station.threshold(), (usage.contextWindow || Infinity) * 0.8));
            if (!handoverDue && currentRun()?.status !== 'needs_owner') return;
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
    const driver = ticketButler({ ...scope, wi, root, bus, guard, park,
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
    /** Resolves once its session has ended, one still starting included. */
    function end() {
      clearTimeout(retry); retry = undefined;
      abort.abort();
      driver.stop();
      return Promise.all([detach(), coming?.catch(() => {})]);
    }
    function finishRemove() {
      if (removed) return;
      removed = true;
      pendingRemoval = false;
      const ended = end().catch(onError).finally(() => ending.delete(ended));
      ending.add(ended);
      for (const session of allMatching()) {
        if (!session.archived) sessions.store.update(session, { archived: true });
      }
      onRemoved();
      bus.publish(topics.run(hub, wi), 'ticket.removed', { wi });
    }
    function requestRemove(force = false) {
      if (removed || (pendingRemoval && !force)) return;
      if (!force && id && sessions.hosts.get(id)?.status().running) { pendingRemoval = true; return; }
      finishRemove();
    }
    return { pair, driver, wi, attach: () => attach(), start: () => driver.start(),
      async checkStuck() {
        // A butler that is not up shows why on the card instead.
        const host = id && state === 'running' && !switching ? sessions.hosts.get(id) : undefined;
        if (guard.slots.snapshot().paused || (host && !host.held && !host.backgroundRunning)) await driver.checkStuck().catch(onError);
      },
      async restart() {
        // A retry follows the models set since; an open conversation keeps the ones it started with.
        config = rows.get(project)?.config ?? config;
        clearTimeout(retry); retry = undefined; failures = 0; become('starting');
        await detach();
        await attach();
      },
      stop: end,
      remove: (force = false) => requestRemove(force),
      /** Goes once the turn in progress ends. */
      get leaving() { return pendingRemoval; },
      view() {
        const session = id && state !== 'no-model' ? sessions.store.sessions.get(id) : undefined;
        const model = session?.requested?.model;
        return { cell: hub, project, wi, state, reason, generation, sessionId: session?.id, cwd, lastHandoverAt,
          harness: session?.harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id };
      } };
  }
  function ensureTicket(project: string, wi: string) {
    if (closed) return;
    const existing = tickets.get(project)?.get(wi);
    if (existing && !existing.leaving) return;
    const projectRow = rows.get(project);
    if (!projectRow) return;
    // The ticket opened again while the butler of its last run was still in its turn: the new run needs its own, handed
    // the words that waited for it.
    existing?.remove(true);
    const map = tickets.get(project) ?? new Map<string, ReturnType<typeof createTicket>>();
    tickets.set(project, map);
    const row = createTicket(project, wi, projectRow.pair.workspace, projectRow.config, () => {
      const current = tickets.get(project);
      if (current?.get(wi) === row) {
        current.delete(wi);
        if (!current.size) tickets.delete(project);
        if (ticketOwners.get(wi) === project) ticketOwners.delete(wi);
      }
    });
    map.set(wi, row);
    ticketOwners.set(wi, project);
    // The butler's first prompt already carries the words the owner left for this run.
    void station.mailbox.handOver({ hub, project }, wi).catch(error => log(`${hub}/${project}/${wi}: ${errorText(error)}`))
      .then(() => tickets.get(project)?.get(wi) === row ? row.start() : undefined).catch(error => log(`${hub}/${project}/${wi}: ${errorText(error)}`));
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
    ensureTicket(project, run.wi);
  }
  async function ensure(project: string, cwd: string, config: Partial<ProjectSettings>) {
    unread.delete(project);
    const existing = rows.get(project);
    if (closed || existing?.pair.workspace === cwd) return;
    if (existing) {
      rows.delete(project);
      existing.stop();
    }
    const row = createProgram(project, cwd, config);
    rows.set(project, row);
    await row.driver.start();
  }
  async function reconcile() {
    if (closed) return;
    const wanted = new Set(c.executionDisabled() ? [] : c.plan().projects());
    for (const project of new Set([...wanted, ...rows.keys(), ...tickets.keys(), ...unread.keys()])) {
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
      const old = rows.get(project), told = unread.get(project)?.reason;
      if (failure?.code === 'DAEMON-414') {
        unread.set(project, { pair: { profile: hub, project, workspace: cwd }, reason: failure.detail,
          ...(failure instanceof InvalidSettings && { problems: failure.problems }) });
      } else unread.delete(project);
      // A program tells its own reads; what only this line-up decides is told here.
      if (unread.get(project)?.reason !== told || (old && !config && !unread.has(project))) bus.publish(topics.wi(hub, project), 'queue.changed', {});
      if (failure) {
        if (failure.code === 'DAEMON-414') {
          log(`${hub}/${project}: ${errorText(failure)}`);
          // Only a same-workspace edit can leave frozen runs with this driver.
          if (old?.pair.workspace === cwd) { await old.driver.refresh(); continue; }
          // No program reads the queue now, so the reason comes from here.
          for (const wi of [...starts.kept(project), ...starts.claimedOf(project)]) starts.wait(wi, errorText(failure));
        } else if (failure.code !== 'DAEMON-412') throw failure;
      }
      if (config && old?.key === driverKey(cwd, config)) { await old.driver.refresh(); continue; }
      if (old) {
        rows.delete(project);
        old.stop();
      }
      if (config) await ensure(project, cwd, config);
      else removeTickets(project);
    }
    if (closed) return;
    for (const run of guard.list()) syncTicket(run);
    // No program answers for the reminders of a project this host does not run.
    for (const { id, project } of reminders()) if (!rows.has(project!) && !unread.has(project!)) station.mailbox.retract(id);
  }
  async function stop() {
    closed = true;
    for (const row of rows.values()) row.stop();
    const stopping = [...tickets.values()].flatMap(map => [...map.values()]).map(row => row.stop());
    rows.clear();
    tickets.clear();
    ticketOwners.clear();
    unread.clear();
    await Promise.all([...stopping, ...ending]);
  }
  async function checkStuck() {
    for (const row of [...tickets.values()].flatMap(map => [...map.values()])) await row.checkStuck();
  }
  const autoStart = () => [...rows.values()].some(row => row.autoStart);
  return { rows, unread, tickets, rowFor, reconcile, checkStuck, ensure, syncTicket,
    ticketsOf: (project: string) => [...(tickets.get(project)?.values() ?? [])], stop, autoStart };
}
