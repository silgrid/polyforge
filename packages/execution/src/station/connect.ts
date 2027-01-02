import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { candidatePicks, harnessFacts, TICKET_LANE_FIELDS, type Catalog, type HarnessUse, type LaneHeader } from '@polyforge/contract';
import type { api } from '@polyforge/contract/host';
import { topics, type Bus } from '@polyforge/events';
import { pendingwrites } from '@polyforge/hub';
import { drainRefusal, isBuiltinServer, type HubEngine, type HostServices } from '@polyforge/hub/host';
import type { Liaison, PostOffice, Progress } from '@polyforge/messaging/host';
import { type TokenRegistry } from '@polyforge/identity';
import { asPfError, errorText, PfError } from '@polyforge/kernel';
import { butlerAddress, type createMailbox } from '@polyforge/messaging';
import { configFile, projectSettings, UnmappedError } from '@polyforge/settings';
import { claudeConfigDir } from '@polyforge/settings/host';
import { ExecRunner, TaskStore, stepAgentDir, syncStepAgentDir, type Harness, type Sessions, type TaskSlots } from '@polyforge/session/host';
import { customWorkflowsDir, workflow } from '@polyforge/workflow/host';
import { contentFactsOf, SessionClaims } from '@polyforge/workitem';
import { freezeSettings, isRepoClone, registeredWorkspacePaths, repoCloneDir } from '@polyforge/workspace';
import { butlerHandbookParts, CellTaskFace, Guard, capsuleDir, namedCandidate, newTaskManager, placeCapsule, productionSteps, pullRequests,
  returnedToDraft, runTools, ticketOpen, ticketRepoRulesLine, type ReviewPorts, type Slots, type Snapshot } from '../index.ts';
import { laneRegistry } from '../lane-registry.ts';
import { userRemote } from '../tools/remote.ts';
import { ticketAnswers } from './answers.ts';
import { laneClaims } from './laneclaim.ts';
import { laneSessionPort } from './lane-session.ts';
import { ticketMembers } from './members.ts';
import { cleanupEndedTicket, neverOpened, ticketProgress, unmapped } from './progress.ts';
import { projectDrivers } from './projects.ts';
import { runRecovery } from './recover.ts';
import { revalidation } from './revalidate.ts';
import { claimHeld, refusalReason, ticketStarts, type TicketStarts } from './starts.ts';
import { ticketViews } from './views.ts';
import { inboxLoop } from './watch.ts';

const ALIGNMENT_INTERVAL_MS = 60_000;

export interface EngineInputs {
  env: Readonly<Record<string, string | undefined>>;
  piEnv?: (() => Readonly<Record<string, string>>) | null;
  now?: () => Date;
}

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
  catalog?(harness: Harness, cwd: string): Promise<Catalog | null>;
  answerQuestion(hub: string, id: string, text: string): Promise<unknown>;
  office?: Pick<PostOffice, 'attach' | 'detach' | 'faces' | 'starting' | 'receive' | 'sync'>;
  progress?: Pick<Progress, 'agents' | 'letters'>;
  waitsFor?(session: string): string[];
  stopStarted?(session: string, whenItCan?: true): Promise<unknown>;
  liaison?: Pick<Liaison, 'settle' | 'scan'>;
  sessionNamed?(id: string): { name?: string } | undefined;
  threshold(): number;
}

export interface Link {
  c: HubEngine; station: StationWiring; root: string; guard: Guard;
  claims: ReturnType<typeof laneClaims>; manual: SessionClaims; tools: ReturnType<typeof runTools>;
  starts: TicketStarts; projects: ReturnType<typeof projectDrivers>;
  workspace(project: string): string;
  admission(project?: string, continuing?: boolean): void;
}

export function mintStepToken(tokens: Pick<TokenRegistry, 'mint'>, input: {
  cell: string; wi: string; step: string; spawnN: number; project: string;
}): string {
  return tokens.mint({ cell: input.cell, kind: 'step', wi: input.wi, step: input.step, round: 0,
    spawnN: input.spawnN, project: input.project });
}

export function stepDispatch(
  tokens: TokenRegistry,
  cell: () => HubEngine,
  env: Readonly<Record<string, string | undefined>>,
  opts: { cell: string; daemonID: string; workspaces(): string[]; run(wi: string): { seq: number; project: string } },
) {
  return (wi: string, step: string) => {
    const { cfg, core, live } = cell();
    const { seq, project } = opts.run(wi);
    const token = mintStepToken(tokens, { cell: opts.cell, wi, step, spawnN: seq, project });
    const window = cfg.supervision.toolWindowMs;
    const stepAgent = {
      harnessRoot: cfg.harnessRoot || cfg.dataDir,
      operatorAgentDir: cfg.operatorAgentDir,
      operatorAgentDirExplicit: cfg.operatorAgentDirExplicit,
    };
    return {
      language: live.getAgentLanguage(), stepAgent, stationPath: env.PATH, commandPath: core.commandPath,
      env: {
        PF_DAEMON_ID: opts.daemonID, PF_DAEMON_SOCKET: cfg.socketPath, PF_STEP_TOKEN: token,
        PF_STATION_WORKSPACES: JSON.stringify(opts.workspaces()),
        ...(env.POLYFORGE_CONFIG_DIR && { POLYFORGE_CONFIG_DIR: env.POLYFORGE_CONFIG_DIR }),
        ...(window > 0 && { PF_TOOL_WINDOW_MS: String(window) }),
      },
      bind: (id: string) => tokens.bindSession(token, id), revoke: () => tokens.revoke(token),
    };
  };
}

export function butlerPass(tokens: TokenRegistry, cell: string, project: string, socketPath: string) {
  return (wi: string, generation: number) => {
    const token = tokens.mint({ kind: 'butler', cell, project, wi, step: '', spawnN: generation, round: 0 });
    return {
      env: { PF_BUTLER_TOKEN: token, PF_DAEMON_SOCKET: socketPath },
      bind: (id: string) => tokens.bindSession(token, id), revoke: () => tokens.revoke(token),
    };
  };
}

export function taskCandidates(project: string, defaultModels: readonly string[] | undefined): string[] {
  const list = (defaultModels ?? []).filter(candidate => {
    const pick = candidatePicks(candidate);
    return pick !== undefined && harnessFacts[pick.harness]?.uses.task === true;
  });
  if (!list.length) throw new Error(`task model candidates for project ${project} are not configured: set host.default_models in config.toml`);
  return list;
}

function stepCommandWatcher(hub: string, guard: Guard, station: Pick<StationWiring, 'sessions' | 'recheckTicket'>) {
  return (session: string, active: boolean) => {
    station.sessions.stepCommand(session, active);
    if (active) return;
    station.sessions.reconsider(session);
    const view = guard.view(session);
    if (view) station.recheckTicket(hub, view.wi);
  };
}

export type Connection = ReturnType<typeof connect>;
export function connect(c: HubEngine, station: StationWiring, tokens: TokenRegistry, taskSlots: TaskSlots,
  opts: EngineInputs) {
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
  const settings = async (project: string, workflows?: string[]) => {
    const cwd = workspace(project);
    let ws;
    try { ws = file.read({ workspace: cwd }).value; }
    catch (error) { throw new PfError('DAEMON-414', errorText(error)); }
    const section = ws?.project?.[project];
    if (ws?.disabled || !section || section.hub !== hub) throw new PfError('DAEMON-412', unmapped(project));
    return projectSettings(cfg.configPath, hub, project, workflows);
  };
  const { lanes, handbook, stepHeader } = workflow({ factory: cfg.workflowsDir, custom: customWorkflowsDir(cfg.hostDataDir),
    registry: laneRegistry(client), sessions: laneSessionPort(sessions), fields: TICKET_LANE_FIELDS, handbookParts: butlerHandbookParts });
  const manual = new SessionClaims({ dataDir: cfg.dataDir, hub: client, machineID: () => machine, log });
  const controller = new AbortController();
  const paused = () => slots.snapshot().paused ? new PfError('DAEMON-409', 'Host is paused') : null;
  let headers: LaneHeader[] = [];
  slots.setHubMax(hub, cfg.hubMaxConcurrentJobs);
  const claims = laneClaims({ root, hub: client, machineID: machine, workspace, contentFactsOf, lanes, actions: () => guard.actionMeta(),
    settings: async item => freezeSettings(await settings(item.project), item.bundle_name ?? '', c.live.getDefaultModels()) });
  const guard: Guard = new Guard({ root, hub, slots, bus, log,
    capsule: { remoteBase: cfg.gitRemoteBase, sessionID: claims.sessionID, log,
      history: id => sessions.store.history(id, Infinity).messages,
      onPushFailed: (wi, reason) => progress.pushFailed(wi, reason),
      onPushSucceeded: wi => progress.pushSucceeded(wi) },
    get stepTimeoutMs() { return Number(c.live.getStepTimeout()) / 1e6; },
    deadlineCause: sessions.deadlineCause, heldMs: sessions.heldMs,
    landing: { client, branch: wi => (guard.get(wi).lane as Snapshot).repos[0]?.target ?? 'main' },
    pendingwrites: pendingwrites.decisionWrites(root, client),
    stop: (_, id, cause) => tools.close(id, cause),
  });
  const analysis = new CellTaskFace({ hub: client, dataDir: cfg.dataDir, slots: taskSlots,
    shuttingDown: () => controller.signal.aborted, execDisabledRefusal: () => c.execDisabledRefusal(),
    drainRefusal: () => paused() ?? drainRefusal(c.core), workspaceFor: workspace });
  const review: ReviewPorts = { hub: client, workspaceFor: workspace,
    laneOf: (_project, name) => headers.find(row => row.lane === name) ?? null,
    settings: project => projectSettings(cfg.configPath, hub, project), log };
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
  async function projectItems(project: string) {
    type Page = { items?: { id: string; slug?: string; attrs?: Record<string, unknown> | null }[] | null; next_cursor?: string };
    const items: NonNullable<Page['items']> = [];
    let after = '';
    do {
      const raw = await client.listWorkItemsFilteredRaw({ project, after });
      const page = JSON.parse(String(raw ?? '{}')) as Page;
      items.push(...(page.items ?? []));
      after = page.next_cursor ?? '';
    } while (after);
    return items;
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
  async function submit(ref: string, models?: string[], opener?: string) {
    const raw = await client.getWorkItemRaw(ref);
    if (!raw) throw new PfError('CORE-404', `Work item ${ref} not found`);
    const item: api.WorkItem & { repo_inventory?: { name: string }[] } = JSON.parse(raw.toString());
    const { id, project } = item;
    const checked = workspace(project);
    admission(project);
    const at = new Date().toISOString();
    const heldBy = (await client.readyItems(project, machine)).find(entry => entry.item.id === id)?.claim.heldBy;
    if (heldBy?.startsWith('waits for the primary host ')) {
      const error = claimHeld(heldBy);
      rejected(id, project, error, at);
      throw error;
    }
    await settings(project);
    const submitted = await claims.submit(id, models);
    const repositories = item.repo_inventory?.length ? item.repo_inventory : await projectRepos(project).catch(() => []);
    admission(submitted.project);
    const cwd = workspace(project);
    const missing = missingClones(cwd, repositories);
    if (cwd !== checked) await settings(project);
    await projects.ensure(project, cwd);
    starts.submit(id, { project, at, slug: submitted.slug, ...(opener && { opener }) });
    if (guard.list().some(run => run.wi === id && answers.parkOf(run) === 'parked')) await answers.setAside(id);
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
  function retryClaimed(id: string) { return starts.retry(id) ? queuedReply(id) : undefined; }
  function admission(project?: string, continuing = false) {
    const refusal = paused() ?? c.execDisabledRefusal() ?? (continuing ? null : drainRefusal(c.core));
    if (refusal) throw refusal;
    if (project && station.disabled(workspace(project))) throw new PfError('DAEMON-409', 'Workspace is disabled');
  }
  const tools = runTools({ root, hub, guard, sessions, mailbox, snapshot: claims.snapshot, pin: claims.pin,
    log, inject: () => stepHeader('step-header.md', ticketRepoRulesLine),
    memberFailed: failure => { bus.publish(topics.run(hub, failure.wi), 'member.failed', failure); },
    workspaceOf: project => { try { return workspace(project); } catch { return undefined; } },
    programs: { base: opts.env, commandPath: () => c.core.commandPath, secrets: () => [c.core.effectiveKey], daemonID: machine },
    sessionHarness: id => sessions.store.sessions.get(id)?.harness,
    canReclaim: async wi => !claims.sessionID(wi) && (await client.getWorkItem(wi)).status === 'ready',
    async claim(wi, signal) {
      const before = claims.projectOf(wi);
      const claim = await claims.claim(wi, signal).catch(async error => {
        if (before !== undefined && claims.projectOf(wi) === undefined && !guard.list().some(run => run.wi === wi)) await progress.lost(wi, before, neverOpened);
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
    progress: (run, draftReason) => progress.report(run, draftReason), quota: run => members.quotaWait(run), async cancel(wi) {
      await client.cancelWorkItem(wi);
      starts.cancel(wi);
      claims.forget(wi);
    },
    waitsFor: station.waitsFor, stopStarted: station.stopStarted, onStepCommand: stepCommandWatcher(hub, guard, station),
    stepServices: productionSteps({ root, guard, hub: client, message: (id, project) => mailbox.ownerMessage({ hub, project }, id) }),
    questions: wi => mailbox.questions({ hub, project: guard.get(wi).lane.project }, wi),
    dispatch: stepDispatch(tokens, () => c, opts.env, {
      cell: hub, daemonID: machine, workspaces: () => registeredWorkspacePaths(file),
      run: wi => ({ seq: guard.get(wi).seq, project: guard.get(wi).lane.project }),
    }),
    candidate: namedCandidate,
    attrs: async (wi, patch, previous) => {
      for (const [key, value] of Object.entries(patch)) await client.writeAttrs(wi, { key, value, if: previous });
    }, followups: client, wrapping: wi => progress.markWrapping(wi), workItem: wi => client.getWorkItem(wi),
    async project(project) {
      const repos = (await projectRepos(project)).map(({ name }) => ({ name, dir: join(workspace(project), '.repo', name), branch: 'main', target: 'main', base: '' }));
      return { repos, items: await projectItems(project), branch: repos[0]?.target ?? 'main' };
    },
    forge: pullRequests({ run: (repo, cmd, args, signal = controller.signal) => userRemote(repo, cmd, args, signal),
      record: async input => { bus.publish(`wi/${hub}/${guard.get(input.wi).lane.project}`, 'landings.changed', { wi: input.wi }); } }),
  });
  const starts = ticketStarts({ root, claims, log, waitingForSlot, ticket: async wi => JSON.parse(String(await client.getWorkItemRaw(wi))),
    open: (wi, signal) => tools.call({ kind: 'user' }, '/run/start', { wi }, AbortSignal.any([controller.signal, signal])),
    admission: project => admission(project), stopping: () => controller.signal.aborted,
    opened: wi => guard.list().some(run => run.wi === wi && !returnedToDraft(run)),
    changed({ wi, project, slug, at, opener }, error) {
      bus.publish(topics.wi(hub, project), 'ticket.start_failed', { wi, error });
      if (opener) mailbox.tell(`session:${opener}`, { id: `start:${wi}:${at}`, from: butlerAddress({ hub, project }), workItem: wi, text: `${slug}（${wi}）启动失败：${error}` });
    },
    gone({ wi, project, slug }) {
      const words = answers.keptAnswers(wi, project).map(({ text }) => `「${text}」`).join('');
      if (!words) return;
      const at = new Date().toISOString(), reason = `这张工单已不在等待执行，可能被别的主机领走了。你的答复没有送到：${words}`;
      void mailbox.ingest({ id: `answer-lost:${hub}:${wi}:${at}`, from: 'user:owner@localhost', to: 'user:owner@localhost',
        text: `${slug || wi} ${reason}`, at, read: false, status: 'delivered', source: 'system',
        notice: true, hub, project, ref: { wi }, ...(slug && { slug }), reason }).catch(error => log(errorText(error)));
    } });
  const projects = projectDrivers(c, station, guard, tokens, root, handbook, settings, { starts, taking: wi => manual.taking(wi),
    park: ({ wi, step, round }, why, question) => tools.call({ kind: 'user' }, '/run/decide', { wi, action: 'park', why, question, expect: { step, round } }) });
  async function cancel(wi: string) {
    if (guard.list().some(run => run.wi === wi)) await tools.cancel(wi);
    else {
      await client.cancelWorkItem(wi);
      const project = claims.projectOf(wi);
      try { if (project !== undefined) await mailbox.expireTicket({ hub, project }, wi); }
      finally {
        claims.forget(wi);
        starts.cancel(wi);
      }
    }
    return client.getWorkItem(wi);
  }
  async function pause(wi: string) {
    const held = manual.holds(wi);
    if (held) await manual.pause(wi); else await tools.pause(wi);
    return { work_item_id: wi, outcome: held ? 'session_paused' : 'sealed', status: 'paused' };
  }
  async function wrap(wi: string) {
    if (manual.holds(wi)) {
      const { slug } = await manual.wrap(wi);
      return { work_item_id: wi, slug, outcome: 'session_closed', status: 'done' };
    }
    await tools.ownerWrap(wi);
    return { work_item_id: wi, outcome: 'sealed', status: 'done' };
  }
  const link: Link = { c, station, root, guard, claims, manual, tools, starts, projects, workspace, admission };
  const members = ticketMembers(link);
  const progress = ticketProgress(link);
  const answers = ticketAnswers(link, progress);
  const views = ticketViews(link, members, progress);
  const checks = revalidation({ root, guard, claims, log, lost: progress.lost, async verify(wi, id) {
    const holder = await progress.verifyHolder(wi, id);
    if (holder.matches && holder.status === 'paused') await guard.whileActive(wi, () => progress.attach(wi));
    return holder;
  } });
  const recoverRuns = runRecovery(link, { progress, answers, checks, lanes, settings, signal: controller.signal });
  guard.onChange(event => {
    if (!('removed' in event) && !returnedToDraft(event) && answers.parkOf(event) !== 'parked') {
      const opener = starts.submission(event.wi)?.opener;
      if (opener && opener !== event.opener && ticketOpen(event)) void guard.apply(event.wi, { kind: 'run.taken', opener }).catch(error => log(errorText(error)));
      else starts.drop(event.wi);
    }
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
    await recoverRuns();
    await manual.load();
    await catalogue();
    await syncStepAgentDir(stepAgent);
    await tasks.recover();
    await manual.reconcile(checks.manualGone);
  }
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
    await catalogue();
    await projects.reconcile();
    if (controller.signal.aborted) return;
    void station.mailbox.recover().catch(error => log(errorText(error)));
    station.office?.attach(hub, { client, machine, version: () => c.core.face.version, user: () => c.core.hb.operator, builtin: isBuiltinServer(cfg.server) });
    void (async () => { await station.liaison?.settle(hub); await station.office?.sync(hub); })().catch(error => log(errorText(error)));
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
  async function recheck() {
    let released = 0;
    await manual.reconcile(wi => { checks.manualGone(wi); released++; });
    return released + await checks.verify(guard.list().map(run => run.wi));
  }
  function verify() {
    return verifying ??= recheck().finally(() => { verifying = undefined; });
  }
  return { root, client, hub, guard, tools, quotaOf: members.quotaOf, manual, projects, claims, tasks, analysis, review, ...views, verify,
    starts, lanes, recover, reconcile, stop, workspace, machine, settings, directory: members.directory, memberMailbox: members.mailbox,
    projectOf: members.projectOf,
    async placeCapsule(wi: string) {
      if (existsSync(join(root, wi))) return;
      const item = await client.getWorkItem(wi);
      placeCapsule(root, workspace(item.project), item);
    },
    admission, submit, retryClaimed, cancel, pause, wrap, parkOf: answers.parkOf, answer: answers.answer, answerTicket: answers.answerTicket,
    resumePaused: answers.resumePaused, answerWaiting: answers.answerWaiting, inTurn: answers.inTurn, speak: answers.speak, answering: answers.answering, ownerAnswerRecorded: answers.ownerAnswerRecorded, released: checks.released,
    turnLimits() {
      const { silenceWindowMs, toolWindowMs, modelErrorGraceMs } = cfg.supervision;
      return { silenceWindowMs, toolWindowMs, modelErrorGraceMs, stepTimeoutMs: 0,
        stallWindowMs: Number(c.live.getStallWindow()) / 1e6 || undefined };
    },
    projectsAt: (cwd: string) => c.plan().projectsOf(c.plan().matchWorkspace(cwd)) ?? [],
    agents: () => station.progress?.agents(hub) ?? [], letters: () => station.progress?.letters(hub) ?? [],
    max: () => slots.hubMax(hub), setMax(n: number) { slots.setHubMax(hub, n); },
    startQueries() {
      const { office, liaison } = station;
      queries ??= inboxLoop(client, machine, root, guard, controller.signal, log, office && {
        faces: () => office.faces(hub), starting: () => office.starting(hub),
        async receive(inbox) { await liaison?.settle(hub); await office.receive(hub, inbox); },
        async sync() { await office.sync(hub); await liaison?.scan(hub); } },
        (id, text) => station.answerQuestion(hub, id, text));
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
    jobs: () => get()?.held().map(run => ({ workItem: run.wi, slug: run.lane.slug as string | undefined, project: run.lane.project, state: 'running' })) ?? [],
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
    questions: () => get()?.questions() ?? null,
    agents: () => get()?.agents() ?? [],
    letters: () => get()?.letters() ?? [],
    liveSlots: async () => ({ max: max(), busy: running(), pending: pending(), tasks_max: tasks.max(), tasks_busy: runningTasks() }),
    startQueries: () => get()?.startQueries(),
    publish: (topic, kind, data) => station.bus.publish(topic, kind, data),
  };
}
