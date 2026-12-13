import { stepServices, activeStep, type StepServices } from './step.ts';
import { projectTools, type ProjectServices } from './project.ts';
import { gitTool, type ToolForge } from './git.ts';
export { pullRequests } from './forge.ts';
export type { ToolForge, ForgeInput } from './git.ts';
import { commands, type CommandInput } from './commands.ts';
import { lifecycle, type StartOptions } from './start.ts';
import { plan } from './plan.ts';
export { plan, type PlanCommand } from './plan.ts';
import { check } from './check.ts';
export type { Claim, ToolHeader, ProjectSettings } from './start.ts';
export type { CommandInput } from './commands.ts';
import { join } from 'node:path';
import { git } from '../taskrepo/index.ts';
import type { Guard, Decision, Expect, Run, LaneSnapshot } from '../guard/index.ts';
import { evidence, handoff, handoffs, type HandoffInput, type Heads } from './records.ts';

export type { Evidence, Handoff, HandoffInput, Heads } from './records.ts';
export type ToolPrincipal = { kind: string; wi?: string; session?: string };
export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Pin = { source: 'factory' | 'registry' | 'workspace'; name: string; version: number; hash: string };
export type Snapshot = LaneSnapshot & { repos: Repo[]; lane_pin: Pin };
export type ToolOptions = StartOptions & ProjectServices & {
  root: string; hub: string; guard: Guard; forge?: ToolForge; mergeRules?: string;
  questions?(wi: string): Promise<unknown[]>;
  stepServices?: StepServices;
};
type Ticket = { wi: string };
export type ToolInputs = {
  '/run/start': Ticket;
  '/run/step': Ticket & { step: string; resume?: boolean; model?: string; note?: string };
  '/run/show': Ticket;
  '/run/check': Ticket & { step: string };
  '/run/evidence': Ticket & { step?: string; label?: string; head?: string };
  '/run/decide': Ticket & Omit<Decision, 'kind'> & { expect: Expect };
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

export function auditEnabled(run: Run, step: string) {
  const settings = run.settings as import('./start.ts').ProjectSettings;
  return (settings.step?.[step]?.params?.audit ?? (run.lane.header as import('./start.ts').ToolHeader).params?.audit) !== 'off';
}

export async function heads(run: Run): Promise<Heads> {
  const entries = await Promise.all((run.lane as Snapshot).repos.map(async ({ name, dir }) => {
    const head = (await git(dir, 'rev-parse', 'HEAD')).trim();
    return [name, { head, clean: !await git(dir, 'status', '--porcelain') }] as const;
  }));
  return Object.fromEntries(entries);
}

export function runTools(options: ToolOptions) {
  const { root, guard } = options;
  const dir = (wi: string) => join(root, wi);
  const { command, cleanup } = commands(options);
  const life = lifecycle(options, cleanup);
  const handlers = {
    ...projectTools(options),
    '/run/start': life.start,
    '/run/sync': gitTool(options, 'sync'),
    '/run/publish': gitTool(options, 'publish'),
    '/run/merge': gitTool(options, 'merge'),
    '/run/step': life.step,
    '/run/stop': life.stop,
    '/run/check': ({ wi, step }: ToolInputs['/run/check']) => check(guard.get(wi), dir(wi), step),
    '/step/run': command,
    '/step/plan': (input: ToolInputs['/step/plan'], p: ToolPrincipal) => {
      const run = guard.get(p.wi!);
      return plan((run.lane as Snapshot).repos, dir(run.wi), input, auditEnabled(run, run.step));
    },
    '/run/show': async ({ wi }: Ticket) => {
      const { lane, ...run } = guard.get(wi);
      const last = handoffs(dir(wi)).at(-1);
      const show = { ...run, lane: lane.header.lane, heads: await heads(guard.get(wi)),
        handoff: last && { ...last, body: last.body.slice(0, 2000) },
        evidence: evidence(dir(wi)).slice(-10).map(({ id, label, exit }) => ({ id, label, exit })),
        questions: [...await options.questions?.(wi) ?? []] };
      const length = () => JSON.stringify(show).length;
      while (show.questions.length && length() > 4000) show.questions.pop();
      while (show.evidence.length && length() > 4000) show.evidence.shift();
      if (show.handoff && length() > 4000) show.handoff = undefined;
      for (const key of Object.keys(show.settings)) if (length() > 4000) delete show.settings[key];
      for (const key of Object.keys(show.heads)) if (length() > 4000) delete show.heads[key];
      return show;
    },
    '/run/evidence': ({ wi, ...filter }: ToolInputs['/run/evidence']) => {
      guard.get(wi);
      return evidence(dir(wi), filter);
    },
    '/run/decide': async ({ wi, expect, ...decision }: ToolInputs['/run/decide']) => {
      const run = await guard.apply(wi, { ...decision, kind: 'decision' }, expect);
      if (run.status !== 'active') life.release(wi);
      return { run, ledgerSeq: run.seq };
    },
    '/step/handoff': async (input: HandoffInput, p: ToolPrincipal) => {
      const run = guard.get(p.wi!);
      const current = await heads(run);
      if (guard.get(run.wi).session !== run.session) throw new Error('Step ended');
      const row = handoff(dir(run.wi), run, current, input);
      await guard.apply(run.wi, { kind: 'step.handed_off', session: row.session });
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
  return { call, stepCall: stepServices(options), ended: life.ended, close: life.close, paths: Object.keys(handlers) as Path[] };
}
