import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SettingsProblems } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { AihubError } from '@polyforge/hub';
import type { HubEngine } from '@polyforge/hub/host';
import type { TokenRegistry } from '@polyforge/identity';
import { errorText, PfError } from '@polyforge/kernel';
import { InvalidSettings, type ProjectSettings } from '@polyforge/settings';
import type { workflow } from '@polyforge/workflow/host';
import { projectProgram, readyLanes, ticketOpen, type Guard, type Run, type TicketButlerOptions } from '../index.ts';
import type { StationWiring } from './connect.ts';
import type { TicketStarts } from './starts.ts';
import { ticketButlerSession } from './ticket-butler-session.ts';

/** A mapped project whose settings cannot be used now: none of its tickets starts. */
export type UnreadProject = { pair: { profile: string; project: string; workspace: string }; reason: string; file?: string; problems?: SettingsProblems };

export function projectDrivers(c: HubEngine, station: StationWiring, guard: Guard, tokens: TokenRegistry,
  root: string, handbook: ReturnType<typeof workflow>['handbook'], settings: (project: string) => Promise<Partial<ProjectSettings>>,
  { starts, taking, park }: { starts: TicketStarts; taking(wi: string): boolean; park: TicketButlerOptions['park'] }) {
  const { bus, sessions, log } = station;
  const { profile: hub, hub: client } = c;
  const machine = c.cfg.machineID;
  const rows = new Map<string, ReturnType<typeof createProgram>>();
  const tickets = new Map<string, Map<string, ReturnType<typeof ticketButlerSession>>>();
  const ticketOwners = new Map<string, string>();
  const unread = new Map<string, UnreadProject>();
  const ending = new Set<Promise<unknown>>();
  const butlerPorts = { c, station, guard, tokens, root, handbook, park, ending, settingsNow: (project: string) => rows.get(project)?.config };
  let closed = false;
  // A session restart or project settings change doesn't lift a refusal on this hub connection.
  const denied = new Set<string>();
  async function ready(project: string, machine: string) {
    if (denied.has(project)) return undefined;
    try {
      return await client.readyItems(project, machine);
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
  function rowFor(project: string, wi: string): ReturnType<typeof ticketButlerSession> | undefined;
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
        for (const { id, project: of, ref } of reminders()) if (of === project && !wis.has(ref?.wi ?? '')) station.mailbox.retract(id);
      },
      filing: { primary, count: async ([cmd, ...args]) => (await promisify(execFile)(cmd, args, { cwd, signal: abort.signal })).stdout,
        async createReady({ project, lane, goal, idem }) {
          if (!readyLanes(cwd).includes(lane) || await primary() !== machine) throw new PfError('AUTH-403', 'Cannot file ready');
          await client.createWorkItemStamped({ project, goal, bundle_name: lane, status: 'ready', idempotency_key: idem }, 'butler');
        } }, onError });
    function onError(error: unknown) { log(`${hub}/${project}: ${errorText(error)}`); }
    return { pair: { profile: hub, project, workspace: cwd }, driver, config,
      autoStart: config.butler?.auto_run === true, key: driverKey(cwd, config),
      stop() { abort.abort(); driver.stop(); } };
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
    const map = tickets.get(project) ?? new Map<string, ReturnType<typeof ticketButlerSession>>();
    tickets.set(project, map);
    const row = ticketButlerSession(butlerPorts, { project, wi, cwd: projectRow.pair.workspace, config: projectRow.config }, () => {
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
    // A parked ticket's butler leaves as its turn ends, so a turn that waits for an allowance ends now.
    const butler = run.status === 'needs_owner' && rowFor(project, run.wi)?.view().sessionId;
    if (butler) sessions.endQuotaWait(butler);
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
          ...(failure instanceof InvalidSettings && { file: failure.file, problems: failure.problems }) });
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
