import type { CandidateHarness, QuotaWait } from '@polyforge/contract';
import { runs, serve, type DecideInput, type RunParts, type RunPrincipal } from '@polyforge/workflow/host';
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
import { planFor } from './check.ts';
import { ticketOwes } from './done.ts';
export type { Claim, ProjectSettings } from './start.ts';
export type { CommandInput } from './commands.ts';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { butlerAddress } from '@polyforge/messaging';
import { capsuleDir, returnedToDraft, type Guard, type Run, type LedgerEntry } from '../guard/index.ts';
import type { HandoffInput } from './records.ts';

export type { Evidence, Handoff, HandoffInput, Heads } from './records.ts';
export type ToolPrincipal = RunPrincipal;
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
  '/run/decide': DecideInput;
  '/run/stop': Ticket;
  '/run/sync': Ticket & { continue?: boolean };
  '/run/publish': Ticket;
  '/run/merge': Ticket & { heads?: Record<string, string>; perOwner?: string };
  '/run/wrap': Ticket;
  '/run/known-red': { project: string; action?: 'list' | 'open' | 'close'; data?: Record<string, unknown> };
  '/run/landings': { project: string; from?: string; to?: string };
  '/run/release-object': { project: string };
  '/step/plan': { tier?: 'fast' | 'light' | 'full'; repo?: string; checkCarries?: boolean };
  '/step/run': CommandInput;
  '/step/handoff': HandoffInput;
};

export const ReplanReasonPrefix = 'replan: ';

function isReplanBlock(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(ReplanReasonPrefix);
}

export function draftReason(ledger: readonly LedgerEntry[]): string | undefined {
  const change = ledger.findLast(e => e.change.kind !== 'run.settings')?.change;
  if (change?.kind === 'decision' && change.action === 'park' && change.target && isReplanBlock(change.why)) return change.why;
}

/** What the engine asks of a ticket. */
function ticketParts(options: ToolOptions): RunParts {
  return {
    dir: wi => capsuleDir(options.root, wi), heads, plan: planFor, owed: ticketOwes(options),
    over(why, run) {
      if (!isReplanBlock(why)) return;
      if (!why.slice(ReplanReasonPrefix.length).trim()) throw new Error('Replan requires a reason');
      return run.lane.header.steps[0].id;
    },
    async ask({ wi, lane }, text, choices) {
      if (!options.mailbox) throw new Error('Mailbox service unavailable');
      const scope = { hub: options.hub, project: lane.project };
      await options.mailbox.for({ kind: 'butler' }, scope).send(butlerAddress(scope), 'owner', { text, ref: { wi }, options: choices });
    },
  };
}

export function runTools(options: ToolOptions) {
  const { guard } = options;
  const parts = ticketParts(options), { dir } = parts;
  const { command, cleanup } = commands(options, parts);
  const life = lifecycle(options, cleanup);
  const { handlers: engine, decide, decideStopped, pause, resume } = runs(options, parts, life);
  const { register, paths } = projectTools(options);
  const handlers = {
    ...paths,
    ...engine,
    '/run/start': life.start,
    '/run/sync': gitTool(options, 'sync', life),
    '/run/publish': gitTool(options, 'publish', life),
    '/run/merge': gitTool(options, 'merge', life),
    '/agent/start': life.step,
    '/run/stop': life.stop,
    '/step/run': command,
    '/step/plan': (input: ToolInputs['/step/plan'], p: ToolPrincipal) => {
      const run = activeStep(options, p);
      return plan(frozenLane(run.lane).repos, dir(run.wi), input, auditEnabled(run, run.step));
    },
  };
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
  async function cancel(wi: string) {
    if (!options.cancel) throw new Error('Cancel service unavailable');
    const run = await life.stop({ wi });
    if (run.status === 'fail') return run;
    if (run.status === 'done' || run.tool) throw new Error('Cannot cancel this run');
    await options.cancel(wi);
    return decideStopped(run, { action: 'fail', why: 'owner 取消' });
  }
  if (options.progress) guard.onProgress(run => options.progress!(run, returnedToDraft(run) ? draftReason(guard.ledger(run.wi)) : undefined));
  return { call: serve(options, handlers), stepCall: stepServices(options), pause, resume, cancel, ownerWrap, ended: life.ended, close: life.close,
    takeBrief: life.takeBrief, undelivered: life.undelivered, wake: life.wake, paths: Object.keys(handlers) as (keyof typeof handlers)[] };
}
