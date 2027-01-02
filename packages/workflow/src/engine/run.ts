import { PfError } from '@polyforge/kernel';
import type { LaneStep } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { Decision, Expect, Run } from '../model/run.ts';
import { check } from './check.ts';
import { commands } from './commands.ts';
import { checkDone, ownerReply } from './done.ts';
import { evidence, handoff, handoffs, validateHandoff, type HandoffInput } from './records.ts';
import { steps } from './start.ts';
import { activeStep, forbidden, type RunOptions, type RunParts, type RunPrincipal } from './step.ts';

type Id = { wi: string };
export type DecideInput = Id & Omit<Decision, 'kind' | 'released'> & { expect: Expect };

export function runs(options: RunOptions, parts: RunParts) {
  const { guard } = options, { dir } = parts;
  const cmds = commands(options, parts);
  const { command } = cmds;
  const life = steps(options, parts, cmds);
  async function decide(input: DecideInput) {
    const { wi: runId, expect, question, options: choices, ...rest } = input;
    const decision = { ...rest } as Omit<Decision, 'kind'>;
    // Only decide sets released, from perOwner: a caller's value must not become the permission record.
    delete decision.released;
    if (decision.action === 'park') {
      delete decision.target;
      const over = parts.over?.(decision.why, runId);
      if (over) decision.target = over;
    }
    if (decision.action === 'rework' && decision.perOwner) {
      await ownerReply(options, parts, guard.get(runId), decision.perOwner);
      decision.released = true;
    }
    if (!decision.evidence?.length) {
      const latest = evidence(dir(runId)).findLast(e => e.step === guard.get(runId).step);
      if (latest) decision.evidence = [latest.id];
    }
    if (question !== undefined && parts.keepsQuestion) Object.assign(decision, { question, ...(choices && { options: choices }) });
    try {
      const run = await guard.apply(runId, { ...decision, kind: 'decision' }, expect);
      if (question !== undefined) await parts.ask(run, question, choices);
      return { run, ledgerSeq: run.seq };
    } finally {
      if (guard.get(runId).status !== 'active') life.release(runId);
    }
  }
  const present = (run: Run) => parts.present?.(run) ?? run;
  const handlers = {
    '/agent/start': life.step,
    '/run/stop': life.stop,
    '/step/run': command,
    '/run/check': ({ wi: runId, step }: Id & { step: string }) =>
      check({ ...parts, actions: guard.actionMeta() }, present(guard.get(runId)), guard.ledger(runId), dir(runId), step),
    '/run/show': async ({ wi: runId }: Id) => {
      const current = guard.get(runId);
      const { lane, ...run } = current;
      const last = handoffs(dir(runId)).at(-1);
      const extra = await parts.show?.(present(current));
      const show = {
        ...run,
        lane: lane.header.lane,
        quota: options.quota?.(current),
        ...extra,
        handoff: last && { ...last, body: last.body.slice(0, 2000) },
        evidence: evidence(dir(runId)).slice(-10).map(({ id, label, exit }) => ({ id, label, exit })),
        questions: [...await options.questions?.(runId) ?? []],
      };
      const length = () => JSON.stringify(show).length;
      while (show.evidence.length && length() > 4000) show.evidence.shift();
      if (show.handoff && length() > 4000) show.handoff = undefined;
      for (const key of Object.keys(show.settings)) if (length() > 4000) delete show.settings[key];
      for (const key of Object.keys(extra ?? {})) {
        const value = (show as Record<string, unknown>)[key];
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          for (const sub of Object.keys(value as Record<string, unknown>)) if (length() > 4000) delete (value as Record<string, unknown>)[sub];
        }
      }
      while (show.questions.length && length() > 4000) show.questions.pop();
      return show;
    },
    '/run/evidence': ({ wi: runId, ...filter }: Id & { step?: string; label?: string }) => {
      guard.get(runId);
      return evidence(dir(runId), filter);
    },
    '/run/decide': async (input: DecideInput) => {
      if (input.action === 'accept') throw new Error('Unknown decision');
      if (input.action === 'park' && !input.question?.trim()) throw new PfError(ERROR_CODES.ErrDaemonBadInput, parts.words.question);
      if (input.action !== 'done') return decide(input);
      const { why, checks } = await checkDone(options, parts, input);
      return { ...await decide({ ...input, why }), checks };
    },
    '/step/handoff': async (input: HandoffInput, p: RunPrincipal) => {
      const run = guard.get(p.wi!);
      const current = await parts.stamp?.(run) ?? {};
      const row = await guard.handoff(run.wi, p.session!, async active => {
        const waits = options.waitsFor?.(p.session!) ?? [];
        if (waits.length) throw new PfError(ERROR_CODES.ErrDaemonConflict, `还在等${waits.map(name => `「${name}」`).join('、')}的结论，不能交接。等它来信，或者先停掉它：pf agent stop <名字或地址>`);
        const spec = (run.lane.header.steps as readonly LaneStep[]).find(s => s.id === run.step);
        const header = validateHandoff(input, spec?.fields);
        parts.checkFields?.(spec, header);
        if (input.status === 'done') await options.stepServices?.flush?.(active);
        return handoff(dir(run.wi), active, current, input, header);
      });
      await life.close(p.session!, 'handed_off');
      return row;
    },
  };
  async function decideStopped(run: Run, decision: { action: 'park' | 'fail'; why: string; held?: true }) {
    for (let left = 5; ; left--) {
      try { return (await decide({ wi: run.wi, ...decision, expect: run })).run; }
      catch (error) {
        const now = guard.get(run.wi);
        if (!left || !(now.session || (now.tool && guard.canStop(now.tool)))) throw error;
      }
      run = await life.stop({ wi: run.wi });
    }
  }
  function pause(runId: string) {
    return guard.pause(runId, async () => {
      const run = await life.stop({ wi: runId });
      if (run.status === 'needs_owner') return run;
      return decideStopped(run, { action: 'park', held: true, why: parts.words.paused });
    });
  }
  function resume(runId: string) { return guard.apply(runId, { kind: 'run.resumed' }); }
  return { handlers, life, decide, decideStopped, pause, resume, runningCommand: cmds.running };
}

export function serve<H extends Record<string, (input: never, p: RunPrincipal, signal?: AbortSignal) => unknown>>(options: RunOptions, handlers: H) {
  return async function call<K extends keyof H & string>(principal: RunPrincipal, path: K, input: Parameters<H[K]>[0], signal?: AbortSignal): Promise<Awaited<ReturnType<H[K]>>> {
    signal?.throwIfAborted();
    if (path.startsWith('/step/')) {
      activeStep(options, principal);
    } else if (!['user', 'butler'].includes(principal.kind)) throw new Error('Forbidden');
    const { wi: runId } = input as { wi?: string };
    if (principal.kind === 'butler' && principal.wi && runId !== undefined && runId !== principal.wi) forbidden('not the run it decides');
    return await handlers[path](input, principal, signal) as Awaited<ReturnType<H[K]>>;
  };
}
