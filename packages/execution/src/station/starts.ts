import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { waitingWords } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { asPfError, errorText, GoRawJSON, PfError, write } from '@polyforge/kernel';
import { refusalWords } from '@polyforge/workitem';

export type Submission = { project: string; slug: string; at: string };
export type StartTicket = { wi: string; project: string; slug?: string };
/** A ticket this host is to run and has not opened: why it still waits, or why its start failed. */
export type PendingStart = StartTicket & { at?: string; waiting: boolean; reason?: string; failed?: string };

/** The refusal's structured reason, as AIHub or the submit check states it. */
export function refusalReason(error: unknown): string | undefined {
  try { return JSON.parse(asPfError(error)?.extra?.text ?? '{}')?.reason; } catch { return undefined; }
}
/** AIHub's hold on a ready ticket, as the refusal of its claim states it. */
export const claimHeld = (heldBy: string) => new PfError('CORE-409', heldBy, new GoRawJSON(JSON.stringify({ reason: 'CLAIM_HELD' })));
/** A refusal as a card shows it. */
const shown = (error: unknown) => refusalWords(error) ?? errorText(error);
/** AIHub gave no answer, or failed to give one (5xx): no refusal. */
export function unreachable(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    if (e instanceof AihubTransportError || (e instanceof AihubError && e.httpStatus >= 500)) return true;
  }
  return false;
}

export interface StartOptions {
  root: string;
  claims: { sessionID(wi: string): string | undefined; projectOf(wi: string): string | undefined; pending(): string[] };
  /** Opens the run through the one `/run/start` every caller shares. */
  open(wi: string, signal: AbortSignal): Promise<unknown>;
  /** Throws why this host takes no new ticket of the project now. */
  admission(project: string): void;
  /** Whether the ticket has a run here that no fresh claim is needed for. */
  opened(wi: string): boolean;
  ticket(wi: string): Promise<Pick<api.WorkItem, 'status'> & { waiting_for?: api.WaitingBlocker[] | null }>;
  waitingForSlot(wi: string): boolean;
  stopping(): boolean;
  changed(ticket: StartTicket, error?: string): void;
  /** The ticket left the queue before it opened here. */
  gone(ticket: StartTicket): void;
  log(line: string): void;
}

/** What is submitted (on disk, so a crash before the claim forgets nothing), being started, waiting and failed. */
export function ticketStarts(options: StartOptions) {
  const { claims } = options;
  const dir = join(options.root, '.submitted');
  const file = (wi: string) => join(dir, wi);
  const starting = new Map<string, StartTicket & { stop: AbortController }>();
  const claimed = new Set<string>();
  const waits = new Map<string, string>();
  const failures = new Map<string, StartTicket & { reason: string }>();

  const submission = (wi: string): Submission | undefined =>
    existsSync(file(wi)) ? JSON.parse(readFileSync(file(wi), 'utf8')) : undefined;
  const submissions = () => existsSync(dir) ? readdirSync(dir).filter(wi => !wi.startsWith('.')) : [];
  function submit(wi: string, entry: Submission) {
    write(file(wi), Buffer.from(JSON.stringify(entry)), 0o600);
    waits.delete(wi);
    failures.delete(wi);
  }
  function drop(wi: string) {
    rmSync(file(wi), { force: true });
    waits.delete(wi);
    failures.delete(wi);
  }
  /** Drops a ticket nobody is to run any more; a start still waiting for its slot leaves the line. */
  function cancel(wi: string) {
    starting.get(wi)?.stop.abort();
    drop(wi);
  }
  /** Takes an unclaimed ticket nobody asks for any more out of the line. */
  const leave = (wi: string) => { if (claims.sessionID(wi) === undefined) starting.get(wi)?.stop.abort(); };
  const wait = (wi: string, reason: string) => { waits.set(wi, reason); };
  /** Why this host takes no ticket of the project now, as a card shows it. */
  function refusal(project: string) {
    try { options.admission(project); } catch (error) { return shown(error); }
  }

  /** Starts a claimable ticket once; one that failed waits for a retry. */
  function launch(ticket: StartTicket) {
    const { wi, project } = ticket;
    if (options.stopping() || failures.has(wi)) return;
    if (starting.has(wi)) { waits.delete(wi); return; }
    const refused = refusal(project);
    if (refused !== undefined) { wait(wi, refused); return; }
    waits.delete(wi);
    claimed.delete(wi);
    const stop = new AbortController();
    starting.set(wi, { ...ticket, stop });
    void options.open(wi, stop.signal).then(() => { starting.delete(wi); }, error => {
      starting.delete(wi);
      if (options.stopping() || stop.signal.aborted) return;
      const reason = shown(error);
      options.log(`start ${wi}: ${errorText(error)}`);
      // Held, unreachable or a host that takes nothing now is no failure: the next read of the queue tries again, on the
      // same claim if one is staged.
      if (!claimed.has(wi) && (refusalReason(error) === 'CLAIM_HELD' || unreachable(error) || refusal(project) !== undefined)) { wait(wi, reason); return; }
      failures.set(wi, { ...ticket, slug: ticket.slug ?? submission(wi)?.slug, reason });
      if (claims.sessionID(wi) === undefined) rmSync(file(wi), { force: true });
      options.changed(ticket, reason);
    });
  }

  /**
   * Tickets of a project claimed here without a run: nothing in the ready queue names them any more. One that came back
   * for a new plan still has its run.json, so only its submission tells.
   */
  const claimedOf = (project: string) => [...new Set([...claims.pending(), ...submissions()])].filter(wi => claims.projectOf(wi) === project && !options.opened(wi));

  /** Re-reads a ticket the ready queue does not list: a blocked one is still ready and keeps its place. */
  async function settle(wi: string) {
    if (claims.sessionID(wi) !== undefined) return;
    const at = submission(wi)?.at;
    let item;
    try { item = await options.ticket(wi); }
    catch (error) {
      if (asPfError(error)?.httpStatus !== 404) { wait(wi, errorText(error)); return; }
    }
    // Submitted again or claimed while it was read: this answer is older.
    if (submission(wi)?.at !== at || claims.sessionID(wi) !== undefined) return;
    if (item?.status !== 'ready') {
      const row = submission(wi) ?? starting.get(wi) ?? failures.get(wi);
      if (row) options.gone({ wi, project: row.project, slug: row.slug });
      cancel(wi);
      return;
    }
    if (starting.has(wi)) return;
    const blockers = (item.waiting_for ?? []).flatMap(({ slug, status = '' }) => slug ? [{ slug, status }] : []);
    wait(wi, waitingWords(blockers) ?? '前置票还没完成，或它的仓库已不在项目里');
  }

  /** The submitted, starting and failed tickets of a project, which only a re-read may drop. */
  function kept(project: string) {
    return [...new Set([...submissions().filter(wi => submission(wi)?.project === project),
      ...[...starting, ...failures].filter(([, row]) => row.project === project).map(([wi]) => wi)])];
  }

  function list(): PendingStart[] {
    const out = new Map<string, StartTicket & { at?: string }>();
    for (const wi of claims.pending()) {
      const project = claims.projectOf(wi);
      if (project !== undefined) out.set(wi, { wi, project });
    }
    for (const [wi, row] of [...starting, ...failures]) out.set(wi, { wi, project: row.project, slug: row.slug });
    for (const wi of submissions()) {
      const entry = submission(wi);
      if (entry) out.set(wi, { wi, ...entry });
    }
    return [...out.values()].filter(({ wi }) => !options.opened(wi)).map(row => {
      const failed = failures.get(row.wi)?.reason, reason = waits.get(row.wi);
      return { ...row, waiting: !failed && options.waitingForSlot(row.wi), ...(reason && { reason }), ...(failed && { failed }) };
    });
  }

  /** The retry of a ticket this host already claimed: the claim takes ready tickets only, so it opens the run again. */
  function retry(wi: string): boolean {
    const project = claims.projectOf(wi);
    if (project === undefined || options.opened(wi)) return false;
    options.admission(project);
    const slug = failures.get(wi)?.slug;
    failures.delete(wi);
    launch({ wi, project, ...(slug && { slug }) });
    return true;
  }

  return { submit, submission, drop, cancel, leave, wait, refusal, launch, claimedOf, settle, kept, list, retry,
    claimed: (wi: string) => { claimed.add(wi); }, reason: (wi: string) => waits.get(wi), failure: (wi: string) => failures.get(wi)?.reason };
}
export type TicketStarts = ReturnType<typeof ticketStarts>;
