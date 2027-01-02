import { PfError } from '@polyforge/kernel';
import type { CandidateHarness, LaneStep, Principal } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Choice, Run } from '../model/run.ts';
import type { ActionMap } from './actions.ts';
import type { CheckOutcome, CheckRow } from './check.ts';
import type { Facts, Item } from './done.ts';
import type { Guard } from './guard.ts';
import type { Evidence, Stamp, VersionMark } from './records.ts';
import type { MemberFailure } from './start.ts';
import type { Words } from './words.ts';

export type RunPrincipal = Principal & { wi?: string; session?: string };
export type StepSettings = { models?: string[]; step?: Record<string, { models?: string[]; skip?: boolean; params?: Record<string, string> }> };
type Launch = { env: Readonly<Record<string, string>>; stepAgent?: unknown; stationPath?: string; commandPath?: string };
export type Issued = Launch & { language?: string; revoke(): void; bind?(session: string): void };
export type StepProfile = Launch & { kind: 'step'; access?: unknown; capsuleDir?: string; onStartupExit?(cause: string): void };
export type Prepared = { access?: unknown; env?: Record<string, string>; ruleText?: string };
type Candidate = { harness: CandidateHarness; requested?: unknown };
export type RunOptions = {
  hub: string; guard: Guard;
  sessions?: {
    start(p: RunPrincipal, input: Candidate & { profile: StepProfile; cwd: string }, signal?: AbortSignal): Promise<{ id: string }>;
    resume(p: RunPrincipal, input: { id: string; profile: StepProfile }, signal?: AbortSignal): Promise<{ id: string }>;
    deliver(p: RunPrincipal, input: { id: string; text: string; dispatch?: string }, signal?: AbortSignal): Promise<unknown>;
    stop(p: RunPrincipal, input: { id: string }): void | Promise<void>;
    onAvailable?(id: string, source: 'user' | 'agent', listener: () => void, internal?: boolean, steer?: boolean): () => void;
    promote?(id: string): void;
  };
  sessionHarness?(id: string): CandidateHarness | undefined;
  dispatch?(runId: string, step: string): Issued;
  memberFailed?(failure: MemberFailure): void;
  mailbox?: {
    hold?(id: string): Promise<unknown> | void;
    resume(id: string, kind?: 'formal' | 'ordinary', onBoundary?: () => void): Promise<unknown>;
    expireDispatch?(id: string, reason?: string, dispatch?: undefined, opts?: { retainFormal?: boolean }): Promise<unknown> | void;
    ownerMessage?(scope: { hub: string; project: string }, id: string): Promise<{ workItem?: string; ref?: { wi?: string } } | undefined>;
  };
  stepServices?: { flush?(run: Run): Promise<void> };
  questions?(runId: string): Promise<unknown[]>;
  quota?(run: Run): unknown;
  waitsFor?(session: string): string[];
  stopStarted?(session: string, whenItCan?: true): Promise<unknown>;
  onStepCommand?(session: string, running: boolean): void;
  log?(line: string): void;
};
export type RunParts = {
  words: Words;
  actions?: ActionMap;
  dir(runId: string): string;
  place?(run: Run, input: { repo?: string; cwd?: string }): string | undefined;
  present?(run: Run): Run;
  label?(run: Run): string | undefined;
  where?(run: Run, row: Evidence): string | undefined;
  stamp?(run: Run, cwd?: string): Promise<VersionMark>;
  rowVersion?(row: Stamp): string | undefined;
  show?(run: Run): Promise<Record<string, unknown>>;
  checkFields?(step: LaneStep | undefined, header: Record<string, string>): void;
  fieldPass?(name: string, value: string, step: LaneStep | undefined): string | undefined;
  checkOwe?(input: CheckRow): Promise<CheckOutcome | undefined>;
  judge?(facts: Facts, key: string, taken: readonly LaneStep[]): Promise<Item | undefined> | Item | undefined;
  stale?(facts: Facts, last: Evidence): string;
  owed?(runId: string): Promise<(facts: Facts) => Item[]>;
  over?(why: string, runId: string): string | undefined;
  keepsQuestion?: true;
  ask(run: Run, question: string, options?: Choice[]): Promise<unknown>;
  candidate(run: Run, step: string, explicit?: string): Candidate;
  prepare(access: LaneStep['access'], harness: CandidateHarness | undefined, run: Run): Prepared;
  program(run: Run, step: string): Promise<{ workspace: string; env: Record<string, string> }>;
  opening(): string;
  background(run: Run, step: string): Promise<(string | undefined)[]>;
  cleanup(runId: string, env: Readonly<Record<string, string>>): unknown;
};

export function forbidden(reason: string): never {
  throw new PfError(ERROR_CODES.ErrDaemonForbidden, 'Forbidden: ' + reason);
}

export function candidateSpec(harness?: string, model?: string, effort?: string): string | undefined {
  const any = harness !== undefined || model !== undefined || effort !== undefined;
  if (!any) return;
  if (!harness) throw new Error('Invalid model candidate: expected --harness with --model');
  if (!model) throw new Error('Invalid model candidate: expected --model');
  return `${harness}:${model}${effort ? `:${effort}` : ''}`;
}

export function activeStep(options: RunOptions, principal: RunPrincipal): Run {
  const { kind, session, wi: runId } = principal;
  if (kind !== 'step' || !session || !runId) forbidden('/step/call: serves step agents only');
  const view = options.guard.view(session);
  if (!view || view.wi !== runId) forbidden('not the current dispatch');
  const run = options.guard.get(runId);
  return view.round === 0 ? { ...run, step: view.step, round: 0, session } : run;
}
