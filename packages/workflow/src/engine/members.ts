import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { write } from '@polyforge/kernel';
import type { LedgerEntry, LaneSnapshot, Run } from '../model/run.ts';

export type Woken = { session: string; seq: number; at: string; model?: string; live: boolean };
export type Members = { agents: Record<string, string>; butler: string; woken: Record<string, Woken> };
export type LocatedView = { wi: string; step: string; round: number; session: string };
export type SessionPlace = { wi: string; project: string; step: string; fixed: string };
/** Whose fixed id it is: a step's, or the ticket butler's when there is no step. */
export type FixedPlace = { wi: string; project: string; ended: boolean; step?: string; session?: string };
export type MemberIndex = { sessions: Map<string, SessionPlace>; fixed: Map<string, FixedPlace> };
export type InterruptedMember = { step: string; session: string; seq: number; at: string; model?: string };
export type MemberCrashpoint = 'beforeMemberWrite' | 'afterMemberWrite';

export function memberSteps(header: LaneSnapshot['header']): string[] {
  return header.steps.filter(step => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief)).map(step => step.id);
}

export class MemberStore {
  readonly #root: string;
  readonly #point?: (point: MemberCrashpoint, wi: string) => void;

  constructor(root: string, point?: (point: MemberCrashpoint, wi: string) => void) {
    this.#root = root;
    this.#point = point;
  }

  file(wi: string): string {
    return join(this.#root, '.members', `${wi}.json`);
  }

  read(wi: string): Members {
    const file = this.file(wi);
    if (!existsSync(file)) return { agents: {}, butler: '', woken: {} };
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<Members>;
    return { agents: { ...(parsed.agents ?? {}) }, butler: parsed.butler ?? '', woken: { ...(parsed.woken ?? {}) } };
  }

  write(wi: string, members: Members) {
    const file = this.file(wi);
    mkdirSync(dirname(file), { recursive: true });
    this.#point?.('beforeMemberWrite', wi);
    write(file, Buffer.from(JSON.stringify(members)), 0o600);
    this.#point?.('afterMemberWrite', wi);
  }

  ensure(wi: string, header: LaneSnapshot['header']): Members {
    const members = this.read(wi);
    let changed = false;
    for (const step of memberSteps(header)) {
      if (!members.agents[step]) {
        members.agents[step] = randomUUID();
        changed = true;
      }
    }
    if (!members.butler) {
      members.butler = randomUUID();
      changed = true;
    }
    if (changed) this.write(wi, members);
    return members;
  }
}

export function ledgerTakesOver(ledger: readonly LedgerEntry[], step: string, seq: number): boolean {
  return ledger.some(entry => entry.seq > seq && (
    (entry.change.kind === 'step.started' && entry.change.step === step)
    || (entry.change.kind === 'run.resumed' && entry.change.settings !== undefined)
  ));
}

function hasMessages(messages: (session: string) => readonly unknown[], session: string): boolean {
  return messages(session).length > 0;
}

export function previousSession(
  ledger: readonly LedgerEntry[], members: Members, step: string,
  messages: (session: string) => readonly unknown[],
): string | undefined {
  const woken = members.woken[step];
  if (woken && !ledgerTakesOver(ledger, step, woken.seq)) {
    return hasMessages(messages, woken.session) ? woken.session : undefined;
  }
  const last = [...ledger].reverse().find(entry =>
    (entry.change.kind === 'step.started' && entry.change.step === step)
    || (entry.change.kind === 'run.resumed' && entry.change.settings !== undefined));
  if (last?.change.kind !== 'step.started') return undefined;
  return last.change.session;
}

export function recoverWoken(
  ledger: readonly LedgerEntry[], members: Members, messages: (session: string) => readonly unknown[], reportLive: boolean,
) {
  let changed = false;
  const interrupted: InterruptedMember[] = [];
  for (const [step, woken] of Object.entries(members.woken)) {
    if (ledgerTakesOver(ledger, step, woken.seq) || !hasMessages(messages, woken.session)) {
      delete members.woken[step];
      changed = true;
      continue;
    }
    if (!woken.live) continue;
    woken.live = false;
    changed = true;
    if (reportLive) {
      interrupted.push({ step, session: woken.session, seq: woken.seq, at: woken.at,
        ...(woken.model !== undefined && { model: woken.model }) });
    }
  }
  return { changed, interrupted };
}

export function locateSession(
  runs: Iterable<Run>, membersOf: (wi: string) => Members, session: string,
): LocatedView | undefined {
  const list = [...runs];
  for (const run of list) {
    if (run.session === session) return { wi: run.wi, step: run.step, round: run.round, session };
  }
  for (const run of list) {
    for (const [step, woken] of Object.entries(membersOf(run.wi).woken)) {
      if (woken.session === session) return { wi: run.wi, step, round: 0, session };
    }
  }
  return undefined;
}

export function memberIndex(
  runs: Iterable<Run>, membersOf: (wi: string) => Members, ledgerOf: (wi: string) => readonly LedgerEntry[],
): MemberIndex {
  const sessions: MemberIndex['sessions'] = new Map(), fixed: MemberIndex['fixed'] = new Map();
  for (const { wi, lane: { project }, status, step: current, session: running } of runs) {
    const { agents, butler, woken } = membersOf(wi);
    const started = ledgerOf(wi).flatMap(({ change }) => change.kind === 'step.started' ? [[change.session, change.step] as const] : []);
    for (const [session, step] of [...started.reverse(), [running, current] as const,
      ...Object.entries(woken).map(([step, { session }]) => [session, step] as const)]) {
      if (session && agents[step] && !sessions.has(session)) sessions.set(session, { wi, project, step, fixed: agents[step] });
    }
    const ended = status === 'done' || status === 'fail';
    for (const [step, id] of Object.entries(agents)) {
      if (!fixed.has(id)) fixed.set(id, { wi, project, ended, step, session: step === current && running ? running : woken[step]?.session });
    }
    if (butler && !fixed.has(butler)) fixed.set(butler, { wi, project, ended });
  }
  return { sessions, fixed };
}
