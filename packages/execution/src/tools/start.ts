import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitStderr, runGit } from '../taskrepo/index.ts';
import { agyStepRefusal, cleanupDispatch, conciseRule, STEP_WORKSPACE_RULES_ENV, type Dispatch, type Harness, type Start, type StepAccess } from '@polyforge/session/service';
import { harnessFacts, modelRef, readCandidate, type LaneHeader, type LanePin, type LaneStep } from '@polyforge/contract';
import type { FrozenSettings } from '@polyforge/workspace';
import type { Mailbox, MailDispatch, MailPrincipal, Project as MailScope } from '@polyforge/messaging';
import type { workflow } from '@polyforge/workflow';
import { asPfError, errorText, write } from '@polyforge/kernel';
import { memberSteps, returnedToDraft, type Guard, type Run } from '../guard/index.ts';
import { CapsuleJSON } from '../gitops/layout.ts';
import { EventTaskWIPNotApplied } from '../gitops/index.ts';
import { frozenLane, type Repo, type Snapshot } from './snapshot.ts';
import { candidatePicksOf } from '../butler.ts';
import type { ToolInputs, ToolOptions, ToolPrincipal } from './index.ts';

export type ProjectSettings = FrozenSettings;
export type Claim = {
  project: string; lane: string; slug?: string; pin?: LanePin; settings: ProjectSettings; seq?: number; content?: string; goal?: string;
  repos: { name: string; source: string; target: string; branch?: string; adopt?: string; wip?: string }[];
};
type Issued = Pick<Dispatch, 'env' | 'stepAgent' | 'commandPath' | 'stationPath'> & {
  language?: string; revoke(): void; bind?(session: string): void;
};
export type MemberFailure = { wi: string; step: string; session?: string; model?: string; reason: string };
export type WakeInput = { wi: string; step: string; from: string; signal?: AbortSignal };
export type WakeResult = { state: 'awake' | 'started' | 'queued'; step: string; session?: string };
export type StartOptions = {
  claim?(wi: string, signal?: AbortSignal): Promise<Claim>;
  snapshot?: ReturnType<typeof workflow>['lanes']['snapshot'];
  pin?(wi: string, pin: LanePin): Promise<void>;
  sessions?: {
    start(p: ToolPrincipal, input: Start & { profile: Dispatch }, signal?: AbortSignal): Promise<{ id: string }>;
    resume(p: ToolPrincipal, input: { id: string; profile: Dispatch }, signal?: AbortSignal): Promise<{ id: string }>;
    deliver(p: ToolPrincipal, input: { id: string; text: string; dispatch?: string }, signal?: AbortSignal): Promise<unknown>;
    stop(p: ToolPrincipal, input: { id: string }): void | Promise<void>;
    onAvailable?(id: string, source: 'user' | 'agent', listener: () => void, internal?: boolean, steer?: boolean): () => void;
    promote?(id: string): void;
  };
  mailbox?: {
    hold?(id: string): Promise<unknown> | void;
    resume(id: string, kind?: 'formal' | 'ordinary', onBoundary?: () => void, preface?: string): Promise<unknown>;
    expireDispatch?(id: string, reason?: string, dispatch?: MailDispatch, opts?: { retainFormal?: boolean }): Promise<unknown> | void;
    for(principal: MailPrincipal, scope: MailScope): Mailbox;
  };
  /** Runtime failures of a woken member (no startable model, crash, timeout); wired to the member.failed event. */
  memberFailed?(failure: MemberFailure): void;
  dispatch?(wi: string, step: string, round: number, hub: NonNullable<LaneStep['hub']>): Issued;
  candidate?(name: string | undefined, run: Run, step: string): Pick<Start, 'requested' | 'harness'>;
  workspaceOf?(project: string): string | undefined;
  sessionHarness?(id: string): Harness | undefined;
  log?(line: string): void;
  bindTicket?(project: string, wi: string, binding: { cwd?: string; context?: string; candidate?: string }): void;
  resolveTicketProject?(wi: string): Promise<string | undefined> | string | undefined;
  ticketStartFailed?(input: { project?: string; wi: string; error: string; code?: string }): void;
};

type WorkspaceRules = { readonly path: string; readonly content: string };
const maxWorkspaceRulesBytes = 256 * 1024;

/** Reads the mapped workspace AGENTS.md: absent or blank rules are skipped; read failures and oversize files are visible errors. */
function workspaceRules(options: StartOptions, project: string): WorkspaceRules | undefined {
  const workspace = options.workspaceOf?.(project);
  if (!workspace) return undefined;
  const path = join(workspace, 'AGENTS.md');
  let info;
  try { info = statSync(path); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new Error(`Cannot read workspace rules ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!info.isFile()) throw new Error(`Workspace rules ${path} is not a regular file`);
  if (info.size > maxWorkspaceRulesBytes) throw new Error(`Workspace rules ${path} exceeds ${maxWorkspaceRulesBytes} bytes`);
  if (info.size === 0) return undefined;
  let content: string;
  try { content = readFileSync(path, 'utf8'); } catch (error) {
    throw new Error(`Cannot read workspace rules ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (!content.trim()) return undefined;
  return { path, content };
}
function candidateSpec(harness?: string, model?: string, effort?: string): string | undefined {
  const any = harness !== undefined || model !== undefined || effort !== undefined;
  if (!any) return;
  if (!harness) throw new Error('Invalid model candidate: expected --harness with --model');
  if (!model) throw new Error('Invalid model candidate: expected --model');
  return `${harness}:${model}${effort ? `:${effort}` : ''}`;
}
function stepCandidate(options: StartOptions, run: Run, step: string, explicit?: string): Pick<Start, 'harness' | 'requested'> {
  const project: ProjectSettings = run.settings;
  const name = explicit ?? (project.step?.[step]?.models ?? project.models)?.[0];
  if (name === undefined) return options.candidate?.(name, run, step) ?? { harness: 'pi' };
  if (typeof name !== 'string') throw new Error('Expected a model candidate');
  const candidate = readCandidate(name);
  if (!candidate.ok) throw new Error(`Invalid model candidate: ${candidate.refusal}`);
  const picks = candidatePicksOf(candidate);
  if (picks === undefined || !modelRef(picks.requested.model)) throw new Error('Invalid session model candidate');
  if (options.candidate) return options.candidate(name, run, step);
  if (harnessFacts[candidate.harness].model.requiresProvider && picks.requested.model.provider === undefined) {
    throw new Error(`${harnessFacts[candidate.harness].displayName} candidate requires provider/model`);
  }
  return picks;
}

function sessionAccess(access: LaneStep['access']): StepAccess | undefined {
  if (!access) return;
  const { files, network, deny } = access;
  if (files !== undefined && files !== 'read-only' && files !== 'workspace' && files !== 'any') throw new Error('Invalid access.files');
  if (network !== undefined && network !== 'open' && network !== 'off') throw new Error('Invalid access.network');
  type Action = NonNullable<StepAccess['deny']>[number];
  if (deny && !deny.every((a): a is Action => ['push', 'install', 'destructive'].includes(a) || a.startsWith('cmd:'))) throw new Error('Invalid access.deny');
  return { files, network, deny };
}

type Checkout = Awaited<ReturnType<Guard['checkout']>>;
async function materialize(root: string, wi: string, claim: Claim, header: LaneHeader, checkout: Checkout, signal?: AbortSignal) {
  const repos: Repo[] = [];
  const git = (cwd: string, ...args: string[]) => runGit(cwd, { signal, error: gitStderr, trim: true }, ...args);
  for (const repo of claim.repos) {
    const { source, name } = repo;
    const frozen = checkout?.run && frozenLane(checkout.run.lane).repos.find(r => r.name === name);
    const { branch = `pf/${wi}`, target } = frozen ?? repo;
    if (!name || name.includes('/') || name === '..' || name === '.') throw new Error('Invalid repository name');
    const dir = join(root, 'repos', name);
    if (!existsSync(join(dir, '.git'))) await git(root, 'clone', '--no-hardlinks', '--', source, dir);
    const base = frozen?.base ?? await git(dir, 'rev-parse', `refs/remotes/origin/${target}`);
    const { adopt, wip } = checkout?.run ? await checkout.restore(dir, name) : repo;
    if (!await git(dir, 'branch', '--list', branch)) {
      const remote = `refs/remotes/origin/${branch}`;
      const revision = adopt || (await git(dir, 'branch', '-r', '--list', `origin/${branch}`) ? remote : base);
      await git(dir, 'switch', '--no-track', '-c', branch, revision);
    } else await git(dir, 'switch', branch);
    if (wip) {
      const parent = await git(dir, 'rev-parse', `${wip}^`);
      if (parent === await git(dir, 'rev-parse', 'HEAD')) await git(dir, 'restore', '--source', wip, '--worktree', '--', '.');
      else if (checkout?.run) checkout.warn(EventTaskWIPNotApplied, { repo: name, parent });
      else throw new Error(`WIP parent differs in ${name}`);
    }
    repos.push({ name, dir, branch, target, base });
  }
  const childrenBranch = header.branch?.replaceAll('{seq}', String(claim.seq ?? wi.split('#').at(-1)));
  return { repos, childrenBranch };
}

export function lifecycle(options: ToolOptions, cleanup: (session: string) => void) {
  const { root, hub, guard, sessions } = options;
  type Entry = { wi: string; step: string; dispatch: Issued; member?: boolean; pending?: string; stopBrief?: () => void; brief?: { text: string; dispatch: string } };
  const issued = new Map<string, Entry>();
  const stepTails = new Map<string, Promise<unknown>>();
  const stopEpoch = new Map<string, number>();
  guard.onExpire(id => options.mailbox?.expireDispatch?.(id));
  function stepQueue<T>(wi: string, step: string, fn: () => Promise<T>): Promise<T> {
    const key = `${wi}\0${step}`;
    const previous = stepTails.get(key) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(fn);
    stepTails.set(key, next);
    return next.finally(() => { if (stepTails.get(key) === next) stepTails.delete(key); });
  }
  async function withSteps<T>(wi: string, fn: () => Promise<T>): Promise<T> {
    const steps = memberSteps(frozenLane(guard.get(wi).lane).header).sort();
    const run = (index: number): Promise<T> => index >= steps.length ? fn() : stepQueue(wi, steps[index], () => run(index + 1));
    return run(0);
  }
  function takeBrief(id: string, key: string) {
    const entry = issued.get(id);
    if (entry?.brief?.dispatch !== key) return;
    const brief = entry.brief;
    entry.brief = undefined;
    return brief;
  }
  const jobs = new Map<string, Promise<Run & { lane: Snapshot }>>();
  const key = (wi: string) => `${hub}/${wi}`;
  const release = (wi: string) => guard.slots.release('job', key(wi));
  const slotWaits = new Map<string, Promise<void>>();
  function acquireSlot(wi: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let wait = slotWaits.get(wi);
    if (!wait) {
      const next = guard.slots.acquire('job', key(wi)).finally(() => { if (slotWaits.get(wi) === next) slotWaits.delete(wi); });
      slotWaits.set(wi, next);
      wait = next;
    }
    if (!signal) return wait;
    return new Promise<void>((resolve, reject) => {
      const abort = () => reject(signal.reason ?? new Error('Aborted'));
      signal.addEventListener('abort', abort, { once: true });
      wait!.then(() => { signal.removeEventListener('abort', abort); resolve(); },
        error => { signal.removeEventListener('abort', abort); reject(error); });
    });
  }
  function freezeText(dir: string, claim: Claim) {
    write(join(dir, 'work-item.md'), Buffer.from(claim.content ?? ''), 0o644);
    write(join(dir, 'work-item.goal'), Buffer.from(claim.goal ?? ''), 0o644);
  }
  // Keep the intent outside the published capsule. A new holder must never replay the prior session's close.
  const intent = (wi: string) => join(root, '.reclaim', wi);
  const pending = (run: Run) => existsSync(intent(run.wi)) && readFileSync(intent(run.wi), 'utf8') === String(run.round);
  async function reacquire(run: Run, signal?: AbortSignal) {
    const { wi } = run;
    if (!options.claim || !options.pin) throw new Error('Claim service unavailable');
    const claim = await options.claim(wi, signal);
    await options.pin(wi, frozenLane(run.lane).lane_pin);
    freezeText(join(root, wi), claim);
    return claim.settings;
  }
  guard.onReclaim(async run => pending(run) ? reacquire(run) : undefined);
  async function claimRun(wi: string, signal?: AbortSignal) {
    if (!wi || wi === '.' || wi === '..' || wi.includes('/')) throw new Error('Invalid work item');
    const open = guard.list().find(r => r.wi === wi);
    if (open && open.status !== 'active' && !returnedToDraft(open)) return open as Run & { lane: Snapshot };
    await acquireSlot(wi, signal);
    if (open && returnedToDraft(open)) {
      try {
        return await guard.reclaim(wi, async run => {
          if (!pending(run)) {
            if (!await options.canReclaim?.(wi)) throw new Error('Replan requires a ready ticket');
            write(intent(wi), Buffer.from(String(run.round)), 0o600);
          }
          return reacquire(run, signal);
        }) as Run & { lane: Snapshot };
      } catch (error) { release(wi); throw error; }
    }
    if (open) return open as Run & { lane: Snapshot };
    try {
      if (!options.claim || !options.snapshot || !options.pin) throw new Error('Claim service unavailable');
      const dir = join(root, wi);
      mkdirSync(join(dir, 'artifacts'), { recursive: true });
      const file = join(dir, 'claim.json');
      let frozen: { lane: Snapshot; settings: ProjectSettings };
      if (existsSync(file)) {
        frozen = JSON.parse(readFileSync(file, 'utf8'));
        await options.pin(wi, frozen.lane.lane_pin);
      } else {
        const claim = await options.claim(wi, signal);
        const { header, pin } = await options.snapshot(claim.lane, join(dir, 'lane'), claim.pin);
        const checkout = await guard.checkout(wi, signal);
        try {
          const previous = checkout?.run && frozenLane(checkout.run.lane);
          if (previous) {
            await options.pin(wi, previous.lane_pin);
            for (const { name } of previous.repos) {
              if (!claim.repos.some(r => r.name === name)) throw new Error(`Missing claimed repository: ${name}`);
            }
          }
          const scene = await materialize(dir, wi, claim, header, checkout, signal);
          const context = previous ?? await options.stepServices?.prepare?.(wi, scene.childrenBranch, claim.settings.memory_policy);
          const replan = checkout?.run && returnedToDraft(checkout.run);
          const settings = replan ? claim.settings : checkout?.run?.settings ?? claim.settings;
          frozen = { lane: { project: claim.project, header, lane_pin: pin, ...context, ...scene }, settings };
          if (replan) write(intent(wi), Buffer.from(String(checkout!.run!.round)), 0o600);
          await checkout?.install();
          if (!previous || replan) freezeText(dir, claim);
          if (!previous) writeFileSync(join(dir, CapsuleJSON), JSON.stringify({ work_item_id: wi, project: claim.project,
            bundle_name: claim.lane, created_at: new Date().toISOString(), repos: Object.fromEntries(scene.repos.map(r => [r.name, r.base])) }));
          writeFileSync(file + '.tmp', JSON.stringify(frozen), { flush: true });
          renameSync(file + '.tmp', file);
          if (!previous) await options.pin(wi, pin);
        } finally { await checkout?.cleanup(); }
      }
      return await guard.open(wi, frozen.lane, frozen.settings) as Run & { lane: Snapshot };
    } catch (err) { release(wi); throw err; }
  }
  function start({ wi }: ToolInputs['/run/start'], _: ToolPrincipal, signal?: AbortSignal) {
    const pending = jobs.get(wi) ?? claimRun(wi, signal).finally(() => jobs.delete(wi));
    jobs.set(wi, pending);
    return pending;
  }
  async function close(session: string, cause?: string) {
    cleanup(session);
    const entry = issued.get(session);
    const waking = entry?.member === true && (guard.view(session)?.round ?? 0) === 0;
    issued.delete(session);
    entry?.stopBrief?.();
    entry?.dispatch.revoke();
    try { await sessions?.stop({ kind: 'user' }, { id: session }); }
    finally {
      if (!waking) await options.mailbox?.expireDispatch?.(session, 'dispatch-ended', undefined, { retainFormal: cause === 'station_restart' });
      if (entry) await cleanupDispatch(entry.wi, entry.dispatch.env);
    }
  }
  async function markWokenStopped(wi: string, step: string, session: string) {
    const woken = guard.members(wi).woken[step];
    if (woken?.session !== session || !woken.live) return;
    try {
      await guard.setWoken(wi, step, { session, seq: woken.seq, at: woken.at, ...(woken.model !== undefined && { model: woken.model }), live: false });
    } catch { /* the ticket may already be closed */ }
  }
  async function ended(session: string, cause?: string) {
    const view = guard.view(session);
    const entry = issued.get(session);
    const wi = view?.wi ?? entry?.wi;
    const step = view?.step ?? entry?.step;
    if (!wi || !step) return;
    await stepQueue(wi, step, async () => {
      const current = guard.get(wi);
      const located = guard.view(session);
      if (current.session === session) {
        await close(session, cause);
        if (guard.get(wi).session === session) await guard.apply(wi, { kind: 'step.ended', session, cause });
        return;
      }
      const woken = located?.round === 0 ? guard.members(wi).woken[located.step] : undefined;
      const live = woken?.session === session && woken.live;
      await close(session, cause);
      if (!live) return;
      const model = woken?.model;
      await markWokenStopped(wi, located!.step, session);
      if (cause && cause !== 'ended_without_result' && cause !== 'stopped' && cause !== 'aborted') {
        options.memberFailed?.({ wi, step: located!.step, session, ...(model && { model }), reason: cause });
      }
    });
  }
  async function stop({ wi }: ToolInputs['/run/stop']) {
    const { session } = guard.get(wi);
    stopEpoch.set(wi, (stopEpoch.get(wi) ?? 0) + 1);
    if (session) {
      await close(session, 'stopped');
      if (guard.get(wi).session === session) await guard.apply(wi, { kind: 'step.ended', session, cause: 'stopped' });
    }
    await guard.stopAll(wi, 'stopped');
    return guard.get(wi);
  }
  async function step(input: Extract<ToolInputs['/agent/start'], { role: 'step' }>, p: ToolPrincipal, signal?: AbortSignal) {
    if (!sessions || !options.dispatch) throw new Error('Step session service unavailable');
    await acquireSlot(input.wi, signal);
    return stepQueue(input.wi, input.step, () => runStep(input, p, signal));
  }
  function modelOf(run: Run, step: string) {
    const settings = (run.settings as ProjectSettings).step?.[step];
    return (settings?.models ?? (run.settings as ProjectSettings).models)?.[0];
  }
  function recordedModel(wi: string, run: Run, step: string, previous?: string, explicit?: string) {
    if (!previous) return explicit ?? modelOf(run, step);
    const woken = guard.members(wi).woken[step];
    if (woken?.session === previous && woken.model !== undefined) return woken.model;
    const last = guard.ledger(wi).map(e => e.change).findLast(c => c.kind === 'step.started' && c.step === step);
    return last?.kind === 'step.started' ? last.model : modelOf(run, step);
  }
  function stepContext(run: Run, step: string) {
    const { header } = frozenLane(run.lane);
    const spec = header.steps.find(s => s.id === step);
    if (!spec?.brief || !['session', 'tool:sync'].includes(spec.run)) throw new Error(`Unknown session step: ${step}`);
    const cwd = join(root, run.wi), lane = join(cwd, 'lane');
    const settings = (run.settings as ProjectSettings).step?.[step];
    const params = Object.entries({ ...header.params, ...settings?.params }).map(([k, v]) => [`PF_PARAM_${k.toUpperCase()}`, v]);
    return { header, spec, cwd, lane, settings, params };
  }
  function prepareHarness(spec: NonNullable<ReturnType<typeof stepContext>>['spec'], harness: Harness | undefined, project: string) {
    const access = sessionAccess(spec.access);
    const refusal = harness === 'antigravity' ? agyStepRefusal(access) : undefined;
    if (refusal) throw new Error(refusal);
    const rules = workspaceRules(options, project);
    const ruleText = (harness === 'claude' || harness === 'antigravity') && rules
      ? `# Workspace rules (${rules.path})\n\n${rules.content}` : undefined;
    return { access, rules, ruleText };
  }
  function profileFor(run: Run, ctx: ReturnType<typeof stepContext>, step: string, dispatch: Issued,
    harness: Harness | undefined, prep: ReturnType<typeof prepareHarness>, round: number, onStartupExit?: (cause: string) => void) {
    const { commandPath, stationPath, stepAgent } = dispatch;
    const profile: Dispatch = { kind: 'step', access: prep.access, capsuleDir: ctx.cwd, commandPath, stationPath, stepAgent, env: {
      ...dispatch.env, ...(harness === 'pi' && prep.rules ? { [STEP_WORKSPACE_RULES_ENV]: prep.rules.path } : {}),
      PF_WI_ID: run.wi, PF_CAPSULE: ctx.cwd, PF_LANE_DIR: ctx.lane, PF_STEP: step,
      PF_ROUND: String(round), ...Object.fromEntries(ctx.params),
    } };
    if (onStartupExit) profile.onStartupExit = onStartupExit;
    return profile;
  }
  function addressBook(wi: string): string {
    const run = guard.get(wi);
    const members = guard.members(wi);
    const header = frozenLane(run.lane).header;
    const rows = memberSteps(header).map(step => {
      const spec = header.steps.find(s => s.id === step)!;
      let duty = step;
      if (spec.brief) {
        try {
          const line = readFileSync(join(root, wi, 'lane', spec.brief), 'utf8').split(/\r?\n/).find(l => l.trim());
          if (line && /^#\s+/.test(line.trim())) duty = line.trim().replace(/^#\s+/, '').trim() || step;
        } catch { /* missing brief keeps the step id */ }
      }
      return `| ${step} | agent:${members.agents[step]}@localhost | ${duty.replace(/\|/g, '\\|')} |`;
    });
    if (members.butler) rows.push(`| butler | agent:${members.butler}@localhost | 票管家 |`);
    return ['## 成员地址', '| 成员 | 地址 | 职责 |', '| --- | --- | --- |', ...rows].join('\n');
  }
  async function stepText(run: Run, ctx: ReturnType<typeof stepContext>, step: string, round: number,
    ruleText: string | undefined, context?: string, wakeFrom?: string, language?: string) {
    const read = (name: string) => readFileSync(join(ctx.lane, name), 'utf8');
    const body = [`${run.wi} · ${step}@${round}`, conciseRule(),
      '还没轮到你时：可以读、跑检查、回信、建自己的检出目录、写自己的 `artifacts/` 记录；不改被审的代码，不提交。',
      read('LANE.md'), read(ctx.spec.brief!), addressBook(run.wi),
      frozenLane(run.lane).memory, frozenLane(run.lane).childrenBranch && 'Children: runtime-state/children.json',
      await options.inject?.(run, step), ruleText, `Handoffs: ${join(ctx.cwd, 'handoff.md')}`, context].filter(Boolean).join('\n\n');
    const head = [wakeFrom && `还没正式轮到你，是 ${wakeFrom} 的消息叫醒了你。`,
      language && (language === 'zh' ? 'Language: Simplified Chinese (zh-CN).' : 'Language: English.')].filter(Boolean).join('\n\n');
    return head ? `${head}\n\n${body}` : body;
  }
  const deferred = (result: unknown) => result !== null && typeof result === 'object' &&
    (result as { accepted?: unknown }).accepted === false && (result as { deferred?: unknown }).deferred === true;
  const transient = (error: unknown) => /session-busy|steer|not ready|turn-|lifecycle|closing|compact|self-started/i.test(
    `${error instanceof Error ? error.message : String(error)} ${(error as { detail?: string }).detail ?? ''} ${(error as { extra?: { text?: string } }).extra?.text ?? ''}`);
  async function deliverOrWait(entry: Entry, p: ToolPrincipal, payload: { id: string; text: string; dispatch?: string },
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
  function awakeOf(wi: string, step: string, run: Run) {
    if (run.status !== 'active') return undefined;
    if (run.awaiting === 'session' && run.session && run.step === step && issued.has(run.session)) {
      return { session: run.session, step, formal: true };
    }
    const woken = guard.members(wi).woken[step];
    if (woken?.live && issued.has(woken.session) && guard.view(woken.session)?.round === 0) {
      return { session: woken.session, step, formal: false, ...(woken.model !== undefined && { model: woken.model }) };
    }
    return undefined;
  }
  async function promote(wi: string, step: string, session: string, model: string | undefined, context: string | undefined,
    p: ToolPrincipal, signal?: AbortSignal) {
    const run = guard.get(wi);
    if (run.awaiting !== 'butler') throw new Error('Run is busy');
    const view = guard.view(session);
    if (!view || view.wi !== wi || view.step !== step || view.round !== 0) throw new Error('Not the current session');
    const selected = model ?? modelOf(run, step);
    const active = await guard.apply(wi, { kind: 'step.started', step, session, ...(selected && { model: selected }) }, run, () => {
      const woken = guard.members(wi).woken[step];
      if (woken?.session !== session || !woken.live) throw new Error('Not the current session');
    });
    const entry = issued.get(session);
    if (!entry) return { session, step, round: active.round };
    entry.member = false;
    entry.stopBrief?.();
    entry.stopBrief = undefined;
    const pending = entry.pending;
    entry.pending = undefined;
    sessions?.promote?.(session);
    const notice = `正式轮次 ${active.round}，当前步骤 ${step}${context ? `；管家附言：${context}` : ''}。`;
    const text = pending ? `${notice}\n\n${pending}` : notice;
    try {
      await deliverOrWait(entry, p, { id: session, text }, signal, async () => {
        if (pending !== undefined) await options.mailbox?.resume(session, 'ordinary');
      });
    } catch (error) {
      await close(session, 'delivery failed');
      if (guard.get(wi).session === session) await guard.apply(wi, { kind: 'step.ended', session, cause: 'delivery failed' });
      throw error;
    }
    return { session, step, round: active.round };
  }
  async function runStep(input: Extract<ToolInputs['/agent/start'], { role: 'step' }>, p: ToolPrincipal, signal?: AbortSignal) {
    const { wi, step, resume, context, harness, model, effort } = input;
    const dispatchOf = options.dispatch;
    if (!sessions || !dispatchOf) throw new Error('Step session service unavailable');
    let run = guard.get(wi);
    if (resume && (harness !== undefined || model !== undefined || effort !== undefined)) throw new Error('Cannot set --model on --resume');
    const explicit = candidateSpec(harness, model, effort);
    const awake = awakeOf(wi, step, run);
    if (awake) {
      if (awake.formal) return { session: awake.session, step, round: run.round };
      if (!explicit) return promote(wi, step, awake.session, awake.model, context, p, signal);
      await close(awake.session);
      await markWokenStopped(wi, step, awake.session);
      run = guard.get(wi);
    }
    if (run.awaiting !== 'butler') throw new Error('Run is busy');
    const ctx = stepContext(run, step);
    const previous = resume ? guard.previousSession(wi, step) : undefined;
    const resumed = Boolean(resume && previous);
    const candidate = resumed ? undefined : stepCandidate(options, run, step, explicit);
    const selectedHarness = resumed ? (options.sessionHarness?.(previous!) ?? stepCandidate(options, run, step).harness) : candidate!.harness;
    const prep = prepareHarness(ctx.spec, selectedHarness, run.lane.project);
    const selected = recordedModel(wi, run, step, resumed ? previous : undefined, explicit);
    let dispatch: Issued | undefined;
    let id: string | undefined;
    let startupExit: string | undefined;
    try {
      const round = run.round + 1;
      dispatch = dispatchOf(wi, step, round, ctx.spec.hub ?? { verbs: [] });
      const profile = profileFor(run, ctx, step, dispatch, selectedHarness, prep, round, resumed ? cause => { startupExit = cause; } : undefined);
      const text = await stepText(run, ctx, step, round, prep.ruleText, context, undefined, resumed ? undefined : dispatch.language);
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
      const entry: Entry = { wi, step, dispatch };
      issued.set(id, entry);
      await options.mailbox?.hold?.(id);
      const active = await guard.apply(wi, { kind: 'step.started', step, session: id, ...(selected && { model: selected }) }, run);
      if (startupExit) throw failure;
      const sessionId = id;
      const payload = { id: sessionId, text, dispatch: `${hub}/${wi}/${step}/${active.round}/${sessionId}` };
      let atBoundary = false;
      if (resumed) await options.mailbox?.resume(sessionId, 'formal', () => {
        atBoundary = true;
        entry.brief = payload;
      });
      if (atBoundary) await options.mailbox?.resume(sessionId);
      else await deliverOrWait(entry, p, payload, signal, () => options.mailbox?.resume(sessionId));
      return { session: sessionId, step, round: active.round };
    } catch (error) {
      if (id && guard.get(wi).session === id) {
        await close(id, startupExit ?? 'delivery failed');
        if (guard.get(wi).session === id) await guard.apply(wi, { kind: 'step.ended', session: id, cause: startupExit ?? 'delivery failed' });
      } else if (id) await close(id);
      else dispatch?.revoke();
      throw error;
    }
  }
  async function wake(input: WakeInput, p: ToolPrincipal = { kind: 'user' }): Promise<WakeResult> {
    const { wi, step, from, signal } = input;
    const dispatchOf = options.dispatch;
    if (!sessions || !dispatchOf) throw new Error('Step session service unavailable');
    const epoch = stopEpoch.get(wi) ?? 0;
    const initial = guard.get(wi);
    if (initial.status !== 'active' || initial.tool) return { state: 'queued', step };
    try { await acquireSlot(wi, signal); }
    catch (error) {
      if (signal?.aborted) throw error;
      const cur = guard.get(wi);
      if (cur.status !== 'active' || cur.tool) return { state: 'queued', step };
      throw error;
    }
    return stepQueue(wi, step, async () => {
      const run = guard.get(wi);
      if ((stopEpoch.get(wi) ?? 0) !== epoch || run.status !== 'active' || run.tool) return { state: 'queued', step };
      const awake = awakeOf(wi, step, run);
      if (awake) {
        if (!awake.formal) {
          const entry = issued.get(awake.session);
          if (!entry?.pending) await options.mailbox?.resume(awake.session, 'ordinary', undefined, '还没轮到你');
        }
        return { state: 'awake', session: awake.session, step };
      }
      const ctx = stepContext(run, step);
      let id: string | undefined;
      let dispatch: Issued | undefined;
      let model = modelOf(run, step);
      const abandoned = () => (stopEpoch.get(wi) ?? 0) !== epoch || guard.get(wi).status !== 'active' || !!guard.get(wi).tool;
      const cleanup = async () => {
        if (id) {
          if (issued.has(id)) await close(id);
          await markWokenStopped(wi, step, id);
        } else dispatch?.revoke();
      };
      try {
        const previous = guard.previousSession(wi, step);
        let resumed = false;
        let text = '';
        if (previous) {
          const harness = options.sessionHarness?.(previous) ?? stepCandidate(options, run, step).harness;
          const prep = prepareHarness(ctx.spec, harness, run.lane.project);
          const d = dispatchOf(wi, step, 0, ctx.spec.hub ?? { verbs: [] });
          const profile = profileFor(run, ctx, step, d, harness, prep, 0);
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
        if (resumed) model = recordedModel(wi, run, step, previous!);
        if (!resumed) {
          model = modelOf(run, step);
          const candidate = stepCandidate(options, run, step);
          const prep = prepareHarness(ctx.spec, candidate.harness, run.lane.project);
          const d = dispatchOf(wi, step, 0, ctx.spec.hub ?? { verbs: [] });
          const profile = profileFor(run, ctx, step, d, candidate.harness, prep, 0);
          text = await stepText(run, ctx, step, 0, prep.ruleText, undefined, from, d.language);
          try {
            id = (await sessions.start(p, { ...candidate, profile, cwd: ctx.cwd }, signal)).id;
            d.bind?.(id);
            dispatch = d;
          } catch (error) { d.revoke(); throw error; }
        }
        const sessionId = id!;
        const entry: Entry = { wi, step, dispatch: dispatch!, member: true, ...(resumed ? {} : { pending: text }) };
        issued.set(sessionId, entry);
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        await options.mailbox?.hold?.(sessionId);
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        try { await guard.setWoken(wi, step, { session: sessionId, ...(model && { model }), live: true }); }
        catch { await cleanup(); return { state: 'queued', step }; }
        if (abandoned()) { await cleanup(); return { state: 'queued', step }; }
        if (resumed) {
          await options.mailbox?.resume(sessionId, 'ordinary', undefined, '还没轮到你');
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
        const cur = guard.get(wi);
        if ((stopEpoch.get(wi) ?? 0) !== epoch || cur.status !== 'active' || cur.tool) return { state: 'queued', step };
        options.memberFailed?.({ wi, step, ...(id && { session: id }), ...(model && { model }), reason: errorText(error) });
        throw error;
      }
    });
  }
  function ticketCandidate(harness?: string, model?: string, effort?: string) {
    const explicit = candidateSpec(harness, model, effort);
    if (!explicit) return undefined;
    const candidate = readCandidate(explicit);
    if (!candidate.ok) throw new Error(`Invalid model candidate: ${candidate.refusal}`);
    const picks = candidatePicksOf(candidate);
    if (picks === undefined || !modelRef(picks.requested.model)) throw new Error('Invalid session model candidate');
    if (harnessFacts[candidate.harness].model.requiresProvider && picks.requested.model.provider === undefined) {
      throw new Error(`${harnessFacts[candidate.harness].displayName} candidate requires provider/model`);
    }
    return explicit;
  }
  async function ticketButlerRole(input: Extract<ToolInputs['/agent/start'], { role: 'ticket-butler' }>, p: ToolPrincipal, signal?: AbortSignal) {
    if (!input.wi.trim()) throw new Error('Expected work item');
    const candidate = ticketCandidate(input.harness, input.model, input.effort);
    if (input.cwd !== undefined && (typeof input.cwd !== 'string' || !input.cwd.trim())) throw new Error('Expected --cwd path');
    const project = input.project ?? await Promise.resolve(options.resolveTicketProject?.(input.wi)).catch(() => undefined);
    if (project) options.bindTicket?.(project, input.wi, {
      ...(input.cwd !== undefined && { cwd: input.cwd }),
      ...(input.context !== undefined && { context: input.context }),
      ...(candidate !== undefined && { candidate }),
    });
    void start({ wi: input.wi }, p, signal).catch(async error => {
      const text = errorText(error);
      const refusal = asPfError(error);
      const code = refusal?.code;
      let claimHeld = /CLAIM_HELD/.test(text);
      if (!claimHeld && refusal?.code === 'CORE-409' && refusal.extra?.text) {
        try { claimHeld = JSON.parse(refusal.extra.text)?.reason === 'CLAIM_HELD'; } catch { /* not the structured claim hold */ }
      }
      if (claimHeld) { options.log?.(`ticket-butler ${input.wi}: ${text}`); return; }
      const owner = project ?? await Promise.resolve(options.resolveTicketProject?.(input.wi)).catch(() => undefined);
      options.ticketStartFailed?.({ ...(owner && { project: owner }), wi: input.wi, error: text, ...(code && { code }) });
      options.log?.(`ticket-butler ${input.wi}: ${text}`);
    });
    return { state: 'queued' };
  }
  async function agent(input: ToolInputs['/agent/start'], p: ToolPrincipal, signal?: AbortSignal) {
    if (input.role === 'step') return step(input, p, signal);
    if (input.role === 'ticket-butler') return ticketButlerRole(input, p, signal);
    throw new Error('Expected --role ticket-butler|step');
  }
  return { start, agent, stop, ended, close, release, takeBrief, wake, addressBook, withSteps };
}
