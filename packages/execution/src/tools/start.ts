import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gitStderr, runGit } from '../taskrepo/index.ts';
import { agyStepRefusal, cleanupDispatch, conciseRule, STEP_WORKSPACE_RULES_ENV, type Dispatch, type Harness, type Start, type StepAccess } from '@polyforge/session/service';
import { harnessFacts, modelRef, readCandidate, type LaneHeader, type LanePin, type LaneStep } from '@polyforge/contract';
import type { ProjectSettings as Project } from '@polyforge/settings';
import type { Mailbox, MailDispatch, MailPrincipal, Project as MailScope } from '@polyforge/messaging';
import type { workflow } from '@polyforge/workflow';
import { asPfError, errorText, write } from '@polyforge/kernel';
import { returnedToDraft, type Guard, type Run } from '../guard/index.ts';
import { CapsuleJSON } from '../gitops/layout.ts';
import { EventTaskWIPNotApplied } from '../gitops/index.ts';
import { frozenLane, type Repo, type Snapshot } from './snapshot.ts';
import { candidatePicksOf } from '../butler.ts';
import type { ToolInputs, ToolOptions, ToolPrincipal } from './index.ts';

export type ProjectSettings = Pick<Project, 'models' | 'step' | 'memory_policy'>;
export type Claim = {
  project: string; lane: string; slug?: string; pin?: LanePin; settings: ProjectSettings; seq?: number; content?: string; goal?: string;
  repos: { name: string; source: string; target: string; branch?: string; adopt?: string; wip?: string }[];
};
type Issued = Pick<Dispatch, 'env' | 'stepAgent' | 'commandPath' | 'stationPath'> & {
  language?: string; revoke(): void; bind?(session: string): void;
};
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
  };
  mailbox?: {
    hold?(id: string): Promise<unknown> | void;
    resume(id: string, kind?: 'formal' | 'ordinary', onBoundary?: () => void): Promise<unknown>;
    expireDispatch?(id: string, reason?: string, dispatch?: MailDispatch, opts?: { retainFormal?: boolean }): Promise<unknown> | void;
    for(principal: MailPrincipal, scope: MailScope): Mailbox;
  };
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
  type Entry = { wi: string; dispatch: Issued; stopBrief?: () => void; brief?: { text: string; dispatch: string } };
  const issued = new Map<string, Entry>();
  const starting = new Map<string, Promise<{ session: string; step: string; round: number }>>();
  guard.onExpire(id => options.mailbox?.expireDispatch?.(id));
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
    await guard.slots.acquire('job', key(wi), signal);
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
    issued.delete(session);
    entry?.stopBrief?.();
    entry?.dispatch.revoke();
    try { await sessions?.stop({ kind: 'user' }, { id: session }); }
    finally {
      await options.mailbox?.expireDispatch?.(session, 'dispatch-ended', undefined, { retainFormal: cause === 'station_restart' });
      if (entry) await cleanupDispatch(entry.wi, entry.dispatch.env);
    }
  }
  async function ended(session: string, cause?: string) {
    const run = guard.list().find(r => r.session === session);
    if (!run) return;
    await close(session, cause);
    if (guard.get(run.wi).session === session) await guard.apply(run.wi, { kind: 'step.ended', session, cause });
  }
  async function stop({ wi }: ToolInputs['/run/stop']) {
    const { session } = guard.get(wi);
    if (session) await ended(session, 'stopped');
    return guard.get(wi);
  }
  async function step(input: Extract<ToolInputs['/agent/start'], { role: 'step' }>, p: ToolPrincipal, signal?: AbortSignal) {
    const key = `${input.wi}\0${input.step}\0${input.resume ? 'resume' : 'start'}`;
    const running = starting.get(key);
    if (running) return running;
    const work = runStep(input, p, signal);
    starting.set(key, work);
    try { return await work; } finally { if (starting.get(key) === work) starting.delete(key); }
  }
  async function runStep(input: Extract<ToolInputs['/agent/start'], { role: 'step' }>, p: ToolPrincipal, signal?: AbortSignal) {
    const { wi, step, resume, context, harness, model, effort } = input;
    if (!sessions || !options.dispatch) throw new Error('Step session service unavailable');
    const run = guard.get(wi);
    if (!resume && run.status === 'active' && run.awaiting === 'session' && run.session && run.step === step) {
      return { session: run.session, step, round: run.round };
    }
    if (run.awaiting !== 'butler') throw new Error('Run is busy');
    const { header } = frozenLane(run.lane);
    const spec = header.steps.find(s => s.id === step);
    if (!spec?.brief || !['session', 'tool:sync'].includes(spec.run)) throw new Error(`Unknown session step: ${step}`);
    const last = guard.ledger(wi).map(e => e.change).findLast(c =>
      (c.kind === 'step.started' && c.step === step) || (c.kind === 'run.resumed' && c.settings));
    const previous = last?.kind === 'step.started' ? last.session : undefined;
    if (resume && !previous) throw new Error('No previous session');
    const cwd = join(root, wi);
    const lane = join(cwd, 'lane');
    const read = (name: string) => readFileSync(join(lane, name), 'utf8');
    if (resume && (harness !== undefined || model !== undefined || effort !== undefined)) throw new Error('Cannot set --model on --resume');
    const explicit = candidateSpec(harness, model, effort);
    const candidate = resume ? undefined : stepCandidate(options, run, step, explicit);
    const selectedHarness = resume ? options.sessionHarness?.(previous!) : candidate!.harness;
    const access = sessionAccess(spec.access);
    const accessRefusal = selectedHarness === 'antigravity' ? agyStepRefusal(access) : undefined;
    if (accessRefusal) throw new Error(accessRefusal);
    const rules = workspaceRules(options, run.lane.project);
    const ruleText = (selectedHarness === 'claude' || selectedHarness === 'antigravity') && rules
      ? `# Workspace rules (${rules.path})\n\n${rules.content}` : undefined;
    const text = [`${wi} · ${step}@${run.round + 1}`, conciseRule(), read('LANE.md'), read(spec.brief), frozenLane(run.lane).memory, frozenLane(run.lane).childrenBranch && 'Children: runtime-state/children.json', await options.inject?.(run, step), ruleText, `Handoffs: ${join(cwd, 'handoff.md')}`, context].filter(Boolean).join('\n\n');
    const settings = (run.settings as ProjectSettings).step?.[step];
    const params = Object.entries({ ...header.params, ...settings?.params }).map(([k, v]) => [`PF_PARAM_${k.toUpperCase()}`, v]);
    await guard.slots.acquire('job', key(wi), signal);
    const dispatch = options.dispatch(wi, step, run.round + 1, spec.hub ?? { verbs: [] });
    const { commandPath, stationPath, stepAgent, language } = dispatch;
    const profile: Dispatch = { kind: 'step', access, capsuleDir: cwd, commandPath, stationPath, stepAgent, env: {
      ...dispatch.env, ...(selectedHarness === 'pi' && rules ? { [STEP_WORKSPACE_RULES_ENV]: rules.path } : {}),
      PF_WI_ID: wi, PF_CAPSULE: cwd, PF_LANE_DIR: lane, PF_STEP: step,
      PF_ROUND: String(run.round + 1), ...Object.fromEntries(params),
    } };
    let startupExit: string | undefined;
    if (resume) profile.onStartupExit = cause => { startupExit = cause; };
    let id: string | undefined;
    try {
      let failure: unknown;
      if (candidate) id = (await sessions.start(p, { ...candidate, profile, cwd }, signal)).id;
      else {
        try { id = (await sessions.resume(p, { id: previous!, profile }, signal)).id; }
        catch (error) {
          if (!startupExit) throw error;
          id = previous!;
          failure = error;
        }
      }
      dispatch.bind?.(id);
      const entry: Entry = { wi, dispatch };
      issued.set(id, entry);
      await options.mailbox?.hold?.(id);
      const selected = resume && last?.kind === 'step.started' ? last.model : explicit ?? (settings?.models ?? (run.settings as ProjectSettings).models)?.[0];
      const active = await guard.apply(wi, { kind: 'step.started', step, session: id, ...(selected && { model: selected }) }, run);
      if (startupExit) throw failure;
      // A resumed conversation already has its original language instruction.
      const instruction = language === 'zh' ? 'Language: Simplified Chinese (zh-CN).' : 'Language: English.';
      const sessionId = id;
      const brief = { id: sessionId, text: resume || !language ? text : `${instruction}\n\n${text}`,
        dispatch: `${hub}/${wi}/${step}/${active.round}/${sessionId}` };
      let atBoundary = false;
      if (resume) await options.mailbox?.resume(id, 'formal', () => {
        atBoundary = true;
        entry.brief = brief;
      });
      const deferred = (result: unknown) => result !== null && typeof result === 'object' &&
        (result as { accepted?: unknown }).accepted === false && (result as { deferred?: unknown }).deferred === true;
      const transient = (error: unknown) => /session-busy|steer|not ready|turn-|lifecycle|closing|compact|self-started/i.test(
        `${error instanceof Error ? error.message : String(error)} ${(error as { detail?: string }).detail ?? ''} ${(error as { extra?: { text?: string } }).extra?.text ?? ''}`);
      const deliverBrief = async (): Promise<boolean> => {
        try {
          const result = await sessions.deliver(p, brief, signal);
          return !deferred(result);
        } catch (error) {
          if (transient(error)) return false;
          throw error;
        }
      };
      if (atBoundary || await deliverBrief()) await options.mailbox?.resume(sessionId);
      else if (sessions.onAvailable) {
        let waiting = true;
        const stop = sessions.onAvailable(sessionId, 'user', () => {
          if (!waiting) return;
          void deliverBrief().then(ok => {
            if (!ok || !waiting) return;
            waiting = false;
            stopBrief();
            const current = issued.get(sessionId);
            if (current) current.stopBrief = undefined;
            void Promise.resolve(options.mailbox?.resume(sessionId)).catch(() => {});
          }, error => {
            if (!waiting) return;
            waiting = false;
            stopBrief();
            const current = issued.get(sessionId);
            if (current) current.stopBrief = undefined;
            if (guard.get(wi).session === sessionId) void ended(sessionId, 'delivery failed').catch(() => {});
          });
        }, false, true);
        const stopBrief = () => { waiting = false; stop(); };
        const entry = issued.get(sessionId);
        if (entry) entry.stopBrief = stopBrief;
      }
      return { session: sessionId, step, round: active.round };
    } catch (error) {
      if (id && error instanceof Error && error.message === 'Stale step@round') {
        const current = guard.get(wi);
        if (current.status === 'active' && current.awaiting === 'session' && current.session && current.step === step &&
            current.round === run.round + 1) {
          if (id !== current.session) await close(id);
          return { session: current.session, step, round: current.round };
        }
      }
      if (id && guard.get(wi).session === id) await ended(id, startupExit ?? 'delivery failed');
      else if (id) await close(id);
      else dispatch.revoke();
      throw error;
    }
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
  return { start, agent, stop, ended, close, release, takeBrief };
}
