import type { QuotaWait } from '@polyforge/contract';
import {
  runs, serve, type CommandInput, type DecideInput, type Evidence as EngineEvidence,
  type Handoff as EngineHandoff, type HandoffInput, type RunParts, type RunPrincipal, type StepInput,
} from '@polyforge/workflow/host';
import { auditEnabled, frozenLane, heads, headsOf, presentRepos, rowVersion, stampOf, type Heads } from './snapshot.ts';
export { auditEnabled, heads, type Heads, type Repo, type Snapshot } from './snapshot.ts';
import { stepServices, activeStep, type StepServices } from './step.ts';
import { projectTools, type ProjectServices } from './project.ts';
import { gitActions, type GitToolResult, type ToolForge } from './git.ts';
export { pullRequests } from './forge.ts';
export type { ToolForge, ForgeInput } from './git.ts';
import { claims, stepParts, type StartOptions } from './start.ts';
import { checksAction, plan } from './plan.ts';
export { checksAction, plan, type ChecksResult, type PlanCommand, type PlannedCheck } from './plan.ts';
export { git as readGit } from '../taskrepo/index.ts';
import { ticketCheckOwe } from './check.ts';
import { repoLabel, staleHeads, ticketCheckFields, ticketFieldPass, ticketJudge, ticketOwes } from './done.ts';
export { namedCandidate, programOf, sessionStepParts, stepCandidate, type Claim, type ProgramHost, type ProjectSettings } from './start.ts';
import { ERROR_CODES } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { butlerAddress } from '@polyforge/messaging';
import { capsuleDir, returnedToDraft, type Guard, type Run, type LedgerEntry } from '../guard/index.ts';
import { ticketWords } from '../butler/words.ts';

export type { CommandInput, HandoffInput } from '@polyforge/workflow/host';
export type Evidence = EngineEvidence & { heads: Heads };
export type Handoff = EngineHandoff & { heads: Heads };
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
  '/agent/start': StepInput;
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

function ticketParts(options: ToolOptions): RunParts {
  return {
    ...stepParts(options),
    actions: { ...gitActions(options), checks: checksAction(options) },
    dir: wi => capsuleDir(options.root, wi),
    words: ticketWords,
    stamp: stampOf, rowVersion, show: async run => ({ heads: await heads(run) }),
    checkFields: ticketCheckFields, fieldPass: ticketFieldPass, checkOwe: ticketCheckOwe, judge: ticketJudge,
    stale: staleHeads, owed: ticketOwes(options), where: repoLabel,
    present: run => ({ ...run, lane: { ...run.lane, repos: presentRepos(run.lane) } }),
    label: run => {
      const { slug } = frozenLane(run.lane);
      return typeof slug === 'string' ? slug : undefined;
    },
    place(run, { repo }) {
      if (!repo) return undefined;
      const target = (frozenLane(run.lane).repos ?? []).find(r => r.name === repo);
      if (!target) throw new Error(`Unknown repository: ${repo}`);
      return target.dir;
    },
    over(why, wi) {
      if (!isReplanBlock(why)) return;
      if (!why.slice(ReplanReasonPrefix.length).trim()) throw new Error('Replan requires a reason');
      return options.guard.get(wi).lane.header.steps[0].id;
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
  const { handlers: engine, life, decide, decideStopped, pause, resume, runningCommand } = runs(options, parts);
  const { register, paths } = projectTools(options);
  const handlers = {
    ...paths,
    ...engine,
    '/run/show': (input: Ticket) =>
      engine['/run/show'](input) as Promise<Awaited<ReturnType<typeof engine['/run/show']>> & { heads: Heads }>,
    '/run/evidence': ({ wi, head, ...filter }: ToolInputs['/run/evidence']) => {
      const rows = engine['/run/evidence']({ wi, ...filter }) as Evidence[];
      return head ? rows.filter(e => Object.values(headsOf(e)).some(h => h.head === head)) : rows;
    },
    '/run/start': claims(options, life),
    '/run/sync': (input: ToolInputs['/run/sync'], _: ToolPrincipal, signal?: AbortSignal) =>
      life.runAction<ToolInputs['/run/sync'], GitToolResult>('sync', input.wi, input, signal),
    '/run/publish': (input: ToolInputs['/run/publish'], _: ToolPrincipal, signal?: AbortSignal) =>
      life.runAction<ToolInputs['/run/publish'], GitToolResult>('publish', input.wi, input, signal),
    '/run/merge': (input: ToolInputs['/run/merge'], _: ToolPrincipal, signal?: AbortSignal) =>
      life.runAction<ToolInputs['/run/merge'], GitToolResult>('merge', input.wi, input, signal),
    '/step/plan': (input: ToolInputs['/step/plan'], p: ToolPrincipal) => {
      const run = activeStep(options, p);
      return plan(frozenLane(run.lane).repos, dir(run.wi), input, auditEnabled(run, run.step));
    },
  };
  async function ownerWrap(wi: string) {
    const run = guard.get(wi);
    if (returnedToDraft(run)) throw new PfError(ERROR_CODES.ErrDaemonConflict, '工单已退回草稿，不能关成完成；不做了就取消它');
    if (run.status === 'needs_owner') throw new PfError(ERROR_CODES.ErrDaemonConflict, '工单停着等你，先答复它再关');
    if (run.status === 'fail') throw new PfError(ERROR_CODES.ErrDaemonConflict, '工单已失败，不能关成完成');
    // Closing stops the steps still awake, so they must not refuse the registration before it.
    if (run.awaiting === 'butler') await guard.stopAll(wi);
    await register(wi, '用户直接关工单，没有写收尾摘要。');
    if (run.status !== 'done') await decide({ wi, action: 'done', why: '用户 wrap，未检查', expect: run });
  }
  async function cancel(wi: string) {
    if (!options.cancel) throw new Error('Cancel service unavailable');
    const now = guard.get(wi);
    if (now.status === 'fail') return now;
    if (now.status === 'done') throw new Error('Cannot cancel this run');
    await options.cancel(wi);
    const run = await life.stop({ wi });
    return decideStopped(run, { action: 'fail', why: '用户取消' });
  }
  if (options.progress) guard.onProgress(run => options.progress!(run, returnedToDraft(run) ? draftReason(guard.ledger(run.wi)) : undefined));
  return { call: serve(options, handlers), stepCall: stepServices(options), pause, resume, cancel, ownerWrap, ended: life.ended, close: life.close,
    takeBrief: life.takeBrief, undelivered: life.undelivered, dispatched: life.dispatched, wake: life.wake, runningCommand,
    paths: Object.keys(handlers) as (keyof typeof handlers)[] };
}
