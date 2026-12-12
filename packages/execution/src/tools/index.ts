import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { Guard, Decision, Expect, Run, LaneSnapshot } from '../guard/index.ts';
import { evidence, handoff, handoffs, type HandoffInput, type Heads } from './records.ts';

export type { Evidence, Handoff, HandoffInput, Heads } from './records.ts';
export type ToolPrincipal = { kind: string; wi?: string; session?: string };
export type Repo = { name: string; dir: string; branch: string; target: string; base: string };
export type Pin = { source: string; name: string; version: string; hash: string };
export type Snapshot = LaneSnapshot & { repos: Repo[]; lane_pin: Pin };
export type ToolOptions = {
  root: string; hub: string; guard: Guard;
  questions?(wi: string): Promise<unknown[]>;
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
  '/step/run': { phase: 'begin' | 'end'; heavy?: boolean; id?: string; exit?: number };
  '/step/handoff': HandoffInput;
};

export function heads(run: Run): Heads {
  return Object.fromEntries((run.lane as Snapshot).repos.map(({ name, dir }) => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
    return [name, { head: git('rev-parse', 'HEAD'), clean: !git('status', '--porcelain') }];
  }));
}

export function runTools(options: ToolOptions) {
  const { root, guard } = options;
  const dir = (wi: string) => join(root, wi);
  const handlers = {
    '/run/show': async ({ wi }: Ticket) => {
      const { lane, ...run } = guard.get(wi);
      const last = handoffs(dir(wi)).at(-1);
      return { ...run, lane: lane.header.lane, heads: heads(guard.get(wi)),
        handoff: last && { ...last, body: last.body.slice(0, 2000) },
        evidence: evidence(dir(wi)).slice(-10).map(({ id, label, exit }) => ({ id, label, exit })),
        questions: await options.questions?.(wi) ?? [] };
    },
    '/run/evidence': ({ wi, ...filter }: ToolInputs['/run/evidence']) => evidence(dir(wi), filter),
    '/run/decide': async ({ wi, expect, ...decision }: ToolInputs['/run/decide']) => {
      const run = await guard.apply(wi, { ...decision, kind: 'decision' }, expect);
      return { run, ledgerSeq: run.seq };
    },
    '/step/handoff': async (input: HandoffInput, p: ToolPrincipal) => {
      const run = guard.get(p.wi!);
      const row = handoff(dir(run.wi), run, heads(run), input);
      await guard.apply(run.wi, { kind: 'step.handed_off', session: row.session });
      return row;
    },
  };
  type Path = keyof typeof handlers;
  async function call<K extends Path>(principal: ToolPrincipal, path: K, input: ToolInputs[K], signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (path.startsWith('/step/')) {
      if (principal.kind !== 'step' || !principal.session || !principal.wi || guard.get(principal.wi).session !== principal.session) throw new Error('Forbidden');
    } else if (!['user', 'butler'].includes(principal.kind)) throw new Error('Forbidden');
    const handler = handlers[path] as unknown as (body: ToolInputs[K], p: ToolPrincipal, signal?: AbortSignal) => ReturnType<typeof handlers[K]>;
    return await handler(input, principal, signal);
  }
  return { call, paths: Object.keys(handlers) as Path[] };
}
