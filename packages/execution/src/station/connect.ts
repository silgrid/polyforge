import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readdirSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { candidatePicks, canonicalAgentAddress, harnessFacts, parseAddress, parseProjectSettings, settingsProblems, type Catalog, type HarnessUse, type LaneHeader, type LocalCardFacts } from '@polyforge/contract';
import { type api, type cli } from '@polyforge/contract/host';
import { topics, type Bus } from '@polyforge/events';
import { pendingwrites } from '@polyforge/hub';
import { drainRefusal, isBuiltinServer, type HubEngine, type HostServices } from '@polyforge/hub/host';
import type { PostOffice } from '@polyforge/messaging/station';
import { type TokenRegistry } from '@polyforge/identity';
import { asPfError, errorText, GoRawJSON, PfError } from '@polyforge/kernel';
import type { createMailbox, DirectoryContribution, DirectoryExecution, DirectoryMemberFile, LocalAddress, MemberMailboxPort } from '@polyforge/messaging';
import { configFile, importedProjectSettings, pendingProjectImportFiles, pendingProjectSettings, resolvePendingImport, UnmappedError, type PendingProjectSettings } from '@polyforge/settings';
import { ExecRunner, TaskStore, claudeConfigDir, reapOrphans, stepAgentDir, syncStepAgentDir, type Harness, type Sessions, type TaskSlots } from '@polyforge/session/service';
import { customWorkflowsDir, laneRegistry, workflow } from '@polyforge/workflow';
import { SessionClaims } from '@polyforge/workitem';
import { freezeSettings, isRepoClone, registeredWorkspacePaths, repoCloneDir } from '@polyforge/workspace';
import { AnalysisFace, Guard, capsuleDir, contentFactsOf, gitops, newTaskManager, placeCapsule, productionSteps, pullRequests, quarantineCapsule,
  returnedToDraft, runTools, type Members, type Run, type Slots, type Snapshot } from '../index.ts';
import { laneClaims } from './laneclaim.ts';
import { completeRun, dropRepos, wrapsUp } from './completion.ts';
import { inboxLoop } from './watch.ts';
import { revalidation } from './revalidate.ts';
import { InvalidSettings, projectDrivers } from './projects.ts';
import { openParkDoor } from '../verbs/answer.ts';
import { localRunFacts, ownerPaused, parkNote } from './card-facts.ts';
import { claimHeld, refusalReason, ticketStarts } from './starts.ts';
import { laneSessionPort } from '../workflow/lane-session.ts';

const exec = promisify(execFile);
const active = (run: Run) => run.status === 'active';
const unmapped = (project: string) => `Project ${project} is not mapped on this machine`;
const ALIGNMENT_INTERVAL_MS = 60_000;

/** The station's process inputs the engine connection reads (apps/station's EngineOptions satisfies this shape). */
export interface EngineInputs {
  /** the station's environment a step and a task inherit (D1b whitelist) */
  env: Readonly<Record<string, string | undefined>>;
  /** the owner's Pi variables a pi step and task carry (设置 › Harness › 环境变量); null = none */
  piEnv?: (() => Readonly<Record<string, string>>) | null;
  /** the clock */
  now?: () => Date;
}

/** What the station's services give one Cell's engine connection (apps/station/src/services.ts satisfies this shape). */
export interface StationWiring {
  bus: Bus;
  sessions: Sessions;
  slots: Slots;
  mailbox: ReturnType<typeof createMailbox>;
  log(line: string): void;
  sources: {
    submitted(hub: string, project: string, wi: string): unknown;
    progress(hub: string, wi: string, data: unknown): unknown;
  };
  recheckTicket(hub: string, wi: string): void;
  disabled(cwd: string): boolean;
  workspaceState?(cwd: string): 'active' | 'disabled' | 'deleted';
  available(harness: Harness, use?: HarnessUse): Promise<boolean>;
  /** The harness's reported model catalog, when its adapter can probe one (null: unavailable right now). */
  catalog?(harness: Harness, cwd: string): Promise<Catalog | null>;
  office?: Pick<PostOffice, 'attach' | 'detach' | 'faces' | 'starting' | 'receive' | 'sync'>;
  threshold(): number;
}

export { ownerPaused } from './card-facts.ts';
function fixedIdOf(value: string): string | undefined {
  const parsed = parseAddress(value);
  if (parsed?.kind === 'agent' && parsed.domain === 'localhost' && !parsed.short) return parsed.id;
  if (value.startsWith('session:')) {
    const id = value.slice('session:'.length);
    try { canonicalAgentAddress(id); return id; } catch { return undefined; }
  }
}

/** Maps fixed ticket member addresses to the mailbox that currently serves them. */
export function memberMailboxPort(options: {
  runs(): readonly Run[];
  members(wi: string): Members;
  startedStep?(wi: string, session: string): string | undefined;
  butlerSession(wi: string, project: string): string | undefined;
  logicalButler(project: string): LocalAddress;
}): MemberMailboxPort {
  const scan = (address: LocalAddress) => {
    const id = fixedIdOf(address);
    if (!id) return undefined;
    for (const run of options.runs()) {
      const members = options.members(run.wi);
      for (const [step, fixed] of Object.entries(members.agents)) {
        if (fixed !== id) continue;
        const session = run.step === step && run.session ? run.session : members.woken[step]?.session;
        return { kind: 'step' as const, wi: run.wi, session: session ? `session:${session}` as LocalAddress : undefined };
      }
      if (members.butler === id) {
        if (run.status === 'done' || run.status === 'fail') return { kind: 'butler' as const, wi: run.wi };
        const session = options.butlerSession(run.wi, run.lane.project);
        return { kind: 'butler' as const, wi: run.wi,
          target: session ? `session:${session}` as LocalAddress : options.logicalButler(run.lane.project) };
      }
    }
    return undefined;
  };
  return {
    fixedStep(session) {
      for (const run of options.runs()) {
        const members = options.members(run.wi);
        const started = options.startedStep?.(run.wi, session);
        if (started && members.agents[started]) return `session:${members.agents[started]}` as LocalAddress;
        if (run.session === session && members.agents[run.step]) return `session:${members.agents[run.step]}` as LocalAddress;
        for (const [step, woken] of Object.entries(members.woken)) {
          if (woken.session === session && members.agents[step]) return `session:${members.agents[step]}` as LocalAddress;
        }
      }
      return undefined;
    },
    resolve: scan,
  };
}
/** The directory contribution for one open run: every member step and its ticket butler by fixed address. */
export function directoryMembers(members: Members): DirectoryMemberFile | undefined {
  if (!Object.keys(members.agents).length && !members.butler) return undefined;
  return {
    agents: members.agents,
    ...(members.butler && { butler: members.butler }),
    woken: Object.fromEntries(Object.entries(members.woken).map(([step, woken]) => [step, { session: woken.session, live: woken.live }])),
  };
}

/** One guard run as a directory execution row, including its fixed member addresses. */
export function directoryExecution(run: Run, cell: string, workspacePath: string | undefined,
  members: Members): DirectoryExecution {
  const memberFile = directoryMembers(members);
  return {
    cell, project: run.lane.project, wi: run.wi, status: run.status, step: run.step, round: run.round,
    ...(run.session && { session: run.session }), ...(workspacePath && { workspace: workspacePath }),
    ...(memberFile && { members: memberFile }),
  };
}

export function cleanupEndedTicket(mailbox: Pick<ReturnType<typeof createMailbox>, 'expireTicket'>, hub: string,
  event: Run | { wi: string; removed: true }, log: (line: string) => void) {
  if ('removed' in event || (event.status !== 'done' && event.status !== 'fail')) return;
  void mailbox.expireTicket({ hub, project: event.lane.project }, event.wi).catch(error => log(errorText(error)));
}

/** The project of a fixed member address or a woken session recorded in a ticket member file. */
export function projectOfMember(guard: Pick<Guard, 'list' | 'members'>, id: string): string | undefined {
  for (const run of guard.list()) {
    const members = guard.members(run.wi);
    if (members.butler === id || Object.values(members.agents).includes(id) ||
        Object.values(members.woken).some(woken => woken.session === id)) return run.lane.project;
  }
  return undefined;
}

/** A step credential proves the session and step; the ledger round is always read from guard.view(session). */
export function mintStepToken(tokens: Pick<TokenRegistry, 'mint'>, input: {
  cell: string; wi: string; step: string; spawnN: number; project: string;
}): string {
  return tokens.mint({ cell: input.cell, kind: 'step', wi: input.wi, step: input.step, round: 0,
    spawnN: input.spawnN, project: input.project });
}

/** The host default chain filtered to harnesses that can run one-shot tasks, refusing when none is left. */
export function taskCandidates(project: string, defaultModels: readonly string[] | undefined): string[] {
  const list = (defaultModels ?? []).filter(candidate => {
    const pick = candidatePicks(candidate);
    return pick !== undefined && harnessFacts[pick.harness]?.uses.task === true;
  });
  if (!list.length) throw new Error(`task model candidates for project ${project} are not configured: set host.default_models in config.toml`);
  return list;
}

export type Connection = ReturnType<typeof connect>;
export function connect(c: HubEngine, station: StationWiring, tokens: TokenRegistry, taskSlots: TaskSlots,
  opts: EngineInputs, envDeploy: Parameters<typeof productionSteps>[0]['envDeploy']) {
  const { cfg, hub: client, profile: hub } = c;
  const { bus, sessions, slots, mailbox, log } = station;
  const root = join(cfg.dataDir, 'capsules');
  const machine = cfg.machineID;
  function workspace(project: string) {
    try { return c.plan().workspaceFor(project); }
    catch (error) {
      if (error instanceof UnmappedError) throw new PfError('DAEMON-412', error.message);
      throw error;
    }
  }
  const file = configFile(cfg.configPath);
  const settingsUnreadable = '项目设置读不到（AIHub 不可达或拒绝读取）';
  const settings = async (project: string) => {
    const cwd = workspace(project);
    // A hand edit can invalidate a project before the next mapping reload.
    let ws;
    try { ws = file.read({ workspace: cwd }).value; }
    catch (error) { throw new PfError('DAEMON-414', errorText(error)); }
    const section = ws?.project?.[project];
    if (ws?.disabled || !section || section.hub !== hub) throw new PfError('DAEMON-412', unmapped(project));
    const pending = pendingProjectSettings(cfg.hostDataDir, hub, project);
    const merge = (raw: unknown) => {
      try { return parseProjectSettings(raw); }
      catch (error) { throw new InvalidSettings(`项目设置不合法：${errorText(error)}`, settingsProblems(raw)); }
    };
    let record;
    try { record = await client.getProjectSettings(project); }
    catch (cause) {
      // The transition keeps a project usable from its pending import until AIHub receives it.
      if (pending) return merge(importedProjectSettings(pending));
      throw new PfError('DAEMON-414', settingsUnreadable, undefined, { cause });
    }
    if ((record.settings_rev ?? 0) === 0 && pending) return merge(importedProjectSettings(pending));
    return merge(record.settings);
  };
  const { lanes, handbook, stepHeader } = workflow({ factory: cfg.workflowsDir, custom: customWorkflowsDir(cfg.hostDataDir),
    registry: laneRegistry(client), sessions: laneSessionPort(sessions) });
  const manual = new SessionClaims({ dataDir: cfg.dataDir, hub: client, machineID: () => machine, log });
  const controller = new AbortController();
  const paused = () => slots.snapshot().paused ? new PfError('DAEMON-409', 'Host is paused') : null;
  let headers: LaneHeader[] = [];
  slots.setHubMax(hub, cfg.hubMaxConcurrentJobs);
  // Push and close failures live in memory: after a restart the next retry failure records them again.
  const finishFailures = new Map<string, string>();
  const claims = laneClaims({ root, hub: client, machineID: machine, workspace, contentFactsOf,
    lanes, settings: async item => freezeSettings(await settings(item.project), item.bundle_name ?? '', c.live.getDefaultModels()) });
  const markWrapping = async (wi: string) => {
    const id = claims.sessionID(wi);
    if (id) await client.sessionEnd(wi, { session_id: id, status: 'wrapping' });
  };
  const guard: Guard = new Guard({ root, hub, slots, bus, log,
    capsule: { remoteBase: cfg.gitRemoteBase, sessionID: claims.sessionID, log,
      history: id => sessions.store.history(id, Infinity).messages,
      onPushFailed: (wi, reason) => finishFailures.set(wi, `推送失败：${reason}`),
      onPushSucceeded: wi => { if (finishFailures.get(wi)?.startsWith('推送失败：')) finishFailures.delete(wi); } },
    get stepTimeoutMs() { return Number(c.live.getStepTimeout()) / 1e6; },
    deadlineCause: sessions.deadlineCause,
    landing: { client, branch: wi => (guard.get(wi).lane as Snapshot).repos[0]?.target ?? 'main' },
    pendingwrites: pendingwrites.decisionWrites(root, client),
    stop: (_, id, cause) => tools.close(id, cause),
  });
  const memberMail = memberMailboxPort({
    runs: () => guard.list(),
    members: wi => guard.members(wi),
    startedStep: (wi, session) => {
      const change = guard.ledger(wi).findLast(({ change }) => change.kind === 'step.started' && change.session === session)?.change;
      return change?.kind === 'step.started' ? change.step : undefined;
    },
    butlerSession: (wi, project) => projects.rowFor(project, wi)?.view().sessionId,
    logicalButler: project => `butler:${hub}/${project}` as LocalAddress,
  });
  const held = () => guard.list().filter(active);
  const pausedFingerprints = new Map<string, string>();
  async function verifyHolder(wi: string, id: string, pausing = false) {
    const holder = await client.sessionVerify(wi, id);
    if (holder.matches && holder.current_fingerprint && (pausing || holder.clean_pause)) {
      pausedFingerprints.set(wi, holder.current_fingerprint);
    } else pausedFingerprints.delete(wi);
    return holder;
  }
  const lost = (wi: string, project: string, reason?: string) => mailbox.expireTicket({ hub, project }, wi, reason).catch(error => log(errorText(error)));
  // The letters stay in the project's butler box, so a later run here still takes them.
  const neverOpened = '这张票在这台主机上没能开跑；它再在这里跑时，信会交给票管家';
  const checks = revalidation({ root, guard, claims, log, verify: verifyHolder, lost });
  /** Lets go of a claim whose capsule cannot be used. Letters it took for a run that never opened here have no butler to wait for. */
  async function letGo(wi: string, opened: boolean) {
    const project = claims.projectOf(wi);
    if (!opened && project !== undefined) await lost(wi, project, neverOpened);
    claims.forget(wi);
  }
  const analysis = new AnalysisFace({ root, hub: client, dataDir: cfg.dataDir, slots: taskSlots,
    shuttingDown: () => controller.signal.aborted, execDisabledRefusal: () => c.execDisabledRefusal(),
    drainRefusal: () => paused() ?? drainRefusal(c.core), workspaceFor: workspace,
    laneOf: (_project, name) => headers.find(row => row.lane === name) ?? null, log });
  const stepAgent = { harnessRoot: cfg.harnessRoot || cfg.dataDir,
    operatorAgentDir: cfg.operatorAgentDir, operatorAgentDirExplicit: cfg.operatorAgentDirExplicit };
  const tasks = newTaskManager(analysis, { store: new TaskStore(cfg.dataDir),
    runner: new ExecRunner({ piBin: cfg.piBin, claudeBin: () => c.live.getClaudeBin(), claudeConfigDir: claudeConfigDir(),
      state: sessions.state,
      piAgentDir: stepAgentDir(stepAgent), daemonID: machine, socketPath: cfg.socketPath, hub, tokens,
      envSecrets: () => [c.core.effectiveKey], baseEnv: () => opts.env, piEnv: () => opts.piEnv?.() ?? {},
      workspaceRoots: () => registeredWorkspacePaths(file) }),
    resolve: async project => {
      await settings(project);
      return taskCandidates(project, c.live.getDefaultModels());
    }, now: opts.now });
  async function projectRepos(project: string): Promise<api.ProjectRepo[]> {
    const doc = JSON.parse(String(await client.getProject(project)));
    return doc.repos ?? [];
  }
  function missingClones(cwd: string, repositories: { name: string }[]) {
    return repositories.map(r => r.name).filter(name => !isRepoClone(repoCloneDir(cwd, name))).sort();
  }
  function rejected(id: string, project: string, error: PfError, submittedAt: string) {
    const body = { code: error.code, error: error.detail, submitted_at: submittedAt, reason: refusalReason(error) };
    const event = { at: new Date().toISOString(), kind: 'submit_rejected', work_item: id, body };
    const dir = join(cfg.dataDir, 'events');
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    appendFileSync(join(dir, `${id}.jsonl`), JSON.stringify(event) + '\n', { mode: 0o600, flush: true });
    bus.publish(`wi/${hub}/${project}`, event.kind, { wi: id, ...body });
  }
  async function submit(ref: string, models?: string[]) {
    const raw = await client.getWorkItemRaw(ref);
    if (!raw) throw new PfError('CORE-404', `Work item ${ref} not found`);
    const item: api.WorkItem & { repo_inventory?: { name: string }[] } = JSON.parse(raw.toString());
    const { id, project } = item;
    const checked = workspace(project);
    admission(project);
    const at = new Date().toISOString();
    const heldBy = (await client.readyItems(project, machine, contentFactsOf)).find(entry => entry.item.id === id)?.claim.heldBy;
    // Any other hold or a predecessor not done lifts while the submission waits; this one never does here.
    if (heldBy?.startsWith('waits for the primary host ')) {
      const error = claimHeld(heldBy);
      rejected(id, project, error, at);
      throw error;
    }
    const config = await settings(project);
    const submitted = await claims.submit(id, models);
    const repositories = item.repo_inventory?.length ? item.repo_inventory : await projectRepos(project).catch(() => []);
    admission(submitted.project);
    const cwd = workspace(project);
    const missing = missingClones(cwd, repositories);
    await projects.ensure(project, cwd, cwd === checked ? config : await settings(project));
    starts.submit(id, { project, at, slug: submitted.slug });
    if (guard.list().some(run => run.wi === id && parkOf(run) === 'parked')) await setAside(id);
    station.sources.submitted(hub, submitted.project, id);
    await projects.rowFor(project)?.driver.refresh();
    return { ...queuedReply(id), missing_repos: missing };
  }
  const waitingForSlot = (wi: string) => slots.waitingJobs(hub).includes(wi);
  function queuedReply(id: string) {
    return { accepted: true, work_item_id: id, state: 'queued',
      queued_reason: waitingForSlot(id) ? 'waiting for a free execution slot' : starts.reason(id) ?? 'starting on this host',
      machine_id: machine, capsule_path: capsuleDir(root, id) };
  }
  /** The page's retry of a ticket this host already claimed; undefined: a submit is what starts it. */
  function retryClaimed(id: string) { return starts.retry(id) ? queuedReply(id) : undefined; }
  function admission(project?: string, continuing = false) {
    const refusal = paused() ?? c.execDisabledRefusal() ?? (continuing ? null : drainRefusal(c.core));
    if (refusal) throw refusal;
    if (project && station.disabled(workspace(project))) throw new PfError('DAEMON-409', 'Workspace is disabled');
  }
  async function mayAttach(wi: string) {
    const id = claims.sessionID(wi);
    if (!id) return false;
    const holder = await client.sessionVerify(wi, id);
    return holder.matches && holder.status === 'paused' && !holder.clean_pause;
  }
  /** Nothing waits for it, and no close fails with it: the next start takes what is left. */
  const dropClones = (wi: string) => void dropRepos(capsuleDir(root, wi), log).catch(error => log(`${wi}: repos/ not removed: ${errorText(error)}`));
  async function progress(run: Run, draftReason?: string) {
    const id = claims.sessionID(run.wi);
    if (!id) {
      if (run.status === 'done') dropClones(run.wi);
      return;
    }
    if (draftReason) {
      await client.sessionEnd(run.wi, { session_id: id, status: 'draft', note: draftReason });
      claims.forget(run.wi);
      finishFailures.delete(run.wi);
    } else if (run.status === 'active') {
      if (guard.ledger(run.wi).at(-1)?.change.kind === 'run.resumed') {
        const holder = await verifyHolder(run.wi, id);
        if (holder.status === 'paused') await client.sessionAttach(run.wi, { work_item_id: run.wi, session_id: id, machine_id: machine });
      }
      if (wrapsUp(run.step, (run.lane as Snapshot).header.steps)) await markWrapping(run.wi);
      if (run.step) await client.writeAttrs(run.wi, { key: 'current_step', value: { step: run.step, machine, since: new Date().toISOString() } })
        .catch(error => log(`Current step of ${run.wi}: ${errorText(error)}`));
    } else if (run.status === 'needs_owner') {
      const clean = ownerPaused(guard, run);
      const note = !clean && parkNote(guard, run);
      if (!clean && !c.plan().projects().includes(run.lane.project)) {
        await client.sessionEnd(run.wi, { session_id: id, status: 'parked', note: unmapped(run.lane.project) });
      } else if (note && !(await mailbox.questions({ hub, project: run.lane.project }, run.wi)).length) {
        await client.sessionEnd(run.wi, { session_id: id, status: 'parked', note });
        claims.forget(run.wi);
      } else {
        // The hub never pauses a work item once its wrap report started: it stays wrapping while a person answers.
        const { status } = await verifyHolder(run.wi, id, clean);
        if (status !== 'wrapping' && !(clean && status === 'paused')) {
          await client.sessionEnd(run.wi, { session_id: id, status: 'paused', clean_pause: clean });
        }
      }
    } else {
      const status = run.status === 'done' ? 'done' : 'failed';
      try {
        if (status === 'done') {
          await client.sessionEnd(run.wi, { session_id: id, status: 'wrapping' });
          await completeRun(client, machine, root, run, guard.ledger(run.wi));
        }
        await client.sessionEnd(run.wi, { session_id: id, status, clean_pause: false });
        await claims.forget(run.wi);
        finishFailures.delete(run.wi);
      } catch (error) {
        finishFailures.set(run.wi, `关票失败：${errorText(error)}`);
        throw error;
      }
      if (status === 'done') dropClones(run.wi);
    }
    station.sources.progress(hub, run.wi, { step: run.step, round: run.round, status: run.status });
    // A closed ticket can unblock the next one.
    if (run.status === 'done' || run.status === 'fail') void projects.rowFor(run.lane.project)?.driver.refresh();
  }
  const tools = runTools({ root, hub, guard, sessions, mailbox, snapshot: claims.snapshot, pin: claims.pin,
    log, inject: () => stepHeader(),
    memberFailed: failure => { bus.publish(topics.run(hub, failure.wi), 'member.failed', failure); },
    workspaceOf: project => { try { return workspace(project); } catch { return undefined; } },
    sessionHarness: id => sessions.store.sessions.get(id)?.harness,
    canReclaim: async wi => !claims.sessionID(wi) && (await client.getWorkItem(wi)).status === 'ready',
    async claim(wi, signal) {
      const before = claims.projectOf(wi);
      const claim = await claims.claim(wi, signal).catch(async error => {
        // A claim kept from an earlier try that AIHub refuses now is forgotten: without a run here, the letters it took have no reader.
        if (before !== undefined && claims.projectOf(wi) === undefined && !guard.list().some(run => run.wi === wi)) await lost(wi, before, neverOpened);
        const submission = starts.submission(wi);
        const refusal = asPfError(error);
        if (submission && refusal?.code === 'CORE-409' && refusalReason(error) !== 'CLAIM_HELD') rejected(wi, submission.project, refusal, submission.at);
        throw error;
      });
      starts.claimed(wi);
      const missing = missingClones(workspace(claim.project), claim.repos);
      if (missing.length) log(`daemon: claim ${wi}: no local clone under .repo/ for repo(s) ${missing.join(', ')} — the claim clones fresh`);
      return claim;
    },
    progress, async cancel(wi) {
      await client.cancelWorkItem(wi);
      starts.cancel(wi);
      // Cancel already revoked the session. The guard's fail decision is local.
      claims.forget(wi);
    },
    stepServices: productionSteps({ root, guard, hub: client, message: (id, project) => mailbox.ownerMessage({ hub, project }, id), envDeploy }),
    questions: wi => mailbox.questions({ hub, project: guard.get(wi).lane.project }, wi),
    dispatch(wi, step) {
      const token = mintStepToken(tokens, { cell: hub, wi, step, spawnN: guard.get(wi).seq, project: guard.get(wi).lane.project });
      const window = cfg.supervision.toolWindowMs;
      return { language: c.live.getAgentLanguage(), stepAgent, stationPath: opts.env.PATH, commandPath: c.core.commandPath,
        env: { PF_DAEMON_ID: machine, PF_DAEMON_SOCKET: cfg.socketPath, PF_STEP_TOKEN: token,
        PF_STATION_WORKSPACES: JSON.stringify(registeredWorkspacePaths(file)),
        ...(opts.env.POLYFORGE_CONFIG_DIR && { POLYFORGE_CONFIG_DIR: opts.env.POLYFORGE_CONFIG_DIR }),
        ...(window > 0 && { PF_TOOL_WINDOW_MS: String(window) }) },
        bind: id => tokens.bindSession(token, id), revoke: () => tokens.revoke(token) };
    },
    candidate(name) {
      if (!name) return { harness: 'pi' };
      const pick = candidatePicks(name);
      if (!pick) throw new PfError('CORE-400', `Invalid candidate: ${name}`);
      return pick;
    },
    attrs: async (wi, patch, previous) => {
      for (const [key, value] of Object.entries(patch)) await client.writeAttrs(wi, { key, value, if: previous });
    }, followups: client, wrapping: markWrapping, workItem: wi => client.getWorkItem(wi),
    async project(project) {
      const repos = (await projectRepos(project)).map(({ name }) => ({ name, dir: join(workspace(project), '.repo', name), branch: 'main', target: 'main', base: '' }));
      return { repos, items: (await client.listWorkItems({ project }) ?? []).map(item => ({ ...item, content: item.content ?? undefined, attrs: item.attrs ?? undefined })), branch: repos[0]?.target ?? 'main' };
    },
    forge: pullRequests({ run: async (repo, cmd, args, signal) => (await exec(cmd, args, { cwd: repo.dir, signal })).stdout.trim(),
      record: async input => { bus.publish(`wi/${hub}/${guard.get(input.wi).lane.project}`, 'landings.changed', { wi: input.wi }); } }),
  });
  /** Moves a run whose claim is released out of the way of the next one, which checks out the hub ledger and task refs and must not reuse claim.json. */
  async function setAside(wi: string) {
    await guard.discard(wi, () => {
      const dir = capsuleDir(root, wi), aside = `${dir}.quarantined.${Date.now()}`;
      mkdirSync(aside);
      // The frozen lane stays: this host may have no other copy. The ledger goes last: until then a restart finds the run and moves the rest.
      for (const name of [...readdirSync(dir).filter(name => name !== 'lane' && name !== 'ledger.jsonl'), 'ledger.jsonl']) renameSync(join(dir, name), join(aside, name));
    });
    finishFailures.delete(wi);
  }
  /** The owner's words to a run whose claim is released. They are kept first, so no failed start loses them; the ticket then starts by itself, and its butler reads them in its first prompt. */
  async function answerParked(run: Run, text: string, by: string | undefined) {
    const { wi, lane: { project } } = run;
    const { status, slug } = await client.getWorkItem(wi);
    if (status !== 'ready') throw new PfError('DAEMON-409', '这张票已不在等开跑，可能被别的主机领走了，这句没有发出');
    const ack = await mailbox.answer({ hub, project }, run, text, by, true);
    // Written down before the old run goes: a restart then finishes what a crash cut off, and the queue starts the ticket.
    starts.submit(wi, { project, slug: slug ?? wi, at: ack.at });
    await setAside(wi);
    station.sources.submitted(hub, project, wi);
    starts.launch({ wi, project, slug });
    return ack;
  }
  /** The owner's words kept for a ticket's next run here, which no butler has read. */
  const keptAnswers = (wi: string, project: string) => mailbox.pending([`butler:${hub}/${project}`])
    .map(({ message }) => message).filter(message => message.from === 'owner' && message.ref?.wi === wi);
  /** Further words to a ticket that an answer put in line to start here: kept with the first, for the same prompt. */
  async function answerMore(wi: string, text: string, by: string) {
    const project = starts.list().find(row => row.wi === wi)?.project ?? '';
    const first = keptAnswers(wi, project)[0]?.ref;
    if (!first) throw new PfError('DAEMON-409', `No step agent to wake for ${wi}`, new GoRawJSON(JSON.stringify({ reason: 'WAKE_BY_CLAIM' })));
    return mailbox.answer({ hub, project }, { wi, step: first.step ?? '', round: 0, lane: { project }, status: 'needs_owner' }, text, by, true);
  }
  /** What must be opened before the owner's words can wake a run: its released claim (`parked`), or the owner's own pause (`paused`). */
  function parkOf(run: Run): 'parked' | 'paused' | undefined {
    if (run.awaiting === 'owner' && !claims.sessionID(run.wi)) return 'parked';
    return ownerPaused(guard, run) ? 'paused' : undefined;
  }
  /** The owner's formal words to a run, with a question or without: they get a message id, and a run that waits for its owner goes on. */
  async function answer(run: Run, text: string, by: string | undefined) {
    const park = parkOf(run);
    if (park === 'parked') return answerParked(run, text, by);
    if (park && !await mayAttach(run.wi)) throw new PfError('DAEMON-409', 'The paused session has not been released for resume');
    const ack = await mailbox.answer({ hub, project: run.lane.project }, run, text, by);
    if (run.status === 'needs_owner') await tools.resume(run.wi);
    return ack;
  }
  /** The page's answer to a run that waits without a question; undefined: no such run here. */
  async function answerWaiting(wi: string, text: string) {
    const run = guard.list().find(row => row.wi === wi);
    if (!run && starts.list().some(row => row.wi === wi)) throw new PfError('DAEMON-409', '这张票正在重新开跑，这句没有发出');
    if (!run) return;
    if (!text.trim()) throw new PfError('CORE-400', 'Invalid message text.');
    if (run.awaiting !== 'owner') throw new PfError('DAEMON-409', '这张票没在等你，没有发出');
    admission(run.lane.project);
    const park = parkOf(run);
    // A retry finds the door its first try opened.
    if (park === 'paused' || (park && (await client.getWorkItem(wi)).status === 'parked')) await openParkDoor({ hub: client }, wi, park, false);
    return answer(run, text, undefined);
  }
  const starts = ticketStarts({ root, claims, log, waitingForSlot, ticket: async wi => JSON.parse(String(await client.getWorkItemRaw(wi))),
    open: (wi, signal) => tools.call({ kind: 'user' }, '/run/start', { wi }, AbortSignal.any([controller.signal, signal])),
    admission: project => admission(project), stopping: () => controller.signal.aborted,
    opened: wi => guard.list().some(run => run.wi === wi && !returnedToDraft(run)),
    changed: ({ wi, project }, error) => { bus.publish(topics.wi(hub, project), 'ticket.start_failed', { wi, error }); },
    gone({ wi, project, slug }) {
      const words = keptAnswers(wi, project).map(({ text }) => `「${text}」`).join('');
      if (!words) return;
      const at = new Date().toISOString(), reason = `这张票已不在等开跑，可能被别的主机领走了。你的答复没有送到：${words}`;
      void mailbox.ingest({ id: `answer-lost:${hub}:${wi}:${at}`, from: 'user:owner@localhost', to: 'user:owner@localhost',
        text: `${slug || wi} ${reason}`, at, read: false, status: 'delivered', source: 'system',
        notice: true, hub, project, ref: { wi }, ...(slug && { slug }), reason }).catch(error => log(errorText(error)));
    } });
  const projects = projectDrivers(c, station, guard, tokens, root, handbook, settings, { starts, taking: wi => manual.taking(wi),
    park: ({ wi, step, round }, why, question) => tools.call({ kind: 'user' }, '/run/decide', { wi, action: 'park', why, question, expect: { step, round } }) });
  guard.onChange(event => {
    if (!('removed' in event) && !returnedToDraft(event) && parkOf(event) !== 'parked') starts.drop(event.wi);
    projects.syncTicket(event);
    cleanupEndedTicket(mailbox, hub, event, log);
    station.recheckTicket(hub, event.wi);
  });
  async function catalogue() {
    try {
      const valid: LaneHeader[] = [];
      for (const { name } of await lanes.list()) {
        try { valid.push((await lanes.read(name)).header); } catch (err) { log(errorText(err)); }
      }
      headers = valid;
    } catch (error) {
      headers = [];
      log(`workflow list: ${errorText(error)}`);
    }
  }
  let validation: NodeJS.Timeout | undefined;
  let alignmentTimer: NodeJS.Timeout | undefined;
  let alignmentPending = false;
  let verifying: Promise<number> | undefined;
  let queries: Promise<void> | undefined;
  async function recover() {
    const tickets: string[] = [];
    if (existsSync(root)) for (const wi of readdirSync(root)) {
      if (wi.includes('.quarantined.')) continue;
      const dir = capsuleDir(root, wi);
      if (!existsSync(join(dir, 'ledger.jsonl'))) continue;
      await reapOrphans({ wi, daemonID: machine, capsuleDir: dir, clearIndexLocks: null });
      tickets.push(wi);
    }
    // Recovery can publish and resume sessions. Check ownership before replaying the ledger.
    await checks.verify(tickets, true);
    const pending = new Set(claims.pending());
    for (const wi of new Set([...tickets, ...pending])) {
      const session = claims.sessionID(wi);
      if (!session) continue;
      const dir = capsuleDir(root, wi);
      // A crash after the rename can leave the claim journal one write behind.
      if (!existsSync(dir) && checks.released(wi).known) {
        pending.delete(wi);
        await letGo(wi, false);
        continue;
      }
      const opened = guard.ledger(wi)[0]?.change;
      const steps = opened?.kind === 'run.opened' ? opened.lane.header.steps : [];
      const files = ['LANE.md', ...steps.flatMap(step => step.brief ? [step.brief] : [])];
      const missing = files.map(file => join(dir, 'lane', file)).find(path => !existsSync(path));
      if (!missing) continue;
      pending.delete(wi);
      if (!opened) await reapOrphans({ wi, daemonID: machine, capsuleDir: dir, clearIndexLocks: null });
      let quarantine = '';
      const note = existsSync(dir) ? `lane snapshot missing: ${missing}` : `capsule missing: ${dir}`;
      // Replay publishes the worktree. Keep a damaged copy out of both replay and the next checkout.
      await guard.discard(wi, () => { quarantine = quarantineCapsule(root, wi); });
      // The local ledger and artifacts can be ahead of the last push at the time of the crash.
      if (opened?.kind === 'run.opened') {
        try {
          const { lane_pin } = opened.lane as Snapshot;
          await lanes.snapshot(lane_pin.name, join(quarantine, 'lane'), lane_pin);
          const gitDir = join(cfg.dataDir, 'git', `${wi}.git`);
          const remoteURL = `${cfg.gitRemoteBase.replace(/\/$/, '')}/${wi}.git`;
          const opts = { workItemID: wi, username: wi, secret: session, gitDir, capsuleDir: quarantine, remoteURL };
          await gitops.clearIndexLocks(wi, gitDir, quarantine);
          const { err, pushed } = await gitops.commitPush(controller.signal, opts, `Checkpoint ${wi} before parking`);
          if (err) throw err;
          await gitops.pushTaskWIP(opts, true, pushed);
        } catch (error) { log(`daemon: checkpoint ${wi} in ${quarantine}: ${errorText(error)}`); }
      }
      try {
        await client.sessionEnd(wi, { session_id: session, status: 'parked', note });
        await letGo(wi, !!opened);
        bus.publish(`run/${hub}/${wi}`, 'capsule_missing', { wi, note });
      } catch (error) {
        const refusal = asPfError(error);
        const stale = refusal?.code === 'CORE-403' && refusal.extra && JSON.parse(refusal.extra.text)?.reason === 'STALE_SESSION';
        if (refusal?.code === 'CORE-404' || stale) await letGo(wi, !!opened);
        log(`daemon: park ${wi}: ${errorText(error)}`);
      }
    }
    await guard.recover();
    for (const run of guard.list()) {
      const { wi, lane: { project } } = run;
      if (starts.submission(wi) && parkOf(run) === 'parked') { await setAside(wi); continue; }
      if (!c.plan().projects().includes(project)) {
        if (active(run)) {
          await guard.apply(wi, { kind: 'decision', action: 'park', why: unmapped(project) }, run);
          await checks.verify([wi], true);
        }
      } else if (ownerPaused(guard, run) && !c.executionDisabled() && !station.disabled(workspace(project))) {
        // Only the caller can clear the operator pause while the holder is down.
        if (await mayAttach(wi).catch(error => { log(errorText(error)); return false; })) await tools.resume(wi);
      }
    }
    for (const wi of pending) {
      if (guard.list().some(run => run.wi === wi)) continue;
      const project = claims.projectOf(wi);
      if (project === undefined) continue;
      // Without its settings the project has no ticket butler to hand the run to; its program starts the ticket later.
      const unread = await settings(project).then(() => undefined, errorText);
      if (unread === undefined) starts.launch({ wi, project });
      else starts.wait(wi, unread);
    }
    await manual.load();
    await catalogue();
    await syncStepAgentDir(stepAgent);
    await analysis.load();
    await tasks.recover();
    await manual.reconcile(checks.manualGone);
  }
  const stoppedImports = new Set<string>();
  let uploadingImports = false;
  async function uploadProjectImports() {
    if (uploadingImports) return;
    uploadingImports = true;
    try {
      for (const { path: filePath, entries } of pendingProjectImportFiles(cfg.hostDataDir)) {
        if (!entries.some(entry => entry.hub === hub)) continue;
        const resolved: PendingProjectSettings[] = [];
        for (const entry of entries) {
          if (entry.hub !== hub) continue;
          const key = `${entry.hub}/${entry.project}`;
          if (stoppedImports.has(key)) continue;
          try {
            const current = await client.getProjectSettings(entry.project);
            if ((current.settings_rev ?? 0) === 0) {
              await client.putProjectSettings(entry.project, { settings: parseProjectSettings(importedProjectSettings(entry.settings)), expected_rev: 0 });
            }
            resolved.push(entry);
          } catch (error) {
            const refusal = asPfError(error);
            if (refusal?.httpStatus === 403) {
              stoppedImports.add(key);
              log(`${hub}/${entry.project}: project settings import needs a maintainer (403)`);
            } else if (refusal?.httpStatus === 409) resolved.push(entry);
            else log(`${hub}/${entry.project}: project settings import: ${errorText(error)}`);
          }
        }
        resolvePendingImport(filePath, resolved);
      }
    } finally { uploadingImports = false; }
  }
  // Page writes and hub reloads can overlap while a project session is starting.
  let alignment = Promise.resolve();
  function queued(task: () => Promise<void>) {
    alignment = alignment.then(task, task);
    return alignment;
  }
  function reconcile() {
    return queued(align);
  }
  async function align() {
    if (controller.signal.aborted) return;
    void uploadProjectImports().catch(error => log(`project settings import: ${errorText(error)}`));
    await catalogue();
    await projects.reconcile();
    if (controller.signal.aborted) return;
    // A letter to a butler waits for its session and handbook; the engine's start does not.
    void station.mailbox.recover().catch(error => log(errorText(error)));
    station.office?.attach(hub, { client, machine, version: () => c.core.face.version, user: () => c.core.hb.operator, builtin: isBuiltinServer(cfg.server) });
    void station.office?.sync(hub).catch(error => log(errorText(error)));
    if (!validation) {
      validation = setInterval(() => void verify().catch(error => log(errorText(error))), 30_000);
      alignmentTimer = setInterval(() => {
        if (alignmentPending) return;
        alignmentPending = true;
        void queued(async () => { await align(); await projects.checkStuck(); }).catch(error => log(errorText(error))).finally(() => { alignmentPending = false; });
      }, ALIGNMENT_INTERVAL_MS);
      alignmentTimer.unref?.();
    }
  }
  async function stop() {
    controller.abort();
    clearInterval(validation);
    clearInterval(alignmentTimer);
    station.office?.detach(hub);
    await Promise.all([projects.stop(), verifying?.catch(error => log(errorText(error)))]);
    await Promise.all([analysis.close(), guard.close(), queries]);
  }
  function activityRows() {
    return guard.list().filter(run => active(run) || (run.awaiting === 'owner' && claims.sessionID(run.wi))).map(run => {
      const session = run.session ? sessions.store.sessions.get(run.session) : undefined;
      const model = session?.requested?.model;
      const started = run.session && guard.ledger(run.wi).findLast(({ change }) =>
        change.kind === 'step.started' && change.session === run.session)?.at;
      return { wi: run.wi, state: active(run) ? 'running' : 'paused', step: run.step, round: run.round, harness: session?.harness, step_started_at: started,
        model: model?.provider ? `${model.provider}/${model.id}` : model?.id, throttled: false };
    });
  }
  function statusJobs(): cli.StatusJob[] {
    // A butler waiting on a reply retains its session, not an execution job.
    const jobs = activityRows().flatMap(job => {
      const run = guard.get(job.wi);
      if (job.state === 'paused' && !ownerPaused(guard, run)) return [];
      const id = run.session;
      const progress = id && sessions.progress(id);
      const slug = typeof run.lane.slug === 'string' ? run.lane.slug : undefined;
      return [{ work_item_id: job.wi, ...(slug && { slug }), status: job.state, candidate: job.model,
        session_fingerprint: job.state === 'paused' ? pausedFingerprints.get(job.wi) : undefined,
        ...(progress && { step_age_sec: progress.ageSec, last_work_ago_sec: progress.lastWorkAgoSec }) }];
    });
    return [...jobs,
      ...manual.list().map(row => ({ work_item_id: row.work_item_id, slug: row.slug, status: row.state === 'held' ? 'running' : row.state }))];
  }
  async function cardFacts(): Promise<LocalCardFacts> {
    const mapped = c.plan().projects();
    const questionRows = await mailbox.for({ kind: 'user' }, { hub, project: mapped[0] ?? '' }).inbox('owner', { unread: true });
    const questions = [...new Set(questionRows.flatMap(m => m.hub === hub && m.project !== undefined && m.ref?.wi ? [m.ref.wi] : []))];
    return {
      runs: guard.list().map(run => localRunFacts(run, guard.ledger(run.wi), {
        claimed: claims.sessionID(run.wi) !== undefined,
        projectMapped: mapped.includes(run.lane.project),
        gated: slots.gate.snapshot().waiting.some(row => row.wi === run.wi && !row.exclusive),
        butler: projects.rowFor(run.lane.project, run.wi)?.view(),
        ...(finishFailures.has(run.wi) ? { finishReason: finishFailures.get(run.wi)! } : {}),
      })),
      manual: manual.list().map(row => ({ wi: row.work_item_id, project: row.project, slug: row.slug, state: row.state })),
      submitted: pendingStarts().map(({ at: _at, ...row }) => row),
      questions,
      queues: mapped.map(project => {
        const row = projects.rows.get(project), closed = projects.unread.get(project)?.reason ?? (row ? undefined : starts.refusal(project));
        return { project, auto: row?.autoStart ?? false, ...(closed && { closed }), ...row?.driver.queue() };
      }),
    };
  }
  /** The tickets this host is to run and has not opened, less those a person holds by hand. */
  function pendingStarts() {
    const manually = new Set(manual.list().map(row => row.work_item_id));
    return starts.list().filter(row => !manually.has(row.wi));
  }
  function submittedJobs(): cli.SubmittedJob[] {
    return pendingStarts().flatMap(row => row.at !== undefined && row.slug !== undefined
      ? [{ work_item_id: row.wi, slug: row.slug, project: row.project, submitted_at: row.at, waiting_for_slot: row.waiting }] : []);
  }
  async function recheck() {
    let released = 0;
    await manual.reconcile(wi => { checks.manualGone(wi); released++; });
    return released + await checks.verify(guard.list().map(run => run.wi));
  }
  function verify() {
    return verifying ??= recheck().finally(() => { verifying = undefined; });
  }
  function directory(): DirectoryContribution {
    const plan = c.plan();
    const mappings = plan.workspaces().map(workspacePath => {
      const state = station.workspaceState?.(workspacePath);
      return { cell: hub, workspace: workspacePath, projects: plan.projectsOf(workspacePath) ?? [],
        ...((state === 'disabled' || station.disabled(workspacePath)) && { disabled: true }),
        ...(state === 'deleted' && { deleted: true }) };
    });
    const executions = guard.list().map(run => {
      let workspacePath: string | undefined;
      try { workspacePath = workspace(run.lane.project); } catch { workspacePath = undefined; }
      return directoryExecution(run, hub, workspacePath, guard.members(run.wi));
    });
    const butlerRows = [...projects.tickets.values()].flatMap(tickets => [...tickets.values()]);
    const butlers = butlerRows.map(row => {
      const view = row.view();
      return { cell: view.cell, project: view.project, generation: view.generation,
        wi: view.wi,
        ...(view.sessionId && { session: view.sessionId }), state: view.state,
        ...(view.harness && { harness: view.harness }), ...(view.model && { model: view.model }),
        ...(view.cwd && { workspace: view.cwd }) };
    });
    return { cell: hub, mappings, executions, butlers };
  }
  return { root, client, hub, guard, tools, manual, projects, claims, tasks, analysis, held, activityRows, statusJobs, submittedJobs, cardFacts, verify,
    starts, lanes, recover, reconcile, stop, workspace, machine, settings, directory, memberMailbox: memberMail,
    /** Makes sure the ticket has a capsule here, for words kept in it before it runs. */
    async placeCapsule(wi: string) {
      if (existsSync(join(root, wi))) return;
      const item = await client.getWorkItem(wi);
      placeCapsule(root, workspace(item.project), item);
    },
    ownerAnswerRecorded(wi: string) {
      const run = guard.list().find(row => row.wi === wi);
      if (!run) return;
      projects.rowFor(run.lane.project, run.wi)?.driver.ownerReady();
    },
    admission, mayAttach, submit, retryClaimed, parkOf, answer, answerMore, answerWaiting, released: checks.released,
    turnLimits() {
      const { silenceWindowMs, toolWindowMs, modelErrorGraceMs } = cfg.supervision;
      // The guard owns the lane budget, which can exceed the host timeout.
      return { silenceWindowMs, toolWindowMs, modelErrorGraceMs, stepTimeoutMs: 0,
        stallWindowMs: Number(c.live.getStallWindow()) / 1e6 || undefined };
    },
    /** The projects a session's workspace is bound to here. */
    projectsAt: (cwd: string) => c.plan().projectsOf(c.plan().matchWorkspace(cwd)) ?? [],
    projectOf(id: string) {
      const session = sessions.store.sessions.get(id);
      if (session?.butler?.cell === hub) return session.butler.project;
      for (const run of guard.list()) {
        if (run.session === id || guard.ledger(run.wi).some(({ change }) => change.kind === 'step.started' && change.session === id)) return run.lane.project;
      }
      const memberProject = projectOfMember(guard, id);
      if (memberProject) return memberProject;
      // A step works in a workspace that several connections or projects can share: only its ticket tells its project.
      if (session && !session.dispatch) return c.plan().projectsOf(c.plan().matchWorkspace(session.cwd))?.[0];
    },
    max: () => slots.hubMax(hub), setMax(n: number) { slots.setHubMax(hub, n); },
    pending() {
      const ids = new Set([...slots.waitingJobs(hub), ...claims.pending()]);
      // Only count submitted work still ready here, not tickets taken by another station.
      for (const { driver } of projects.rows.values()) for (const wi of driver.claimable()) if (starts.submission(wi)) ids.add(wi);
      return ids.size;
    },
    startQueries() {
      const { office } = station;
      queries ??= inboxLoop(client, machine, root, guard, controller.signal, log, office && {
        faces: () => office.faces(hub), starting: () => office.starting(hub), receive: inbox => office.receive(hub, inbox), sync: () => office.sync(hub) });
    },
  };
}

export function activity(station: StationWiring, tasks: TaskSlots, get: () => Connection | undefined): ReturnType<HostServices['ports']> {
  const { slots } = station;
  const running = () => get()?.held().length ?? 0;
  const max = () => get()?.max() ?? slots.max('job');
  const pending = () => get()?.pending() ?? 0;
  const runningTasks = () => get()?.analysis.tasksHeld() ?? 0;
  return {
    jobs: () => get()?.held().map(run => ({ workItem: run.wi, project: run.lane.project, state: 'running' })) ?? [],
    queue: { idle: () => !running() && !pending(), lenPending: pending, lenQueued: pending, maxConcurrent: max, setMaxConcurrent: n => get()?.setMax(n) },
    runningSlots: running, runningTasks, tasksHeld: runningTasks, heartbeatMode: () => slots.snapshot().paused ? 'paused' : 'running',
    hostSlots: { max: () => slots.max('job'), setMax: n => slots.setMax('job', n), setTaskMax: n => tasks.setMax(n) },
    setVerifyLimits: n => slots.setMax('heavy', n),
    hostPauseRefusal: () => slots.snapshot().paused ? new PfError('DAEMON-410', 'Host paused') : null,
    async reconcileMapping() {
      await get()?.reconcile().catch(error => station.log(errorText(error)));
    },
    laneExclusive: async (_project, name) => !!(await get()?.lanes.read(name))?.header.exclusive,
    liveJobs: async () => get()?.activityRows() ?? [],
    liveSlots: async () => ({ max: max(), busy: running(), pending: pending(), tasks_max: tasks.max(), tasks_busy: runningTasks() }),
    startQueries: () => get()?.startQueries(),
    publish: (topic, kind, data) => station.bus.publish(topic, kind, data),
  };
}
