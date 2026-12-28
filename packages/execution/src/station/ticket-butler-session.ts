import { createHash } from 'node:crypto';
import { candidatePicks, sameModel, type Catalog } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText } from '@polyforge/kernel';
import { createHarnesses, piCatalog } from '@polyforge/session';
import type { SessionLifecycle } from '@polyforge/session/service';
import type { ProjectSettings } from '@polyforge/settings';
import { readPi } from '@polyforge/settings/service';
import { ticketButlerModels } from '@polyforge/workspace';
import { butlerHandbookPreface, type workflow } from '@polyforge/workflow';
import { ticketPreface } from '../addressbook.ts';
import { readTicketHandbook, ticketButler, ticketOpen, type Guard, type TicketButlerOptions } from '../index.ts';
import type { StationWiring } from './connect.ts';

// the session turns run as this owner
const owner = { kind: 'user' } as const;
const handbookWaitMs = 20_000;
async function within<T>(ms: number, task: Promise<T>): Promise<T> {
  const { promise: late, reject } = Promise.withResolvers<never>();
  const timer = setTimeout(() => reject(new Error(`AIHub 超过 ${ms / 1000} 秒没有回答`)), ms);
  try { return await Promise.race([task, late]); } finally { clearTimeout(timer); }
}

export type TicketButlerPorts = {
  c: HubEngine; station: StationWiring; guard: Guard; tokens: TokenRegistry; root: string;
  handbook: ReturnType<typeof workflow>['handbook']; park: TicketButlerOptions['park'];
  settingsNow(project: string): Partial<ProjectSettings> | undefined;
  /** The ends under way of the butlers whose ticket is gone. */
  ending: Set<Promise<unknown>>;
};

export function ticketButlerSession({ c, station, guard, tokens, root, handbook, park, settingsNow, ending }: TicketButlerPorts,
  { project, wi, cwd, config }: { project: string; wi: string; cwd: string; config: Partial<ProjectSettings> }, onRemoved: () => void) {
  const { bus, sessions, log } = station;
  const { profile: hub, hub: client } = c;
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
  let state = 'starting', reason: string | undefined;
  let opening: Promise<string> | undefined, coming: Promise<unknown> | undefined, retry: NodeJS.Timeout | undefined;
  let unwatch: (() => void) | undefined, failures = 0;
  let switching: Promise<void> | undefined;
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
  const handoverNote = {
    pending: undefined as string | undefined,
    consuming: false,
    lastAt: undefined as string | undefined,
    async summaryOf(from: string, captured: number) {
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
    },
  };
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
        if (handoverNote.pending) handoverNote.consuming = true;
        return { ...(preface ? { handbooks: preface } : {}), ...(handoverNote.pending ? { handover: handoverNote.pending } : {}) };
      },
      consumed() {
        const session = sent && id ? sessions.store.sessions.get(id) : undefined;
        if (session && session.butler!.book !== sent) sessions.store.update(session, { butler: { ...session.butler!, book: sent! } });
        if (handoverNote.consuming) {
          handoverNote.consuming = false;
          handoverNote.pending = undefined;
          handoverNote.lastAt = new Date().toISOString();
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
  async function handover(from: string, captured: number) {
    try {
      const summary = await handoverNote.summaryOf(from, captured);
      if (!summary) return;
      handoverNote.pending = summary;
      handoverNote.consuming = false;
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
      config = settingsNow(project) ?? config;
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
      return { cell: hub, project, wi, state, reason, generation, sessionId: session?.id, cwd, lastHandoverAt: handoverNote.lastAt,
        harness: session?.harness, model: model?.provider ? `${model.provider}/${model.id}` : model?.id };
    } };
}
