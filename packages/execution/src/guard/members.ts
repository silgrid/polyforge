import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { write } from '@polyforge/kernel';
import type { LedgerEntry, LaneSnapshot, Run } from './model.ts';

export type Woken = { session: string; seq: number; at: string; model?: string; live: boolean };
export type Members = { agents: Record<string, string>; butler: string; woken: Record<string, Woken> };
export type SessionView = { step: string; round: number; session: string };
export type LocatedView = SessionView & { wi: string };
export type InterruptedMember = { step: string; session: string; seq: number; at: string; model?: string };
export type MemberCrashpoint = 'beforeMemberWrite' | 'afterMemberWrite';

/** Steps that run as a session, including briefed sync steps. */
export function memberSteps(header: LaneSnapshot['header']): string[] {
  return header.steps.filter(step => step.run === 'session' || (step.run === 'tool:sync' && !!step.brief)).map(step => step.id);
}

/** The member file lives beside work item state, outside the published capsule. */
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

/** A ledger dispatch or a replan is newer than a woken record and takes precedence. */
export function ledgerTakesOver(ledger: readonly LedgerEntry[], step: string, seq: number): boolean {
  return ledger.some(entry => entry.seq > seq && (
    (entry.change.kind === 'step.started' && entry.change.step === step)
    || (entry.change.kind === 'run.resumed' && entry.change.settings !== undefined)
  ));
}

function hasMessages(messages: (session: string) => readonly unknown[], session: string): boolean {
  return messages(session).length > 0;
}

/** The previous session of a step, if it can be resumed. */
export function previousSession(
  ledger: readonly LedgerEntry[], members: Members, step: string,
  messages: (session: string) => readonly unknown[],
): string | undefined {
  const woken = members.woken[step];
  if (woken && !ledgerTakesOver(ledger, step, woken.seq)) {
    return hasMessages(messages, woken.session) ? woken.session : undefined;
  }
  const started = [...ledger].reverse().find(entry => entry.change.kind === 'step.started' && entry.change.step === step);
  if (started?.change.kind !== 'step.started') return undefined;
  return hasMessages(messages, started.change.session) ? started.change.session : undefined;
}

/** Recovery: ledger-winning and empty woken records are dropped; live members are reported once. */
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

/** The current ledger step wins over a woken member; a woken member sees round zero. */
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

export function sessionView(
  runs: Iterable<Run>, membersOf: (wi: string) => Members, session: string,
): SessionView | undefined {
  const located = locateSession(runs, membersOf, session);
  if (!located) return undefined;
  return { step: located.step, round: located.round, session: located.session };
}
