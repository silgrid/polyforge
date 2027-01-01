import { join } from 'node:path';
import { mailWait, reasonCode, stepUsesSession, type CandidateHarness as Harness } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import { errorText, PfError } from '@polyforge/kernel';
import { busy, movesRun, type Run } from '../model/run.ts';
import { dispatchStepAction, registerRunActions, runInlineAction } from './actions.ts';
import type { Commands } from './commands.ts';
import { formatInputs, formatStepBrief, resolveInputs, stepStartedChange } from './inputs.ts';
import { memberSteps } from './members.ts';
import { scripts } from './script.ts';
import { laneHeader } from './snapshot.ts';
import type { Issued, Prepared, RunOptions, RunParts, RunPrincipal, StepProfile, StepSettings } from './step.ts';

export type StepInput = { wi: string; role: 'step'; step: string; resume?: boolean; harness?: Harness; model?: string; effort?: string; context?: string };
export type MemberFailure = { wi: string; step: string; session?: string; model?: string; reason: string };
export type WakeInput = { wi: string; step: string; from: string; signal?: AbortSignal };
export type StartedStep = { step: string; round: number; session?: string };
export type WakeResult = { state: 'awake' | 'started' | 'queued'; step: string; session?: string };

function candidateSpec(harness?: string, model?: string, effort?: string): string | undefined {
  const any = harness !== undefined || model !== undefined || effort !== undefined;
  if (!any) return;
  if (!harness) throw new Error('Invalid model candidate: expected --harness with --model');
  if (!model) throw new Error('Invalid model candidate: expected --model');
  return `${harness}:${model}${effort ? `:${effort}` : ''}`;
}

const keepsStarted = new Set<string | undefined>(['handed_off', 'station_restart', 'host_closing']);

export function steps(options: RunOptions, parts: RunParts, cmds: Pick<Commands, 'begin' | 'end' | 'cleanup'>) {
  const { hub, guard, sessions } = options;
  const { cleanup } = cmds;
  type Entry = {
    runId: string; step: string; dispatch: Issued; pending?: string; stopBrief?: () => void; brief?: { text: string; dispatch: string };
    notes: Set<string>;
  };
  const issued = new Map<string, Entry>(), stopping = new Map<string, Promise<void>>();
  const stepTails = new Map<string, Promise<unknown>>();
  const stopEpoch = new Map<string, number>();
  const actionHost = { guard, withSteps, notSkipped, log: options.log };
  registerRunActions(actionHost, scripts(options, parts, cmds), parts.actions);
  const runAction = <Input, Output>(name: string, wi: string, input: Input, signal?: AbortSignal) =>
    runInlineAction<Input, Output>(actionHost, name, wi, input, signal);
  guard.onExpire(id => options.mailbox?.expireDispatch?.(id));
  function stepQueue<T>(runId: string, step: string, fn: () => Promise<T>): Promise<T> {
    const key = `${runId}\0${step}`;
    const previous = stepTails.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    stepTails.set(key, next);
    return next.finally(() => { if (stepTails.get(key) === next) stepTails.delete(key); });
  }
  async function withSteps<T>(runId: string, fn: () => Promise<T>): Promise<T> {
    const steps = memberSteps(laneHeader(guard.get(runId).lane), guard.actionMeta()).sort();
    const run = (index: number): Promise<T> => index >= steps.length ? fn() : stepQueue(runId, steps[index], () => run(index + 1));
    return run(0);
  }
  function takeBrief(id: string, key: string) {
    const entry = issued.get(id);
    if (entry?.brief?.dispatch !== key) return;
    const brief = entry.brief;
    entry.brief = undefined;
    return brief;
  }
  const key = (runId: string) => `${hub}/${runId}`;
  const release = (runId: string) => guard.slots.release('job', key(runId));
  const slotWaits = new Map<string, { granted: Promise<void>; waiting: number; off: AbortController }>();
  async function acquireSlot(runId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    const off = new AbortController();
    const wait = slotWaits.get(runId) ?? { granted: guard.slots.acquire('job', key(runId), off.signal), waiting: 0, off };
    slotWaits.set(runId, wait);
    wait.waiting++;
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    const abort = () => reject(signal!.reason);
    signal?.addEventListener('abort', abort, { once: true });
    wait.granted.then(resolve, reject);
    try { await promise; }
    finally {
      signal?.removeEventListener('abort', abort);
      if (!--wait.waiting) {
        slotWaits.delete(runId);
        wait.off.abort();
      }
    }
  }
  const turns = new Set<{ runId: string; look(): void }>();
  const look = (runId: string) => { for (const turn of turns) if (turn.runId === runId) turn.look(); };
  guard.onChange(({ wi: runId }) => look(runId));
  async function slotWhile(runId: string, still: () => void, signal?: AbortSignal) {
    const over = new AbortController();
    const turn = { runId, look() { try { still(); } catch (error) { over.abort(error); } } };
    turns.add(turn);
    try { await acquireSlot(runId, signal ? AbortSignal.any([signal, over.signal]) : over.signal); }
    finally { turns.delete(turn); }
  }
  async function close(session: string, cause?: string, startedStopped = false) {
    const entry = issued.get(session);
    issued.delete(session);
    entry?.stopBrief?.();
    entry?.dispatch.revoke();
    if (!startedStopped && !keepsStarted.has(cause)) await options.stopStarted?.(session, true);
    try { await sessions?.stop({ kind: 'user' }, { id: session }); }
    finally {
      // Not before: its commands may still wind down, and the next exclusive one would start beside them.
      cleanup(session);
      await options.mailbox?.expireDispatch?.(session, 'dispatch-ended', undefined, { retainFormal: cause === 'station_restart' });
      if (entry) await parts.cleanup(entry.runId, entry.dispatch.env);
    }
  }
  async function markWokenStopped(runId: string, step: string, session: string) {
    const woken = guard.members(runId).woken[step];
    if (woken?.session !== session || !woken.live) return;
    try {
      await guard.setWoken(runId, step, { session, seq: woken.seq, at: woken.at, ...(woken.model !== undefined && { model: woken.model }), live: false });
    } catch {}
  }
  async function ended(session: string, cause?: string) {
    const view = guard.view(session);
    const entry = issued.get(session);
    const runId = view?.wi ?? entry?.runId;
    const step = view?.step ?? entry?.step;
    if (!runId || !step) return;
    await stepQueue(runId, step, async () => {
      const current = guard.get(runId);
      const located = guard.view(session);
      if (current.session === session) {
        await close(session, cause);
        if (guard.get(runId).session === session) await guard.apply(runId, { kind: 'step.ended', session, cause });
        return;
      }
      const woken = located?.round === 0 ? guard.members(runId).woken[located.step] : undefined;
      const live = woken?.session === session && woken.live;
      await close(session, cause);
      if (!live) return;
      const model = woken?.model;
      await markWokenStopped(runId, located!.step, session);
      if (cause && cause !== 'ended_without_result' && cause !== 'stopped' && cause !== 'aborted') {
        options.memberFailed?.({ wi: runId, step: located!.step, session, ...(model && { model }), reason: cause });
      }
    });
  }
  async function stop({ wi: runId }: { wi: string }) {
    const { session } = guard.get(runId);
    stopEpoch.set(runId, (stopEpoch.get(runId) ?? 0) + 1);
    look(runId);
    if (session) {
      const stopped = stopping.get(session) ?? (async () => {
        await options.stopStarted?.(session);
        const held = guard.held(runId);
        await close(session, 'stopped', true);
        if (guard.get(runId).session === session) await guard.apply(runId, { kind: 'step.ended', session, cause: 'stopped', ...held })
          .catch(error => { if (guard.get(runId).session === session) throw error; });
      })().finally(() => stopping.delete(session));
      stopping.set(session, stopped);
      await stopped;
    } else {
      const last = guard.ledger(runId).findLast(({ change }) => change.kind === 'step.started' || (change.kind === 'step.ended' && change.cause === 'station_restart'))?.change;
      if (last?.kind === 'step.ended') await options.stopStarted?.(last.session);
    }
    await guard.stopTools(runId);
    await guard.stopAll(runId, 'stopped');
    return guard.get(runId);
  }
  function sameRound(runId: string, step: string) {
    const spec = laneHeader(guard.get(runId).lane).steps.find(({ id }) => id === step);
    const strict = Boolean(spec && !stepUsesSession(spec, guard.actionMeta()));
    const turn = () => `${stopEpoch.get(runId)}@${guard.ledger(runId).findLast(({ change }) =>
      movesRun(change) && (strict || !('tool' in change) || guard.wakesOnTool(change.tool)))?.seq}`;
    const before = turn();
    return () => { if (turn() !== before) throw new PfError(ERROR_CODES.ErrDaemonConflict, '已经不是这一轮了'); };
  }
  async function step(input: StepInput, p: RunPrincipal, signal?: AbortSignal): Promise<StartedStep> {
    if (input.role !== 'step') throw new PfError('DAEMON-400', 'Expected --role step');
    if (!sessions || !options.dispatch) throw new Error('Step session service unavailable');
    const run = guard.get(input.wi), still = sameRound(input.wi, input.step);
    if (run.status === 'active') await slotWhile(input.wi, still, signal);
    return stepQueue(input.wi, input.step, () => runStep(input, p, still, signal));
  }
  function modelOf(run: Run, step: string) {
    const settings: StepSettings = run.settings;
    return (settings.step?.[step]?.models ?? settings.models)?.[0];
  }
  function recordedModel(runId: string, run: Run, step: string, previous?: string, explicit?: string) {
    if (!previous) return explicit ?? modelOf(run, step);
    const woken = guard.members(runId).woken[step];
    if (woken?.session === previous && woken.model !== undefined) return woken.model;
    const last = guard.ledger(runId).map(e => e.change).findLast(c => c.kind === 'step.started' && c.step === step);
    return last?.kind === 'step.started' ? last.model : modelOf(run, step);
  }
  function notSkipped(run: Run, step: string) {
    if ((run.settings as StepSettings).step?.[step]?.skip) throw new PfError(ERROR_CODES.ErrDaemonConflict, `设置里跳过了步骤 ${step}，不派它；按跳过处理，接着往下走`);
  }
  const paramsOf = (run: Run, step: string) => ({ ...laneHeader(run.lane).params, ...(run.settings as StepSettings).step?.[step]?.params });
  function stepContext(run: Run, step: string) {
    const header = laneHeader(run.lane);
    const spec = header.steps.find(s => s.id === step);
    if (!spec?.brief || !stepUsesSession(spec, guard.actionMeta())) throw new Error(`Unknown session step: ${step}`);
    const cwd = parts.dir(run.wi), lane = join(cwd, 'lane');
    const params = Object.entries(paramsOf(run, step)).map(([k, v]) => [`PF_PARAM_${k.toUpperCase()}`, v]);
    return { spec, cwd, lane, params };
  }
  function profileFor(run: Run, ctx: ReturnType<typeof stepContext>, step: string, dispatch: Issued,
    prep: Prepared, round: number, onStartupExit?: (cause: string) => void) {
    const { commandPath, stationPath, stepAgent } = dispatch;
    const profile: StepProfile = { kind: 'step', access: prep.access, capsuleDir: ctx.cwd, commandPath, stationPath, stepAgent, env: {
      ...dispatch.env, ...prep.env,
      PF_WI_ID: run.wi, PF_CAPSULE: ctx.cwd, PF_LANE_DIR: ctx.lane, PF_STEP: step,
      PF_ROUND: String(round), ...Object.fromEntries(ctx.params),
    } };
    if (onStartupExit) profile.onStartupExit = onStartupExit;
    return profile;
  }
  async function stepText(
    run: Run,
    ctx: ReturnType<typeof stepContext>,
    extra: { round: number; ruleText?: string; context?: string; wakeFrom?: string; language?: string; inputs?: Record<string, string> },
  ) {
    return formatStepBrief({
      runId: run.wi, step: ctx.spec.id, cwd: ctx.cwd, lane: ctx.lane, spec: ctx.spec,
      params: ctx.params as [string, string][], opening: parts.opening(), beforeTurn: parts.words.beforeTurn,
      background: await parts.background(run, ctx.spec.id), ...extra,
    });
  }
  const deferred = (result: unknown) => result !== null && typeof result === 'object' &&
    (result as { accepted?: unknown }).accepted === false && (result as { deferred?: unknown }).deferred === true;
  const transient = (error: unknown) => {
    const reason = reasonCode(error), wait = mailWait(reason);
    return wait === 'notice' || wait === 'later' || reason === 'steer-unsupported';
  };
  async function deliverOrWait(entry: Entry, p: RunPrincipal, payload: { id: string; text: string; dispatch?: string },
    signal: AbortSignal | undefined, onOk: () => Promise<unknown> | void, onFail?: (error: unknown) => void): Promise<'sent' | 'waiting'> {
    const fail = onFail ?? (() => { void ended(payload.id, 'delivery failed').catch(() => {}); });
    const attempt = async (): Promise<boolean> => {
      try { return !deferred(await sessions!.deliver(p, payload, signal)); }
      catch (error) { if (transient(error)) return false; throw error; }
    };
    if (await attempt()) { await onOk(); return 'sent'; }
    if (!sessions!.onAvailable) return 'waiting';
    let waiting = true;
    const stop = sessions!.onAvailable(payload.id, 'user', () => {
      if (!waiting) return;
      void attempt().then(async ok => {
        if (!ok || !waiting) return;
        waiting = false;
        stopBrief();
        const current = issued.get(payload.id);
        if (current) current.stopBrief = undefined;
        try { await onOk(); } catch (error) { fail(error); }
      }, error => {
        if (!waiting) return;
        waiting = false;
        stopBrief();
        const current = issued.get(payload.id);
        if (current) current.stopBrief = undefined;
        fail(error);
      });
    }, false, true);
    const stopBrief = () => { waiting = false; stop(); };
    entry.stopBrief = stopBrief;
    return 'waiting';
  }
  async function sendNote({ runId, step, session, context }: { runId: string; step: string; session: string; context: string },
    p: RunPrincipal, signal?: AbortSignal) {
    const entry = issued.get(session)!;
    if (entry.notes.has(context)) return;
    const refused = (reason: string) => new PfError(ERROR_CODES.ErrDaemonConflict,
      `附言没送进正在跑的步骤 ${step}：${reason}。步骤照常在跑；改用 pf msg send --to agent:${guard.members(runId).agents[step]}@localhost --text '<原文>' 发给它，信会排队等到能送`);
    if (entry.stopBrief) throw refused('本轮说明还没送到');
    let result: unknown;
    try { result = await sessions!.deliver(p, { id: session, text: `${parts.words.note}：${context}` }, signal); }
    catch (error) { throw refused((error instanceof PfError ? error.detail : errorText(error)).replace(/[.。]$/, '')); }
    const { accepted, reason } = (result ?? {}) as { accepted?: boolean; reason?: string };
    if (accepted === false) throw refused(reason ?? '会话现在收不了');
    entry.notes.add(context);
  }
  function awakeOf(runId: string, step: string, run: Run) {
    if (run.status !== 'active') return undefined;
    if (run.awaiting === 'session' && run.session && run.step === step && issued.has(run.session)) {
      return { session: run.session, step, formal: true };
    }
    const woken = guard.members(runId).woken[step];
    if (woken?.live && issued.has(woken.session) && guard.view(woken.session)?.round === 0) {
      return { session: woken.session, step, formal: false, ...(woken.model !== undefined && { model: woken.model }) };
    }
    return undefined;
  }
  async function promote(runId: string, step: string, session: string, model: string | undefined, context: string | undefined,
    p: RunPrincipal, still: () => void, signal?: AbortSignal) {
    const run = guard.get(runId);
    const view = guard.view(session);
    if (!view || view.wi !== runId || view.step !== step || view.round !== 0) throw new Error('Not the current session');
    const selected = model ?? modelOf(run, step);
    const spec = laneHeader(run.lane).steps.find(s => s.id === step);
    const resolvedInputs = resolveInputs(run, guard.ledger(runId), parts.dir(runId), spec, paramsOf(run, step));
    const change = stepStartedChange(step, session, selected, resolvedInputs);
    const active = await guard.apply(runId, change, run, () => {
      still();
      const woken = guard.members(runId).woken[step];
      if (woken?.session !== session || !woken.live) throw new Error('Not the current session');
    });
    const entry = issued.get(session);
    if (!entry) return { session, step, round: active.round };
    entry.stopBrief?.();
    entry.stopBrief = undefined;
    const pending = entry.pending;
    entry.pending = undefined;
    if (context) entry.notes.add(context);
    sessions?.promote?.(session);
    const notice = `正式轮次 ${active.round}，当前步骤 ${step}${context ? `；${parts.words.note}：${context}` : ''}。`;
    const inputText = formatInputs(spec, resolvedInputs);
    const text = [notice, inputText, pending].filter(Boolean).join('\n\n');
    try {
      await deliverOrWait(entry, p, { id: session, text }, signal, async () => {
        if (pending !== undefined) await options.mailbox?.resume(session, 'ordinary');
      });
    } catch (error) {
      await close(session, 'delivery failed');
      if (guard.get(runId).session === session) await guard.apply(runId, { kind: 'step.ended', session, cause: 'delivery failed' });
      throw error;
    }
    return { session, step, round: active.round };
  }
  async function runStep(input: StepInput, p: RunPrincipal, still: () => void, signal?: AbortSignal): Promise<StartedStep> {
    const { wi: runId, step, resume, context, harness, model, effort } = input;
    const dispatchOf = options.dispatch;
    if (!sessions || !dispatchOf) throw new Error('Step session service unavailable');
    let run = guard.get(runId);
    if (resume && (harness !== undefined || model !== undefined || effort !== undefined)) throw new Error('Cannot set --model on --resume');
    const explicit = candidateSpec(harness, model, effort);
    const awake = awakeOf(runId, step, run);
    if (awake?.formal) {
      if (context) await sendNote({ runId, step, session: awake.session, context }, p, signal);
      return { session: awake.session, step, round: run.round };
    }
    still();
    if (run.awaiting !== 'butler') throw busy(run, guard.actionMeta());
    notSkipped(run, step);
    const started = dispatchStepAction(guard, run, step, { params: paramsOf(run, step), explicit, context, still, signal });
    if (started) return started;
    if (awake) {
      if (!explicit) return promote(runId, step, awake.session, awake.model, context, p, still, signal);
      await close(awake.session);
      await markWokenStopped(runId, step, awake.session);
      run = guard.get(runId);
    }
    const ctx = stepContext(run, step);
    const resolvedInputs = resolveInputs(run, guard.ledger(runId), ctx.cwd, ctx.spec, paramsOf(run, step));
    const previous = resume ? guard.previousSession(runId, step) : undefined;
    const resumed = Boolean(resume && previous);
    const candidate = resumed ? undefined : parts.candidate(run, step, explicit);
    const selectedHarness = resumed ? (options.sessionHarness?.(previous!) ?? parts.candidate(run, step).harness) : candidate!.harness;
    const prep = parts.prepare(ctx.spec.access, selectedHarness, run);
    const selected = recordedModel(runId, run, step, resumed ? previous : undefined, explicit);
    let dispatch: Issued | undefined;
    let id: string | undefined;
    let startupExit: string | undefined;
    try {
      const round = run.round + 1;
      dispatch = dispatchOf(runId, step);
      const profile = profileFor(run, ctx, step, dispatch, prep, round, resumed ? cause => { startupExit = cause; } : undefined);
      const language = resumed ? undefined : dispatch.language;
      const text = await stepText(run, ctx, { round, ruleText: prep.ruleText, context, language, inputs: resolvedInputs });
      let failure: unknown;
      if (candidate) id = (await sessions.start(p, { ...candidate, profile, cwd: ctx.cwd }, signal)).id;
      else {
        try { id = (await sessions.resume(p, { id: previous!, profile }, signal)).id; }
        catch (error) {
          if (!startupExit) throw error;
          id = previous!;
          failure = error;
        }
      }
      dispatch.bind?.(id);
      const entry: Entry = { runId, step, dispatch, notes: new Set(context ? [context] : []) };
      issued.set(id, entry);
      await options.mailbox?.hold?.(id);
      const active = await guard.apply(runId, stepStartedChange(step, id, selected, resolvedInputs), run, still);
      if (startupExit) throw failure;
      const sessionId = id;
      const payload = { id: sessionId, text, dispatch: `${hub}/${runId}/${step}/${active.round}/${sessionId}` };
      let atBoundary = false;
      if (resumed) await options.mailbox?.resume(sessionId, 'formal', () => {
        atBoundary = true;
        entry.brief = payload;
      });
      if (atBoundary) await options.mailbox?.resume(sessionId);
      else await deliverOrWait(entry, p, payload, signal, () => options.mailbox?.resume(sessionId));
      return { session: sessionId, step, round: active.round };
    } catch (error) {
      if (id && guard.get(runId).session === id) {
        await close(id, startupExit ?? 'delivery failed');
        if (guard.get(runId).session === id) await guard.apply(runId, { kind: 'step.ended', session: id, cause: startupExit ?? 'delivery failed' });
      } else if (id) await close(id);
      else dispatch?.revoke();
      throw error;
    }
  }
  async function wake(input: WakeInput, p: RunPrincipal = { kind: 'user' }): Promise<WakeResult> {
    const { wi: runId, step, from, signal } = input;
    const dispatchOf = options.dispatch;
    if (!sessions || !dispatchOf) throw new Error('Step session service unavailable');
    const epoch = stopEpoch.get(runId) ?? 0;
    const initial = guard.get(runId);
    if (initial.status !== 'active' || guard.alone(initial)) return { state: 'queued', step };
    const stopped = () => (stopEpoch.get(runId) ?? 0) !== epoch;
    try { await slotWhile(runId, () => { if (stopped()) throw new Error('Run stopped'); }, signal); }
    catch (error) {
      if (signal?.aborted) throw error;
      const cur = guard.get(runId);
      if (stopped() || cur.status !== 'active' || guard.alone(cur)) return { state: 'queued', step };
      throw error;
    }
    return stepQueue(runId, step, async () => {
      const run = guard.get(runId);
      if (stopped() || run.status !== 'active' || guard.alone(run)) return { state: 'queued', step };
      const awake = awakeOf(runId, step, run);
      if (awake) {
        if (!awake.formal) {
          const entry = issued.get(awake.session);
          if (!entry?.pending) await options.mailbox?.resume(awake.session, 'ordinary');
        }
        return { state: 'awake', session: awake.session, step };
      }
      notSkipped(run, step);
      const ctx = stepContext(run, step);
      let id: string | undefined;
      let dispatch: Issued | undefined;
      let model = modelOf(run, step);
      const abandoned = () => stopped() || guard.get(runId).status !== 'active' || guard.alone(guard.get(runId));
      const cleanup = async () => {
        if (id) {
          if (issued.has(id)) await close(id);
          await markWokenStopped(runId, step, id);
        } else dispatch?.revoke();
      };
      try {
        const previous = guard.previousSession(runId, step);
        let resumed = false;
        let text = '';
        if (previous) {
          const harness = options.sessionHarness?.(previous) ?? parts.candidate(run, step).harness;
          const prep = parts.prepare(ctx.spec.access, harness, run);
          const d = dispatchOf(runId, step);
          const profile = profileFor(run, ctx, step, d, prep, 0);
          try {
            id = (await sessions.resume(p, { id: previous, profile }, signal)).id;
            d.bind?.(id);
            dispatch = d;
            resumed = true;
          } catch (error) {
            d.revoke();
            if (signal?.aborted) throw error;
          }
        }
        if (resumed) model = recordedModel(runId, run, step, previous!);
        if (!resumed) {
          model = modelOf(run, step);
          const candidate = parts.candidate(run, step);
          const prep = parts.prepare(ctx.spec.access, candidate.harness, run);
          const d = dispatchOf(runId, step);
          const profile = profileFor(run, ctx, step, d, prep, 0);
          text = await stepText(run, ctx, { round: 0, ruleText: prep.ruleText, wakeFrom: from, language: d.language });
          try {
            id = (await sessions.start(p, { ...candidate, profile, cwd: ctx.cwd }, signal)).id;
            d.bind?.(id);
            dispatch = d;
          } catch (error) { d.revoke(); throw error; }
        }
        const sessionId = id!;
        const entry: Entry = { runId, step, dispatch: dispatch!, notes: new Set(), ...(resumed ? {} : { pending: text }) };
        issued.set(sessionId, entry);
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        await options.mailbox?.hold?.(sessionId);
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        try { await guard.setWoken(runId, step, { session: sessionId, ...(model && { model }), live: true }); }
        catch { await cleanup(); return { state: 'queued', step }; }
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        if (resumed) {
          await options.mailbox?.resume(sessionId, 'ordinary');
        } else {
          await deliverOrWait(entry, p, { id: sessionId, text }, signal, async () => {
            entry.pending = undefined;
            await options.mailbox?.resume(sessionId, 'ordinary');
          });
        }
        if (abandoned() || !issued.has(sessionId)) return { state: 'queued', step };
        return { state: 'started', session: sessionId, step };
      } catch (error) {
        await cleanup();
        if (signal?.aborted) throw error;
        const cur = guard.get(runId);
        if (stopped() || cur.status !== 'active' || guard.alone(cur)) return { state: 'queued', step };
        options.memberFailed?.({ wi: runId, step, ...(id && { session: id }), ...(model && { model }), reason: errorText(error) });
        throw error;
      }
    });
  }
  const undelivered = (session: string) => issued.get(session)?.stopBrief !== undefined;
  const dispatched = (session: string) => issued.has(session) && !stopping.has(session) && (guard.view(session)?.round ?? 0) > 0;
  return { undelivered, dispatched, step, stop, ended, close, release, acquireSlot, takeBrief, wake, withSteps, notSkipped, runAction };
}
