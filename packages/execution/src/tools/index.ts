import type { CandidateHarness, LaneStep, Principal, QuotaWait } from '@polyforge/contract';
import { auditEnabled, frozenLane, heads } from './snapshot.ts';
export { auditEnabled, heads, type Repo, type Snapshot } from './snapshot.ts';
import { stepServices, activeStep, type StepServices } from './step.ts';
import { projectTools, type ProjectServices } from './project.ts';
import { gitTool, type ToolForge } from './git.ts';
export { pullRequests } from './forge.ts';
export type { ToolForge, ForgeInput } from './git.ts';
import { commands, type CommandInput } from './commands.ts';
import { lifecycle, type StartOptions } from './start.ts';
import { plan } from './plan.ts';
export { plan, type PlanCommand } from './plan.ts';
export { git as readGit } from '../taskrepo/index.ts';
import { check } from './check.ts';
import { checkDone } from './done.ts';
export type { Claim, ProjectSettings } from './start.ts';
export type { CommandInput } from './commands.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { butlerAddress, type Content } from '@polyforge/messaging';
import { capsuleDir, returnedToDraft, type Guard, type Decision, type Expect, type Run, type LedgerEntry } from '../guard/index.ts';
import { evidence, handoff, handoffs, validateHandoff, type HandoffInput } from './records.ts';

export type { Evidence, Handoff, HandoffInput, Heads } from './records.ts';
export type ToolPrincipal = Principal & { wi?: string; session?: string };
export type ToolOptions = StartOptions & ProjectServices & {
  root: string; hub: string; guard: Guard; forge?: ToolForge; mergeRules?: string;
  questions?(wi: string): Promise<unknown[]>;
  stepServices?: StepServices;
  cancel?(wi: string): Promise<void>;
  progress?(run: Run, draftReason?: string): Promise<void> | void;
  canReclaim?(wi: string): Promise<boolean>;
  inject?(run: Run, step: string): Promise<string>;
  quota?(run: Run): QuotaWait | undefined;
};
type Ticket = { wi: string };
export type ToolInputs = {
  '/run/start': Ticket;
  '/agent/start': Ticket & { role: 'step'; step: string; resume?: boolean; harness?: CandidateHarness; model?: string; effort?: string; context?: string };
  '/run/show': Ticket;
  '/run/check': Ticket & { step: string };
  '/run/evidence': Ticket & { step?: string; label?: string; head?: string };
  '/run/decide': Ticket & Omit<Decision, 'kind' | 'released'> & { expect: Expect; question?: string; options?: Content['options'] };
  '/run/stop': Ticket;
  '/run/sync': Ticket & { continue?: boolean };
  '/run/publish': Ticket;
  '/run/merge': Ticket & { heads?: Record<string, string> };
  '/run/wrap': Ticket;
  '/run/known-red': { project: string; action?: 'list' | 'open' | 'close'; data?: Record<string, unknown> };
  '/run/landings': { project: string; from?: string; to?: string };
  '/run/release-object': { project: string };
  '/step/plan': { tier?: 'fast' | 'light' | 'full'; repo?: string; checkCarries?: boolean };
  '/step/run': CommandInput;
  '/step/handoff': HandoffInput;
};

/** Every replan block's reason opens with it: the runtime closes such a blocked workflow to draft, not parked. */
export const ReplanReasonPrefix = 'replan: ';

export function isReplanBlock(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(ReplanReasonPrefix);
}

export function draftReason(ledger: readonly LedgerEntry[]): string | undefined {
  const change = ledger.findLast(e => e.change.kind !== 'run.settings')?.change;
  if (change?.kind === 'decision' && change.action === 'park' && change.target && isReplanBlock(change.why)) return change.why;
}

export function runTools(options: ToolOptions) {
  const { root, guard } = options;
  const dir = (wi: string) => capsuleDir(root, wi);
  const { command, cleanup } = commands(options);
  const life = lifecycle(options, cleanup);
  async function decide(input: ToolInputs['/run/decide']) {
    const { wi, expect, question, options: choices, ...rest } = input;
    const decision = { ...rest } as Omit<Decision, 'kind'>;
    // Only decide sets released, from perOwner; a caller value must not become the permission record.
    delete decision.released;
    if (decision.action === 'park') {
      delete decision.target;
      if (isReplanBlock(decision.why)) {
        if (!decision.why.slice(ReplanReasonPrefix.length).trim()) throw new Error('Replan requires a reason');
        decision.target = guard.get(wi).lane.header.steps[0].id;
      }
    }
    if (decision.action === 'rework' && decision.perOwner) {
      // Keyed on released, not perOwner: a ledger with a perOwner rework that parked still replays as parked.
      decision.released = true;
    }
    // A decision without citations speaks for the step it decides on: its latest evidence.
    if (!decision.evidence?.length) {
      const latest = evidence(dir(wi)).findLast(e => e.step === guard.get(wi).step);
      if (latest) decision.evidence = [latest.id];
    }
    try {
      const run = await guard.apply(wi, { ...decision, kind: 'decision' }, expect);
      // The park and its question are one operation: exactly one owner message per recorded park.
      if (question !== undefined) {
        if (!options.mailbox) throw new Error('Mailbox service unavailable');
        const scope = { hub: options.hub, project: run.lane.project };
        await options.mailbox.for({ kind: 'butler' }, scope).send(butlerAddress(scope), 'owner', { text: question, ref: { wi }, options: choices });
      }
      return { run, ledgerSeq: run.seq };
    } finally {
      if (guard.get(wi).status !== 'active') life.release(wi);
    }
  }
  /** The run less the clones that are gone: a closed ticket's are deleted. */
  const present = (run: Run): Run => ({ ...run, lane: { ...run.lane, repos: frozenLane(run.lane).repos.filter(({ dir }) => existsSync(dir)) } });
  const { register, paths } = projectTools(options);
  const handlers = {
    ...paths,
    '/run/start': life.start,
    '/run/sync': gitTool(options, 'sync', life),
    '/run/publish': gitTool(options, 'publish', life),
    '/run/merge': gitTool(options, 'merge', life),
    '/agent/start': life.step,
    '/run/stop': life.stop,
    '/run/check': ({ wi, step }: ToolInputs['/run/check']) => check(present(guard.get(wi)), dir(wi), step),
    '/step/run': command,
    '/step/plan': (input: ToolInputs['/step/plan'], p: ToolPrincipal) => {
      const run = activeStep(options, p);
      return plan(frozenLane(run.lane).repos, dir(run.wi), input, auditEnabled(run, run.step));
    },
    '/run/show': async ({ wi }: Ticket) => {
      const { lane, ...run } = guard.get(wi);
      const last = handoffs(dir(wi)).at(-1);
      const show = { ...run, lane: lane.header.lane, quota: options.quota?.(guard.get(wi)), heads: await heads(present(guard.get(wi))),
        handoff: last && { ...last, body: last.body.slice(0, 2000) },
        evidence: evidence(dir(wi)).slice(-10).map(({ id, label, exit }) => ({ id, label, exit })),
        questions: [...await options.questions?.(wi) ?? []] };
      const length = () => JSON.stringify(show).length;
      while (show.evidence.length && length() > 4000) show.evidence.shift();
      if (show.handoff && length() > 4000) show.handoff = undefined;
      for (const key of Object.keys(show.settings)) if (length() > 4000) delete show.settings[key];
      for (const key of Object.keys(show.heads)) if (length() > 4000) delete show.heads[key];
      while (show.questions.length && length() > 4000) show.questions.pop();
      return show;
    },
    '/run/evidence': ({ wi, ...filter }: ToolInputs['/run/evidence']) => {
      guard.get(wi);
      return evidence(dir(wi), filter);
    },
    '/run/decide': async (input: ToolInputs['/run/decide']) => {
      if (input.action === 'accept') throw new Error('Unknown decision');
      if (input.action === 'park' && !input.question?.trim()) throw new PfError(ERROR_CODES.ErrDaemonBadInput, '停票要带上问题（question）：写明要所有者答什么');
      if (input.action !== 'done') return decide(input);
      const { why, checks } = await checkDone(options, input);
      return { ...await decide({ ...input, why }), checks };
    },
    '/step/handoff': async (input: HandoffInput, p: ToolPrincipal) => {
      const run = guard.get(p.wi!);
      const current = await heads(run);
      const row = await guard.handoff(run.wi, p.session!, async active => {
        const metric = (run.lane.header.steps as readonly LaneStep[]).find(s => s.id === run.step)?.metric;
        const header = validateHandoff(input, metric);
        if (input.status === 'done') await options.stepServices?.flush?.(active);
        return handoff(dir(run.wi), active, current, input, header);
      });
      await life.close(row.session);
      return row;
    },
  };
  type Path = keyof typeof handlers;
  async function call<K extends Path>(principal: ToolPrincipal, path: K, input: ToolInputs[K], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (path.startsWith('/step/')) {
      activeStep(options, principal);
    } else if (!['user', 'butler'].includes(principal.kind)) throw new Error('Forbidden');
    const handler = handlers[path] as unknown as (body: ToolInputs[K], p: ToolPrincipal, signal?: AbortSignal) => ReturnType<typeof handlers[K]>;
    return await handler(input, principal, signal);
  }
  /** Records the owner's decision on a run just stopped; a step the butler started in between is stopped as well. */
  async function decideStopped(run: Run, decision: { action: 'park' | 'fail'; why: string }) {
    for (let left = 5; ; left--) {
      try { return (await decide({ wi: run.wi, ...decision, expect: run })).run; }
      catch (error) { if (!left || !guard.get(run.wi).session) throw error; }
      run = await life.stop({ wi: run.wi });
    }
  }
  async function pause(wi: string) {
    const run = await life.stop({ wi });
    if (run.status === 'needs_owner') return run;
    return decideStopped(run, { action: 'park', why: 'owner 暂停' });
  }
  /**
   * The owner's `pf wrap` registers first and closes after: an error means it is not closed and may be run again,
   * unless AIHub refused the close itself. An AIHub that does not answer is no error: the guard tells it again until it
   * does. It is the only close without the completion check, and the only one that needs no summary.
   */
  async function ownerWrap(wi: string) {
    const run = guard.get(wi);
    if (returnedToDraft(run)) throw new PfError(ERROR_CODES.ErrDaemonConflict, '票已退回草稿，不能关成完成；不做了就取消它');
    if (run.status === 'needs_owner') throw new PfError(ERROR_CODES.ErrDaemonConflict, '票停着等你，先答复它再关');
    if (run.status === 'fail') throw new PfError(ERROR_CODES.ErrDaemonConflict, '票已失败，不能关成完成');
    // Closing stops the steps still awake, so they must not refuse the registration before it.
    if (run.awaiting === 'butler') await guard.stopAll(wi);
    await register(wi, '所有者直接关票，没有写收尾摘要。');
    if (run.status !== 'done') await decide({ wi, action: 'done', why: 'owner wrap，未检查', expect: run });
  }
  function resume(wi: string) { return guard.apply(wi, { kind: 'run.resumed' }); }
  async function cancel(wi: string) {
    if (!options.cancel) throw new Error('Cancel service unavailable');
    const run = await life.stop({ wi });
    if (run.status === 'fail') return run;
    if (run.status === 'done' || run.tool) throw new Error('Cannot cancel this run');
    await options.cancel(wi);
    return decideStopped(run, { action: 'fail', why: 'owner 取消' });
  }
  if (options.progress) guard.onProgress(run => options.progress!(run, returnedToDraft(run) ? draftReason(guard.ledger(run.wi)) : undefined));
  return { call, stepCall: stepServices(options), pause, resume, cancel, ownerWrap, ended: life.ended, close: life.close,
    takeBrief: life.takeBrief, undelivered: life.undelivered, wake: life.wake, paths: Object.keys(handlers) as Path[] };
}
