import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cloneRepo, gitStderr, runGit } from '../taskrepo/index.ts';
import { agyStepRefusal, cleanupDispatch, conciseRule, programEnv, STEP_WORKSPACE_RULES_ENV, type Dispatch, type Start, type StepAccess } from '@polyforge/session/host';
import { candidatePicks, candidatePicksOf, harnessFacts, modelRef, readCandidate, type LaneHeader, type LanePin, type LaneStep } from '@polyforge/contract';
import type { FrozenSettings } from '@polyforge/workspace';
import type { Mailbox, MailPrincipal, Message, Project as MailScope } from '@polyforge/messaging';
<<<<<<< HEAD
import { checkStepActions, freezeHeader, type RunOptions, type RunParts, type steps, type workflow } from '@polyforge/workflow/host';
=======
import { freezeHeader, pinVersion, type RunOptions, type RunParts, type steps } from '@polyforge/workflow/host';
>>>>>>> polyforge/run58
import { PfError, write, writeFileAtomic } from '@polyforge/kernel';
import { capsuleDir, returnedToDraft, type Guard, type Run } from '../guard/index.ts';
import { ticketAddressBook } from '../addressbook.ts';
import { CapsuleJSON } from '../gitops/layout.ts';
import { EventTaskWIPNotApplied } from '../gitops/index.ts';
import { frozenLane, type Repo, type Snapshot } from './snapshot.ts';
import type { ToolInputs, ToolOptions, ToolPrincipal } from './index.ts';

export type { MemberFailure, WakeInput, WakeResult } from '@polyforge/workflow/host';
export type ProjectSettings = FrozenSettings;
export type Claim = {
  project: string; lane: string; slug?: string; pin?: LanePin; settings: ProjectSettings; seq?: number; content?: string; goal?: string;
  repos: { name: string; source: string; target: string; branch?: string; adopt?: string; wip?: string }[];
};
export type StartOptions = Pick<RunOptions, 'dispatch' | 'memberFailed' | 'sessionHarness' | 'waitsFor' | 'stopStarted'> & {
  claim?(wi: string, signal?: AbortSignal): Promise<Claim>;
  snapshot?(name: string, destination: string, pinned?: LanePin): Promise<{ header: LaneHeader; pin: LanePin; versionLabel?: string }>;
  pin?(wi: string, pin: LanePin): Promise<void>;
  sessions?: Omit<NonNullable<RunOptions['sessions']>, 'start' | 'resume'> & {
    start(p: ToolPrincipal, input: Start & { profile: Dispatch }, signal?: AbortSignal): Promise<{ id: string }>;
    resume(p: ToolPrincipal, input: { id: string; profile: Dispatch }, signal?: AbortSignal): Promise<{ id: string }>;
  };
  mailbox?: Omit<NonNullable<RunOptions['mailbox']>, 'ownerMessage'> & {
    for(principal: MailPrincipal, scope: MailScope): Mailbox;
    ownerMessage?(scope: MailScope, id: string): Promise<Pick<Message, 'workItem' | 'ref'> | undefined>;
  };
  candidate?(name: string | undefined, run: Run, step: string): Pick<Start, 'requested' | 'harness'>;
  workspaceOf?(project: string): string | undefined;
  log?(line: string): void;
  programs?: ProgramHost;
};
export type ProgramHost = { base: Parameters<typeof programEnv>[0]['base']; commandPath(): string; secrets(): string[]; daemonID: string };

type WorkspaceRules = { readonly path: string; readonly content: string };
const maxWorkspaceRulesBytes = 256 * 1024;

function workspaceRules(workspace: string | undefined): WorkspaceRules | undefined {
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
export function stepCandidate(options: Pick<StartOptions, 'candidate'>, run: Run, step: string, explicit?: string): Pick<Start, 'harness' | 'requested'> {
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

export function namedCandidate(name?: string): Pick<Start, 'harness' | 'requested'> {
  if (!name) return { harness: 'pi' };
  const pick = candidatePicks(name);
  if (!pick) throw new PfError('CORE-400', `Invalid candidate: ${name}`);
  return pick;
}

const startedRule = '轮到你时，可以把一块活派给子 agent：`pf agent start --agent <智能体>` 或 `--harness <Harness>`，加 `--text "<任务>"`；它们在同一个目录里做，权限不比你宽，做完把结论写信给你。都有结论了才能交接，不用查、不用轮询；不要了就 `pf agent stop <名字或地址>`。';

export function sessionStepParts(workspaceOf: (run: Run) => string | undefined): Pick<RunParts, 'prepare' | 'opening' | 'cleanup'> {
  return {
    prepare(asked, harness, run) {
      const access = sessionAccess(asked);
      const refusal = harness === 'antigravity' ? agyStepRefusal(access) : undefined;
      if (refusal) throw new Error(refusal);
      const rules = workspaceRules(workspaceOf(run));
      const ruleText = harness !== 'pi' && rules
        ? `# Workspace rules (${rules.path})\n\n${rules.content}` : undefined;
      return { access, ruleText, ...(harness === 'pi' && rules && { env: { [STEP_WORKSPACE_RULES_ENV]: rules.path } }) };
    },
    opening: () => `${conciseRule()}\n\n${startedRule}`,
    cleanup: cleanupDispatch,
  };
}

export async function programOf({ base, commandPath, secrets, daemonID }: ProgramHost, wi: string, capsuleDir: string) {
  return programEnv({ base, commandPath: commandPath(), secrets: secrets(), capsuleDir, additions: { PF_WI_ID: wi, PF_DAEMON_ID: daemonID } });
}

export function stepParts(options: ToolOptions): Pick<RunParts, 'candidate' | 'program' | 'prepare' | 'opening' | 'background' | 'cleanup'> {
  return {
    ...sessionStepParts(run => options.workspaceOf?.(run.lane.project)),
    candidate: (run, step, explicit) => stepCandidate(options, run, step, explicit),
    async program({ wi, lane }) {
      return { workspace: options.workspaceOf!(lane.project)!, env: await programOf(options.programs!, wi, capsuleDir(options.root, wi)) };
    },
    async background(run, step) {
      const { memory, childrenBranch } = frozenLane(run.lane);
      return [ticketAddressBook(options.guard, options.root, run.wi), memory, childrenBranch && 'Children: runtime-state/children.json',
        await options.inject?.(run, step)];
    },
  };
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
    await cloneRepo(join(root, 'repos'), name, source, git);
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

export function claims(options: ToolOptions, { acquireSlot, release }: Pick<ReturnType<typeof steps>, 'acquireSlot' | 'release'>) {
  const { root, hub, guard } = options;
  const jobs = new Map<string, Promise<Run & { lane: Snapshot }>>();
  const key = (wi: string) => `${hub}/${wi}`;
  function freezeText(dir: string, claim: Claim) {
    write(join(dir, 'work-item.md'), Buffer.from(claim.content ?? ''), 0o644);
    write(join(dir, 'work-item.goal'), Buffer.from(claim.goal ?? ''), 0o644);
  }
  // Outside the published capsule: a new holder must never replay the prior session's close.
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
    await (open?.status === 'active' ? acquireSlot(wi, signal) : guard.slots.acquire('job', key(wi), signal));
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
      const claimed = join(root, wi, 'claim.json');
      let frozen: { lane: Snapshot; settings: ProjectSettings };
      if (existsSync(claimed)) {
        frozen = JSON.parse(readFileSync(claimed, 'utf8'));
        await options.pin(wi, frozen.lane.lane_pin);
      } else {
        if (!guard.ledger(wi).length) rmSync(join(root, wi, 'repos'), { recursive: true, force: true });
        const claim = await options.claim(wi, signal);
        const dir = capsuleDir(root, wi), file = join(dir, 'claim.json');
        mkdirSync(join(dir, 'artifacts'), { recursive: true });
        const { header, pin, versionLabel } = await options.snapshot(claim.lane, join(root, wi, 'lane'), claim.pin);
        checkStepActions(header.steps, guard.actions());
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
          const laneVersion = previous?.lane_version ?? (versionLabel && versionLabel !== pinVersion(pin) ? versionLabel : undefined);
          frozen = {
            lane: {
              project: claim.project, header: freezeHeader(header), lane_pin: pin,
              ...(laneVersion ? { lane_version: laneVersion } : {}),
              ...context, ...scene,
            },
            settings,
          };
          if (replan) write(intent(wi), Buffer.from(String(checkout!.run!.round)), 0o600);
          await checkout?.install();
          if (!previous || replan) freezeText(dir, claim);
          if (!previous) writeFileSync(join(dir, CapsuleJSON), JSON.stringify({ work_item_id: wi, project: claim.project,
            bundle_name: claim.lane, created_at: new Date().toISOString(), repos: Object.fromEntries(scene.repos.map(r => [r.name, r.base])) }));
          writeFileAtomic(file, JSON.stringify(frozen));
          if (!previous) await options.pin(wi, pin);
        } finally { await checkout?.cleanup(); }
      }
      return await guard.open(wi, frozen.lane, frozen.settings) as Run & { lane: Snapshot };
    } catch (err) { release(wi); throw err; }
  }
  return function start({ wi }: ToolInputs['/run/start'], _: ToolPrincipal, signal?: AbortSignal) {
    const pending = jobs.get(wi) ?? claimRun(wi, signal).finally(() => jobs.delete(wi));
    jobs.set(wi, pending);
    return pending;
  };
}
