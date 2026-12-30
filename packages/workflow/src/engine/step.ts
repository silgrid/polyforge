import { PfError } from '@polyforge/kernel';
import type { CandidateHarness, LaneStep, Principal } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Run } from '../model/run.ts';
import type { Facts, Item } from './done.ts';
import type { Guard } from './guard.ts';
import type { Heads } from './records.ts';
import type { MemberFailure } from './start.ts';

export type RunPrincipal = Principal & { wi?: string; session?: string };
export type StepSettings = { models?: string[]; step?: Record<string, { models?: string[]; skip?: boolean; params?: Record<string, string> }> };
export type Choice = { id: string; label: string; recommended?: boolean };
export type Planned = { commands: { repo: string; cwd: string; argv: string[] }[]; deferred: unknown[] };
type Launch = { env: Readonly<Record<string, string>>; stepAgent?: unknown; stationPath?: string; commandPath?: string };
export type Issued = Launch & { language?: string; revoke(): void; bind?(session: string): void };
export type StepProfile = Launch & { kind: 'step'; access?: unknown; capsuleDir?: string; onStartupExit?(cause: string): void };
export type Prepared = { access?: unknown; env?: Record<string, string>; ruleText?: string };
type Candidate = { harness: CandidateHarness; requested?: unknown };
export type RunOptions = {
  root: string; hub: string; guard: Guard;
  sessions?: {
    start(p: RunPrincipal, input: Candidate & { profile: StepProfile; cwd: string }, signal?: AbortSignal): Promise<{ id: string }>;
    resume(p: RunPrincipal, input: { id: string; profile: StepProfile }, signal?: AbortSignal): Promise<{ id: string }>;
    deliver(p: RunPrincipal, input: { id: string; text: string; dispatch?: string }, signal?: AbortSignal): Promise<unknown>;
    stop(p: RunPrincipal, input: { id: string }): void | Promise<void>;
    onAvailable?(id: string, source: 'user' | 'agent', listener: () => void, internal?: boolean, steer?: boolean): () => void;
    promote?(id: string): void;
  };
  sessionHarness?(id: string): CandidateHarness | undefined;
  dispatch?(wi: string, step: string, round: number, hub: NonNullable<LaneStep['hub']>): Issued;
  memberFailed?(failure: MemberFailure): void;
  mailbox?: {
    hold?(id: string): Promise<unknown> | void;
    resume(id: string, kind?: 'formal' | 'ordinary', onBoundary?: () => void): Promise<unknown>;
    expireDispatch?(id: string, reason?: string, dispatch?: undefined, opts?: { retainFormal?: boolean }): Promise<unknown> | void;
    ownerMessage?(scope: { hub: string; project: string }, id: string): Promise<{ workItem?: string; ref?: { wi?: string } } | undefined>;
  };
  stepServices?: { flush?(run: Run): Promise<void> };
  questions?(wi: string): Promise<unknown[]>;
  quota?(run: Run): unknown;
};
/** What the engine does not know about its runs; whoever starts them hands it in. */
export type RunParts = {
  dir(wi: string): string;
  heads(run: Run, cwd?: string): Promise<Heads>;
  /** The commands a planned evidence label stands for; nothing for a plain label. */
  plan(run: Run, dir: string, step: string, label: string): Promise<Planned | undefined>;
  /** What a run owes besides its workflow, to be done. */
  owed?(wi: string): Promise<(facts: Facts) => Item[]>;
  /** The step a parked run starts over from, when the reason says so. */
  over?(why: string, run: Run): string | undefined;
  ask(run: Run, question: string, options?: Choice[]): Promise<unknown>;
  /** The model a step runs on: the one asked for, or the step's own. */
  candidate(run: Run, step: string, explicit?: string): Candidate;
  prepare(access: LaneStep['access'], harness: CandidateHarness | undefined, project: string): Prepared;
  /** Said first to every step, and what it is told after its workflow and brief. */
  opening(): string;
  background(run: Run, step: string): Promise<(string | undefined)[]>;
  cleanup(wi: string, env: Readonly<Record<string, string>>): unknown;
};

export function forbidden(reason: string): never {
  throw new PfError(ERROR_CODES.ErrDaemonForbidden, 'Forbidden: ' + reason);
}

export function activeStep(options: RunOptions, principal: RunPrincipal): Run {
  const { kind, session, wi } = principal;
  if (kind !== 'step' || !session || !wi) forbidden('/step/call: serves step agents only');
  const view = options.guard.view(session);
  if (!view || view.wi !== wi) forbidden('not the current dispatch');
  const run = options.guard.get(wi);
  return view.round === 0 ? { ...run, step: view.step, round: 0, session } : run;
}
