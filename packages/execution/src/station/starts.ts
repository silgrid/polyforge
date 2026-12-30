import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { waitingWords } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { AihubError, AihubTransportError } from '@polyforge/hub';
import { asPfError, errorText, GoRawJSON, PfError, write } from '@polyforge/kernel';
import { refusalWords } from '@polyforge/workitem';

export type Submission = { project: string; slug: string; at: string; opener?: string };
export type StartTicket = { wi: string; project: string; slug?: string };
export type PendingStart = StartTicket & { at?: string; waiting: boolean; reason?: string; failed?: string };

export function refusalReason(error: unknown): string | undefined {
  try { return JSON.parse(asPfError(error)?.extra?.text ?? '{}')?.reason; } catch { return undefined; }
}
export const claimHeld = (heldBy: string) => new PfError('CORE-409', heldBy, new GoRawJSON(JSON.stringify({ reason: 'CLAIM_HELD' })));
const shown = (error: unknown) => refusalWords(error) ?? errorText(error);
export function unreachable(error: unknown): boolean {
  for (let e = error, depth = 0; e instanceof Error && depth < 8; e = e.cause, depth++) {
    if (e instanceof AihubTransportError || (e instanceof AihubError && e.httpStatus >= 500)) return true;
  }
  return false;
}

export interface StartOptions {
  root: string;
  claims: { sessionID(wi: string): string | undefined; projectOf(wi: string): string | undefined; pending(): string[] };
  open(wi: string, signal: AbortSignal): Promise<unknown>;
  admission(project: string): void;
  opened(wi: string): boolean;
  ticket(wi: string): Promise<Pick<api.WorkItem, 'status'> & { waiting_for?: api.WaitingBlocker[] | null }>;
  waitingForSlot(wi: string): boolean;
  stopping(): boolean;
  changed(ticket: StartTicket & Partial<Submission>, error?: string): void;
  gone(ticket: StartTicket): void;
  log(line: string): void;
}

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
  function cancel(wi: string) {
    starting.get(wi)?.stop.abort();
    drop(wi);
  }
  const leave = (wi: string) => { if (claims.sessionID(wi) === undefined) starting.get(wi)?.stop.abort(); };
  const wait = (wi: string, reason: string) => { waits.set(wi, reason); };
  function refusal(project: string) {
    try { options.admission(project); } catch (error) { return shown(error); }
  }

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
      if (!claimed.has(wi) && (refusalReason(error) === 'CLAIM_HELD' || unreachable(error) || refusal(project) !== undefined)) { wait(wi, reason); return; }
      const kept = { ...submission(wi), ...ticket };
      failures.set(wi, { ...ticket, slug: kept.slug, reason });
      if (claims.sessionID(wi) === undefined) rmSync(file(wi), { force: true });
      options.changed(kept, reason);
    });
  }

  const claimedOf = (project: string) => [...new Set([...claims.pending(), ...submissions()])].filter(wi => claims.projectOf(wi) === project && !options.opened(wi));

  async function settle(wi: string) {
    if (claims.sessionID(wi) !== undefined) return;
    const at = submission(wi)?.at;
    let item;
    try { item = await options.ticket(wi); }
    catch (error) {
      if (asPfError(error)?.httpStatus !== 404) { wait(wi, errorText(error)); return; }
    }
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
