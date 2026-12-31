import { existsSync, unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { errorText, failure as refused, PfError } from '@polyforge/kernel';
import { backgroundId, candidateHarnesses, candidatePicksOf, harnessEfforts, harnessFacts, harnessLabel, matchWorkspace, readPicks, reloadable, sameModel, type Agent, type AgentModel, type SessionAgents } from '@polyforge/contract';
import { authorizedCwd, claudeConfigDir, readHandoverSettings } from '@polyforge/settings/host';
import { isHarness, maxSessionTitle, validId, validTitle, type Harness, type Session, type SessionStore } from '../store.ts';
import { sessionProject } from '../dashboard/project.ts';
import { recordTurnLink } from '../turn-record.ts';
import { agyNetworkRefusal, allowAll, presets, strictest, type PresetId } from '../access/index.ts';
import { createAgentDrafts, editsDraft, settingsOf } from '../agent-drafts.ts';
import { createAgentTimers } from '../agent-timers.ts';
import { createAgents, liaisonAgent, promptOf } from '../agents.ts';
import { createSkills } from '../skills.ts';
import { readCatalog } from '../session-defaults.ts';
import { startRefusal, switchRefusal, workflowRefusal } from '../refusals.ts';
import { claudeTranscript } from '../adapters/claude-fork.ts';
import { codexThread, deleteCodexThread } from '../adapters/codex-threads.ts';
import type { ImageAttachment } from '../adapters/types.ts';
import { agyBackgroundTranscript } from '../agy-background.ts';
import { claudeBackgroundTranscript } from '../claude-background.ts';
import { piBackgroundOutput, piBackgroundTranscript, piOutputLimit, piTranscriptRows, removePiBackground, stopPiBackground } from '../pi-background.ts';
import { steerMessage, steerPiSubagent } from '../pi-steer.ts';
import { piSessionWorktrees, piSubagentWorktree, removePiSubagentWorktree } from '../pi-worktree.ts';
import { forkSession, rewindSession } from '../fork.ts';
import { TranscriptSizes } from '../transcript-size.ts';
import { autoHandover } from './auto-handover.ts';
import { carry } from '../carry.ts';
import { handover } from './handover.ts';
import { lines, modelChain, modelName, same, type Choice, type Place } from './model-chain.ts';
import { mayBePublic, type Sharing } from './sharing.ts';
import { admissionDeferredFailure, admissionFailure, requireWorkflowHostSession, type Principal, type Ref, type SessionOptions, type Turns } from './turns.ts';

export function createPages(options: SessionOptions, store: SessionStore,
  { admit, deliver, drop, holdSession, hostFor, onAvailable, refuseRetired, notByPage, hostOf, sessionBusy, exited, switching, settled, writeNote, say, accessOf }: Pick<Turns, 'admit' | 'deliver' | 'drop' | 'holdSession' | 'hostFor' | 'onAvailable' | 'refuseRetired' | 'notByPage' | 'hostOf' | 'sessionBusy' | 'exited' | 'switching' | 'settled' | 'writeNote' | 'say' | 'accessOf'>,
  { publicByDefault, publicSessions }: Sharing,
  harnessAvailable: (harness: Harness) => Promise<boolean>) {
  const harnessFact = (harness: Harness) => options.facts?.[harness] ?? harnessFacts[harness];
  const workspaceRoot = () => (typeof options.workspace === 'function' ? options.workspace() : options.workspace);
  const registry = options.workspaces;
  const agents = createAgents(options.state, adopt);
  try { agents.settleVersions(); } catch { /* the page of the agents says why */ }
  const drafts = {
    archive: (principal: Principal, id: string) => patch(principal, { id, archived: true }),
    async restore(principal: Principal, id: string) {
      await patch(principal, { id, archived: false });
      await hostFor(store.sessions.get(id)!).resume();
    },
    erase: (principal: Principal, id: string) => erase(principal, { id, removeWorktrees: false }),
  };
  const agentDrafts = createAgentDrafts<Principal>({ state: options.state, agents, store, start: agentStart, ...drafts });
  const skills = createSkills<Principal>({ state: options.state, skill: options.skill, home: options.home, store, start: agentStart, ...drafts });
  const codexBinary = async () => (await options.adapters.codex?.taskLaunch?.())?.binary;
  const worktreeRoots = () => registry?.roots?.() ?? workspaceRoot();
  const removedText = '工作空间已注销，此会话只读：可以查看、复制，或另起新会话继续。';

  function busyHolds(path: string): string[] {
    const lines = [...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined).flatMap(session => {
      const host = hostOf(session.id);
      const status = host?.status();
      const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
      return (status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning)
        ? [`会话「${title}」正在运行，请先停止。`] : [];
    });
    const terminals = options.busyOutside?.(path);
    return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
  }

  function refuseChanging(id: string, action: '注销' | '归档' | '删除'): void {
    if (handOver.changing(id)) throw refused(409, `会话正在换 Harness，请稍后再${action}。`, { ok: false, outcome: 'refused' });
  }

  async function stopFor(id: string, action: '注销' | '归档' | '删除'): Promise<void> {
    refuseChanging(id, action);
    auto.forget(id);
    await hostOf(id)?.stopFor(action);
  }

  async function stopInside(path: string): Promise<void> {
    await Promise.all([...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined)
      .map(session => stopFor(session.id, '注销')));
  }

  const messageText = (text: unknown): text is string => typeof text === 'string' && text.length <= 100_000 && !text.includes('\0');
  const calledOf = ({ title, firstMessage, agent }: Session) => title ?? firstMessage ?? agent?.name ?? '新会话';
  const transcripts = new TranscriptSizes(store);
  const seenSince = new Map<string, number>();
  const placeOf = (cwd: string) => registry?.of(cwd) ?? cwd;
  const settingsOfAgents = () => { try { return agents.handovers(); } catch { /* The page of the agents says why; the sessions go by the host. */ return new Map() as ReturnType<typeof agents.handovers>; } };
  const present = (id: string | undefined) => { const row = store.sessions.get(store.heir(id ?? '')); return row?.archived ? undefined : row; };
  const postOf = ({ agent, cwd }: Pick<Session, 'agent' | 'cwd'>) => agent && settingsOfAgents().get(agent.id)?.duty?.[placeOf(cwd)];
  /** A handover leaves the pointer alone: it is followed. */
  const onDuty = (own = settingsOfAgents()) => new Set([...own.values()].flatMap(({ duty = {} }) => Object.values(duty)).flatMap(id => present(id) ?? []).filter(({ cwd }) => !registry?.deletedAt(cwd)).map(({ id }) => id));

  /** The session used last in each workspace. */
  function adopt(id: string): Record<string, string> {
    const own = [...store.sessions.values()].filter(row => row.agent?.id === id && !row.startedBy && !row.archived);
    return Object.fromEntries(own.sort((a, b) => store.lastMessageAt(a) - store.lastMessageAt(b)).map(row => [placeOf(row.cwd), row.id]));
  }
  const fromStep = (startedBy = '') => store.sessions.get(startedBy)?.dispatch === 'step' && { fromStep: options.stepOf?.(startedBy) ?? {} };
  const named = ({ agent, startedBy, handedTo }: Session) => ({ ...(agent && { agent: { id: agent.id, name: agent.name, ...(agent.project && { project: agent.project }) } }), ...(startedBy && { startedBy }), ...fromStep(startedBy),
    ...(handedTo && { handedTo }) });
  const tallyOf = (session: Session) => store.stretches(session.id).map(id => store.tally(store.sessions.get(id)!))
    .reduce((sum, own) => sum && own && { ...own, messages: sum.messages + own.messages, rounds: sum.rounds + own.rounds, worked: sum.worked + own.worked });

  function liaisonNow(): Agent | undefined {
    try { return agents.read().find(({ id }) => id === liaisonAgent); }
    catch { return undefined; }
  }

  function outdatedLiaison(now = liaisonNow()): (session: Session) => boolean {
    if (!now) return () => false;
    const prompt = promptOf(now);
    const models = now.models ?? [];
    return ({ agent, archived }) => {
      if (agent?.id !== liaisonAgent || archived) return false;
      return agent.prompt !== prompt || !isDeepStrictEqual(agent.models, models);
    };
  }

  function rows(_principal: Principal) {
    const isOutdated = outdatedLiaison();
    const root = workspaceRoot(), isPublic = publicSessions(), handoverOf = auto.states(), duty = onDuty();
    const places = new Map<string, { workspace: string | null; deleted?: string }>();
    const runningSessionIds: string[] = [];
    const awaitingSessionIds: string[] = [];
    const backgroundSessionIds: string[] = [];
    const workingSince: Record<string, number> = {};
    const sessions = [...store.sessions.values()].filter(session => !session.kind && session.dispatch !== 'step' && !session.taking && !editsDraft(session)).sort((a, b) => b.createdAt - a.createdAt).map(session => {
      const host = hostOf(session.id), status = host?.status(), since = host?.workingSince;
      const offer = status?.running || switching(session.id) ? undefined : chain.offer(session.id);
      if (status?.running || switching(session.id)) runningSessionIds.push(session.id);
      if (status?.awaitingInput) awaitingSessionIds.push(session.id);
      if (status?.background) backgroundSessionIds.push(session.id);
      if (since !== undefined) workingSince[session.id] = since;
      let place = places.get(session.cwd);
      if (!place) places.set(session.cwd, place = { workspace: registry?.of(session.cwd) ?? null, deleted: registry?.deletedAt(session.cwd) });
      const { workspace, deleted } = place;
      const lastMessageAt = store.lastMessageAt(session), bytes = transcripts.of(session, lastMessageAt), tally = tallyOf(session), handover = handoverOf(session);
      if (session.seenAt === undefined && !seenSince.has(session.id)) seenSince.set(session.id, lastMessageAt);
      return {
        id: session.id, cwd: session.cwd, harness: session.harness, createdAt: session.createdAt, modified: store.modified(session),
        name: calledOf(session), archived: session.archived === true,
        ...(isPublic(session) && { public: true }), lastMessageAt, messageCount: tally?.messages, age: { ...(tally && { rounds: tally.rounds, worked: tally.worked }), ...(bytes !== undefined && { bytes }) }, seenAt: session.seenAt ?? seenSince.get(session.id),
        ...(session.pinnedAt && { pinnedAt: session.pinnedAt }), interrupted: status?.interrupted ?? session.inFlight,
        workspace, general: session.cwd === root, ...named(session), ...(session.timer && { timed: true as const }), ...(store.latestStretch(session.id) !== session.id && { continued: true }), ...(duty.has(session.id) && { onDuty: true }), ...(handover && { handover }), ...(store.blank(session) && { blank: true }),
        ...(isOutdated(session) && { outdated: true }),
        ...(offer && { modelOut: { tried: offer.tried, ...(offer.next && { next: { harness: offer.next.harness, ...offer.next.requested } }) } }),
        ...(deleted && { deletedWorkspace: deleted }),
      };
    });
    return { sessions, runningSessionIds, awaitingSessionIds, backgroundSessionIds, workingSince, defaultCwd: root };
  }

  function choiceOf({ harness, model: own, effort: level }: AgentModel): Choice {
    const { model: usual, effort: usualLevel } = options.initialOptions?.(harness)?.requested ?? {}, model = own ?? usual, effort = level ?? (own ? undefined : usualLevel);
    return { harness, ...(model || effort ? { requested: { ...(model && { model }), ...(effort && { effort }) } } : {}) };
  }

  /** Codex takes `ultra` and `persistent` for some of its models only. */
  async function fit({ harness, requested: { model, effort } = {} }: Choice): Promise<Choice> {
    const catalog = effort && !harnessEfforts[harness].includes(effort) ? await readCatalog(options.adapters[harness]!, workspaceRoot()) : null;
    const row = catalog?.models.find(row => sameModel(row, model ?? catalog.defaultModel)), usual = options.initialOptions?.(harness)?.requested;
    return choiceOf({ harness, model, effort: row && !row.efforts?.includes(effort!) ? sameModel(model, usual?.model) ? usual?.effort : undefined : effort });
  }

  function offline(harness: Harness, access = allowAll): string | undefined {
    const why = harness === 'antigravity' ? agyNetworkRefusal(access.network) : undefined;
    return why && `这个会话不能联网，派出去的也不能，Antigravity 做不到。换 Pi、Claude Code 或 Codex。（${why}）`;
  }

  async function unfit(harness: Harness, { access }: Pick<Session, 'access'>): Promise<string | undefined> {
    if (!await harnessAvailable(harness)) return `${harnessLabel(harness)} 尚未就绪，请查看模型设置中的安装状态。`;
    return offline(harness, access);
  }

  /** The same model twice, as when one follows the host, counts once. */
  const chainOf = (models: AgentModel[] = []) => models.map(choiceOf).filter((choice, at, all) => all.findIndex(other => same(other, choice)) === at);

  const chain = modelChain({ store, hostFor, holdSession, switching, changed: () => options.onChange?.(),
    choices: ({ agent }) => chainOf(agent?.models ?? agents.read().find(({ id }) => id === agent?.id)?.models),
    account: harness => options.adapters[harness]?.account?.().key,
    refusal: ({ harness }, session) => unfit(harness, session),
    fit,
    start({ cwd, access, agent, public: shared, startedBy, timer, title, pinnedAt, turnWord }, { harness, requested }) {
      const next = store.create(harness, cwd, { requested, access, agent, public: shared ?? false, startedBy, ...(timer && { timer }) });
      store.update(next, { title, pinnedAt, turnWord });
      return next;
    },
    passOn: (from, to, more) => options.onTakeOver?.(from, to, more), byItself: ({ id }) => onDuty().has(id), pressAll, moved: async from => options.onHandover?.(from), over: async (id, why) => options.onNoModelLeft?.(id, why) });
  const skippedNote = (session: Session) => `${lines(chain.places.get(session.id)!.tried)}\n这次用备用：${modelName(session)}。`;

  async function firstHarness(access?: Session['access']): Promise<Harness | undefined> {
    for (const harness of candidateHarnesses) {
      if (!offline(harness, access) && await harnessAvailable(harness)) return harness;
    }
    return undefined;
  }

  async function agentStart(agent: Agent | undefined, project?: string, access?: Session['access']) {
    if (!agent) throw refused(404, '这个智能体已经不在了。');
    const list = chainOf(agent.models), { next, behind, skipped } = await chain.pick(list, { access });
    const rests = skipped.findIndex(({ until }) => until), chosen = next ?? (rests < 0 ? undefined : await fit(list[rests]!));
    const harness = chosen?.harness ?? (list.length ? undefined : await firstHarness(access));
    if (!harness) {
      const usable: string[] = [];
      for (const other of candidateHarnesses) if (!list.some(row => row.harness === other) && !offline(other, access) && await harnessAvailable(other)) usable.push(harnessLabel(other));
      throw refused(409, skipped.map(({ why }) => why).join('') + (usable.length ? `现在能用的：${usable.join('、')}。` : '') || '没有可用的 Harness，请先在设置中安装');
    }
    const defaults = options.initialOptions?.(harness), { requested } = chosen ?? choiceOf({ harness });
    const [hub, ...name] = project?.split('/') ?? [];
    const working = project ? `\n\n这次做的项目：${name.join('/')}（AIHub：${hub}）。用户没说别的，就按它来；pf 命令要写项目时用它。` : '';
    return { harness, ...(chosen && list.length > 1 && { place: next ? { at: next, behind, tried: skipped } : { at: chosen, behind: list.slice(rests + 1), tried: [] } }), start: {
      ...(requested && { requested }),
      access: agent.access ? presets[agent.access as PresetId] : defaults?.access,
      public: agent.public ?? 'host' as const,
      agent: {
        id: agent.id, name: agent.name, ...(project && { project }),
        prompt: promptOf(agent) + working,
        ...(agent.id === liaisonAgent && { models: agent.models ?? [] }),
      },
    } };
  }

  async function harnessStart(harness: Harness, replaces: unknown) {
    const replaced = validId(replaces) ? store.sessions.get(replaces) : undefined;
    if (!await harnessAvailable(harness)) throw refused(503, 'Session harness is unavailable.');
    return { harness, start: { ...options.initialOptions?.(harness), ...(replaced && { public: replaced.public ?? false }),
      ...(replaced?.agent && { agent: replaced.agent, access: replaced.access }), ...(replaced?.timer && { timer: replaced.timer }) } };
  }

  async function ensure(_principal: Principal, input: Record<string, unknown>, timer?: string) {
    if (input.skill !== undefined) return await skills.ensure(_principal, input.skill);
    if (input.draft !== undefined) return await agentDrafts.ensure(_principal, input.draft);
    if (store.sessions.get(input.replaces as string)?.agent?.id === liaisonAgent) throw refused(409, '联络员只有一个，不能另开一个来替它。');
    if (input.agent === undefined && !isHarness(input.harness)) throw refused(400, 'Expected ensure_session and a supported harness.');
    const cwd = input.agent === liaisonAgent ? workspaceRoot() : authorizedCwd('/', input.cwd);
    if (!cwd) throw refused(403, 'Working directory must resolve inside the workstation workspace.');
    const root = workspaceRoot();
    if (cwd !== root && (!registry?.of(cwd) || registry.protectedPath(cwd))) {
      throw refused(403, '会话只能建在工作空间或主机根目录。');
    }
    if (registry?.disabledAt(cwd)) throw refused(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
    const agent = input.agent === undefined ? undefined : agents.read().find(row => row.id === input.agent), where = placeOf(cwd);
    const found = () => agent && present(postOf({ agent, cwd }));
    const begun = found() ? undefined : input.agent === undefined ? { ...await harnessStart(input.harness as Harness, input.replaces), place: undefined } : await agentStart(agent, input.project as string | undefined);
    const existing = found();
    if (existing) return { success: true, sessionId: existing.id, harness: existing.harness, cwd: existing.cwd, ...named(existing), onDuty: true, existing: true };
    const { harness, start, place } = begun!, duty = agent?.onDuty || onDuty().has(input.replaces as string);
    const created = store.create(harness, cwd, { ...start, ...(!duty && timer && { timer }) });
    if (place) chain.places.set(created.id, place);
    if (duty) {
      store.update(created, { title: created.agent!.name });
      agents.post(created.agent!.id, where, created.id);
    }
    return { success: true, sessionId: created.id, harness, cwd, ...named(created), ...(duty && { onDuty: true }) };
  }

  /** The one on duty begins anew: with the present prompt, on the first model that works. */
  async function startAgain(old: Session, harness: Harness, chosen?: Session['requested']) {
    if (!onDuty().has(old.id)) return { harness, start: { agent: old.agent, ...(chosen ? { requested: chosen } : harness === old.harness ? { requested: old.requested } : (await harnessStart(harness, old.id)).start) } };
    const now = agents.read().find(row => row.id === old.agent!.id)!;
    const begun = await agentStart(chosen || harness !== old.harness ? { ...now, models: [{ harness, ...chosen }] } : now, old.agent!.project, old.access);
    if (now.id !== liaisonAgent) return begun;
    const agent = chosen ? old.agent : { ...begun.start.agent, models: now.models ?? [] };
    return { ...begun, start: { ...begun.start, agent } };
  }

  function began(session: Session, place?: Place): void {
    const host = hostFor(session);
    if (!place) return;
    chain.places.set(session.id, place);
    if (place.tried.length) host.note(skippedNote(session));
  }

  const handOver = handover({ store, hostFor, sessionBusy, admit, drop, holdSession, switching, calledOf, moved: options.onHandover, unfit,
    takingFrom: (old, harness) => ({ ...options.initialOptions?.(harness), access: old.access, agent: old.agent, taking: old.id, ...(old.timer && { timer: old.timer }),
      carried: carry(store, old, harness, agentsFor(old)) }),
    deliver: input => deliver({ kind: 'user' }, input), startAgain, began });

  /** Its user goes on with the next model: here in the same harness, else in a session that takes over. */
  async function nextModel(session: Session): Promise<Session> {
    const offer = chain.offer(session.id), host = hostFor(session);
    if (!offer?.next) throw refused(409, '没有可以换的模型了。', { accepted: false });
    const { next: { harness, requested } } = offer, text = chain.atWork(session), why = harness === session.harness ? host.stopRefusal('交接')?.text : handOver.refusal(session);
    if (why) throw refused(409, why, { accepted: false });
    if (harness === session.harness) {
      await host.stopFor('停下');
      store.update(session, { requested });
      chain.taken(session.id, session.id);
      host.note(`换成备用：${modelName(session)}，接着做。`);
      const { turn } = await say({ id: session.id, sendId: `go-on:${crypto.randomUUID()}`, text: `换了模型，从停下的地方接着做；做完的不要重做。\n\n${text}` });
      // On duty the session is held until here: should this not start, the round that ends asks for the next.
      if (!switching(session.id)) await turn.submitted;
      return session;
    }
    const last = store.history(session.id, 50).messages.findLast(message => message && 'role' in message && message.role === 'assistant');
    const words = last && 'content' in last ? last.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n') : '';
    try {
      const next = await handOver.run(session, `${offer.tried.at(-1)!.model} 用不了了（${offer.tried.at(-1)!.why}），换你接着做。这份说明是主机写的。\n\n${text}${words && `\n\n最后说到：\n\n${words}`}`, harness, requested ?? {});
      chain.taken(session.id, next.id);
      if (outdatedLiaison()(next)) auto.follow(session.id, next.id);
      return next;
    } catch (error) {
      await chain.refused(session, error instanceof PfError ? error.detail : String(error));
      throw error;
    }
  }
  function press(session: Session): Promise<Session> {
    const pending = nextModel(session);
    options.onFork?.(pending);
    return pending;
  }
  /** On duty nobody is asked. What cannot be changed now, as a session it started is at work, stays as the card. */
  async function pressAll(session: Session): Promise<void> {
    await new Promise(resolve => setImmediate(resolve));
    await handOver.changing(session.id);
    for (let last, next; !session.archived && (next = chain.offer(session.id)?.next) && next !== last; last = next) await press(session).catch(() => undefined);
  }

  /** Both dates add up: `since` then changes with either side, and when the agent goes. */
  function handoverSettings() {
    const host = readHandoverSettings(options.state);
    const own = settingsOfAgents(), onDutyNow = onDuty(own);
    return ({ id, agent }: Session) => {
      const { handover, handoverSince = 0 } = (agent && own.get(agent.id)) ?? {}, duty = onDutyNow.has(id);
      return { ...host, ...handover, ...(duty && { auto: true }), duty, since: host.since + handoverSince };
    };
  }

  const auto = autoHandover({ store, sizes: transcripts, settings: handoverSettings,
    handOver, hostFor, hostOf, holdSession, writeNote, onFork: options.onFork });

  const offered = () => agents.read().filter(({ id }) => id !== liaisonAgent);
  const templates = () => ({
    agents: offered().map(({ id, name, note, callable }) => ({ id, name, note, callable: callable === true })),
    harnesses: candidateHarnesses,
  });

  function agentsToName(session: Session): SessionAgents {
    const refused = startRefusal(session);
    if (refused) return { agents: [], refused };
    return { agents: offered().map(({ id, name, note }) => ({ id, name, note })) };
  }

  /** The agents a session may start by itself; a file that does not read is told on the page of the agents. */
  function agentsFor(session: Session): Agent[] {
    if (session.kind || session.dispatch || session.startedBy || editsDraft(session) || session.agent?.id === liaisonAgent) return [];
    try { return agents.read().filter(agent => settingsOf(agent).callable && agent.id !== session.agent?.id); }
    catch { return []; }
  }

  function agentNamed(wanted: unknown): Agent {
    const all = offered(), known = all.find(({ id }) => id === wanted), found = known ? [known] : all.filter(({ name }) => name === wanted);
    if (found.length === 1) return found[0]!;
    if (found.length) throw refused(409, `有几个「${wanted}」，写编号。${found.map(({ id, name }) => `${name}（${id}）`).join('；')}`);
    const { agents: listed, harnesses } = templates();
    throw refused(404, `${wanted === undefined ? '写明 --agent 或 --harness' : `没有智能体「${wanted}」`}。现在有：${
      listed.map(({ id, name, note }) => `${name}（${note || id}）`).join('；')}${wanted === undefined ? `。Harness：${harnesses.join('、')}` : ''}`);
  }

  /** The project a started agent works on, as `AIHub/name`; a command names it by its name alone. */
  async function projectFor(session: Pick<Session, 'agent' | 'cwd' | 'dispatch' | 'butler'> & { id?: string }, wanted: unknown) {
    const at = registry?.of(session.cwd), bound = at ? await registry!.projects(at) : [];
    if (wanted === undefined) {
      const resolved = sessionProject(session, { stepOf: options.stepOf, workspaceProjects: () => bound });
      return resolved ?? (bound.length === 1 ? bound[0] : undefined);
    }
    const names = bound.map(key => key.slice(key.indexOf('/') + 1)), found = bound.find(key => key === wanted) ?? bound[names.indexOf(String(wanted))];
    if (!found) throw refused(404, `这个工作空间没绑项目「${wanted}」。绑了的：${names.join('、') || '一个都没有'}`);
    return found;
  }

  /** A session another one starts, in its directory. `--harness` with no agent opens an ordinary one. */
  async function startFrom(_principal: Principal, id: string, { agent: wanted, harness, model, effort, project, text }: Record<string, unknown> & { text: string }) {
    const parent = store.sessions.get(id)!, above = accessOf(parent);
    const why = startRefusal(parent);
    if (why) throw refused(403, why);
    if (harness !== undefined && !isHarness(harness)) throw refused(400, `没有这个 Harness：${harness}`);
    const agent = wanted === undefined && harness ? undefined : agentNamed(wanted);
    if (!agent && project !== undefined) throw refused(400, '--project 要和 --agent 一起写。');
    if (!text.trim()) throw refused(400, '--text 要写明任务');
    const picksFor = (on: Harness) => {
      const chosen = model === undefined ? undefined : candidatePicksOf({ harness: on, model: String(model), effort: '' })?.requested.model, picks = readPicks({ model: chosen, effort }, on);
      if (!picks || (model !== undefined && !chosen)) throw refused(400, '模型或 Effort 写得不对。');
      return picks;
    };
    let models = agent?.models ?? [];
    const first = harness ?? models[0]?.harness;
    if (agent && first && (harness ?? model ?? effort) !== undefined) {
      const picks = picksFor(first), at = models.findIndex(row => row.harness === first && (!picks.model || sameModel(choiceOf(row).requested?.model, picks.model)));
      const [head = { harness: first }, ...behind] = at < 0 ? [] : models.slice(at);
      models = [{ ...head, ...picks }, ...behind];
    }
    const { harness: on, start, place } = agent ? await agentStart({ ...agent, models }, await projectFor(parent, project), above)
      : { ...await harnessStart(harness!, undefined), place: undefined };
    const picks = models.length ? {} : picksFor(on);
    const access = strictest(start.access ?? allowAll, above ?? allowAll);
    const cannot = offline(on, access);
    if (cannot) throw refused(409, cannot);
    const child = store.create(on, parent.cwd, { ...start, ...((picks.model || picks.effort) && { requested: { ...(!picks.model && start.requested), ...picks } }),
      access, public: false, startedBy: id });
    began(child, place);
    const title = Array.from(text.trim().split(/[。：；！？\n]/u)[0]!).slice(0, 40).join('').trim();
    if (validTitle(title)) store.update(child, { title });
    return child;
  }

  function refuseWorkflowStart(id: string): void {
    const why = workflowRefusal(store.sessions.get(id)!);
    if (why) throw refused(403, why);
  }

  const archiving = new Map<string, Promise<unknown>>();
  const started = (id: string) => [...store.sessions.values()].filter(row => row.startedBy === id && (!row.archived || archiving.has(row.id)));
  type OpenTasks = (id: string) => string[];
  const waited = (id: string, openTasks: OpenTasks) => started(id).filter(row => openTasks(row.id).length).map(calledOf);

  async function stopStarted(id: string, stopOne: (id: string) => Promise<unknown>, openTasks?: OpenTasks): Promise<void> {
    const stop = ({ id }: Session) => archiving.get(id) ?? stopOne(id);
    const again = (row: Session, tasks: string[]): Promise<unknown> => stop(row).catch(error => {
      process.stderr.write(`${row.id}: ${errorText(error)}\n`);
      setTimeout(() => {
        const has = started(id).find(({ id }) => openTasks!(id).some(task => tasks.includes(task)));
        if (has) void again(has, tasks);
      }, 1_000).unref();
    });
    if (openTasks) return void await Promise.all(started(id).map(row => again(row, openTasks(row.id))));
    const left = await Promise.all(started(id).map(row => stop(row).then(() => [],
      (error: unknown) => [`「${calledOf(row)}」没停下：${error instanceof PfError ? error.detail : errorText(error)}`])));
    if (left.flat().length) throw refused(409, left.flat().join('\n'));
  }

  const ending = (item: Session, act: () => Promise<void>, why?: string) => item.startedBy && options.onEnding ? options.onEnding(item, act, why) : act();

  /** One of the sessions this one started, by address, id or name. */
  function startedNamed(id: string, wanted: string): { id: string; name: string } {
    const all = started(id).filter(row => !archiving.has(row.id)), known = store.heir(wanted.replace(/^agent:|@localhost$/gu, ''));
    const list = (rows: Session[]) => rows.map(row => `${calledOf(row)}（agent:${row.id}@localhost）`).join('；');
    if (!all.length) throw refused(404, '你没有派出去的会话。');
    const found = all.filter(row => row.id === known || calledOf(row) === wanted);
    if (!found.length) throw refused(404, `你派出去的会话里没有「${wanted}」。现在有：${list(all)}`);
    if (found.length > 1) throw refused(409, `有几个「${wanted}」，写地址。${list(found)}`);
    return { id: found[0]!.id, name: calledOf(found[0]!) };
  }

  async function archive(item: Session): Promise<void> {
    refuseChanging(item.id, '归档');
    store.update(item, { archived: true });
    const archived = archiving.get(item.id) ?? ending(item, () => stopFor(item.id, '归档').catch(error => {
      store.update(item, { archived: undefined });
      throw error;
    }), '会话已归档，没做完。').finally(() => archiving.delete(item.id));
    archiving.set(item.id, archived);
    await archived;
  }

  async function archiveStarted(item: Session): Promise<void> {
    const sent = started(item.id);
    await Promise.allSettled(sent.map(archive));
    const left = sent.filter(row => !row.archived);
    if (left.length) {
      throw refused(504, `会话已归档，但它派出去的${left.map(row => `「${calledOf(row)}」`).join('')}没停下、没有归档，可以在列表里单独归档。`,
        { ok: false, outcome: 'refused' });
    }
  }

  function removeUnused(_principal: Principal, { id }: Ref) {
    const item = store.sessions.get(id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const host = hostOf(id);
    const status = host?.status();
    if (status?.running || status?.awaitingInput || host?.held || handOver.changing(id)) {
      throw refused(409, '会话正在运行，不能删除。', { ok: false, outcome: 'refused' });
    }
    if (item.agent?.id === liaisonAgent) throw refused(409, '联络员不能删除。', { ok: false, outcome: 'refused' });
    if (!store.unused(item)) throw refused(409, '会话已有消息，不能删除。', { ok: false, outcome: 'refused' });
    drop(id);
    return { ok: true, sessionId: id };
  }

  async function patch(_principal: Principal, input: Record<string, unknown> & Ref) {
    const keys = Object.keys(input).filter(key => key !== 'id');
    if (keys.length !== 1 || !['name', 'archived', 'public', 'pinned', 'seenAt'].includes(keys[0]!)) {
      throw refused(400, '请只修改会话名称、归档状态、是否公开、是否固定或已读位置中的一项。', { ok: false, outcome: 'refused' });
    }
    const item = store.sessions.get(input.id);
    if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    requireWorkflowHostSession(_principal, item);
    const key = keys[0]!;
    if (key === 'name') {
      if (typeof input.name !== 'string') throw refused(400, '会话名称无效。', { ok: false, outcome: 'refused' });
      const name = input.name.trim();
      if (name && !validTitle(name)) throw refused(400, `会话名称须为一行文字，最多 ${maxSessionTitle} 个字符。`, { ok: false, outcome: 'refused' });
      if ((name || undefined) !== item.title) store.update(item, { title: name || undefined });
    } else if (key === 'archived') {
      if (typeof input.archived !== 'boolean') throw refused(400, '归档状态无效。', { ok: false, outcome: 'refused' });
      if (!input.archived && item.archived === true && item.kind === 'workflow' && !existsSync(item.cwd)) {
        throw refused(409, '工作流已删除，归档会话不能恢复。', { ok: false, outcome: 'refused' });
      }
      if (input.archived && !item.archived) {
        await archive(item);
        await archiveStarted(item);
      } else if (!input.archived && item.archived) {
        const first = postOf(item), last = present(item.id);
        if (first && last && store.heir(first) === last.id) agents.post(item.agent!.id, placeOf(item.cwd), last.id);
        store.update(item, { archived: undefined, handedTo: undefined, shortSince: undefined });
      }
    } else if (key === 'public') {
      if (typeof input.public !== 'boolean') throw refused(400, '公开状态无效。', { ok: false, outcome: 'refused' });
      if (item.agent?.id === liaisonAgent) throw refused(409, '联络员一直公开给队友，不能改。', { ok: false, outcome: 'refused' });
      if (!mayBePublic(item)) throw refused(409, '步骤会话和工作流会话不能公开。', { ok: false, outcome: 'refused' });
      const next = input.public === publicByDefault() ? 'host' : input.public;
      if (next !== item.public) store.update(item, { public: next });
    } else if (key === 'pinned') {
      if (typeof input.pinned !== 'boolean') throw refused(400, '固定状态无效。', { ok: false, outcome: 'refused' });
      if (input.pinned !== Boolean(item.pinnedAt)) store.update(item, { pinnedAt: input.pinned ? Date.now() : undefined });
    } else {
      const at = input.seenAt;
      if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0) throw refused(400, '已读位置无效。', { ok: false, outcome: 'refused' });
      const seenAt = Math.min(at, Date.now());
      if (seenAt > (item.seenAt ?? 0)) store.update(item, { seenAt });
    }
    return { ok: true, sessionId: item.id, name: calledOf(item), archived: item.archived === true,
      ...(publicSessions()(item) && { public: true }), ...(item.seenAt !== undefined && { seenAt: item.seenAt }) };
  }

  async function erase(principal: Principal, { id, removeWorktrees }: Ref & { removeWorktrees: boolean }) {
    if (store.sessions.get(id)?.agent?.id === liaisonAgent) throw refused(409, '联络员不能删除。', { ok: false, outcome: 'refused' });
    for (const stretch of store.stretches(id)) {
      const item = store.sessions.get(stretch);
      if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
      let remove = async () => {};
      await ending(item, async () => { remove = await eraseStretch(principal, item, removeWorktrees); }, '会话已删除，没做完。');
      await remove();
    }
    return { ok: true, sessionId: id };
  }

  /** The checks and the removal run without awaiting, so a prompt that started meanwhile refuses the delete. */
  async function eraseStretch(_principal: Principal, item: Session, removeWorktrees: boolean): Promise<() => Promise<void>> {
    const { id } = item;
    requireWorkflowHostSession(_principal, item);
    await stopFor(id, '删除');
    if (removeWorktrees && item.harness === 'pi') {
      const roots = worktreeRoots();
      for (const { agentId } of await piSessionWorktrees(id, roots)) {
        try { await removePiSubagentWorktree(id, agentId, roots); }
        catch (error) {
          if (error instanceof PfError) throw refused(409, `会话未删除：${error.detail}`, { ok: false, outcome: 'refused' });
          throw error;
        }
      }
    }
    const transcript = item.harness === 'claude' ? (await claudeTranscript(id, claudeConfigDir()).catch(() => undefined))?.path : undefined;
    const thread = item.harness === 'codex' ? (await codexThread(store.runtimeDir(id)))?.threadId : undefined;
    if (store.sessions.get(id) !== item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
    if (sessionBusy(id)) throw refused(409, '会话又开始运行，未删除，请重试。', { ok: false, outcome: 'refused' });
    if (transcript) {
      try { unlinkSync(transcript); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw refused(500, '无法删除 Claude Code 的会话文件，会话未删除。', { ok: false, outcome: 'refused' });
      }
    }
    store.update(item, { archived: true });
    return async () => {
      const at = Date.now();
      if (item.handedTo && postOf(item) === id) agents.post(item.agent!.id, placeOf(item.cwd), item.handedTo);
      for (const row of store.sessions.values()) {
        if (row.handedTo !== id) continue;
        recordTurnLink(options.state, row.id, id, at);
        store.update(row, { handedTo: item.handedTo });
      }
      if (item.handedTo) recordTurnLink(options.state, id, item.handedTo, at);
      drop(id);
      if (item.harness === 'pi') await removePiBackground(id).catch(() => undefined);
      // Codex keeps a thread that a fork still reads from.
      const binary = thread && await codexBinary();
      if (binary) await deleteCodexThread(binary, thread).catch(() => undefined);
    };
  }

  async function background(_principal: Principal, call: {
    session: Session; task: string; part: string; method: string; tail?: string; maxBytes?: string; before?: string;
    body?: () => Promise<unknown>; verify(): void;
  }) {
    const { session, task: taskId, part, method, verify, body } = call;
    const { id } = session;
    requireWorkflowHostSession(_principal, session);
    if ((session.harness === 'claude' && (part === 'transcript' || part === 'detach')) || (session.harness === 'antigravity' && part === 'transcript') ||
        ((session.harness === 'claude' || session.harness === 'codex') && (part === 'output' || part === 'stop'))) {
      if (part === 'detach') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个子 agent。');
        await hostFor(session).detachAgent(taskId);
        return { ok: true };
      }
      if (part === 'stop') {
        if (method !== 'POST') throw refused(405, 'Method not allowed.');
        verify();
        if (!backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
        await hostFor(session).stopBackground(taskId);
        return { ok: true };
      }
      if (method !== 'GET') throw refused(405, 'Method not allowed.');
      const tail = call.tail;
      if (tail !== undefined && (!/^\d{1,4}$/.test(tail) || Number(tail) > piTranscriptRows)) throw refused(400, 'Invalid tail.');
      verify();
      if (part === 'output' && !backgroundId(taskId)) throw refused(404, '找不到这个后台任务。');
      if (session.harness === 'antigravity') {
        if (!store.agentTool(id, taskId)) throw refused(404, '找不到这个子 agent 的记录。');
        return agyBackgroundTranscript(taskId, Number(tail) || undefined);
      }
      return part === 'output' ? await (hostOf(id) ?? hostFor(session)).backgroundOutput(taskId)
        : await claudeBackgroundTranscript(id, taskId, Number(tail) || undefined);
    }
    if (session.harness !== 'pi' || part === 'detach') throw refused(404, 'Session not found.');
    if (part === 'worktree') {
      if (method !== 'GET' && method !== 'POST') throw refused(405, 'Method not allowed.');
      if (method === 'GET') {
        const view = await piSubagentWorktree(id, taskId, worktreeRoots());
        verify();
        return view;
      }
      verify();
      const input = await body?.() as Record<string, unknown> | undefined;
      if (input?.action !== 'remove' || Object.keys(input ?? {}).length !== 1) {
        throw refused(400, 'Expected {"action": "remove"}.', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await removePiSubagentWorktree(id, taskId, worktreeRoots()) };
    }
    if (part === 'steer') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const message = steerMessage(await body?.() as Record<string, unknown>);
      const task = hostOf(id)?.runningBackground(taskId);
      if (task?.kind !== 'agent' || task.steerable !== true) {
        throw refused(409, '子 agent 已经结束或不接受插话。', { ok: false, outcome: 'refused' });
      }
      return { ok: true, ...await steerPiSubagent(id, taskId, message) };
    }
    if (part === 'stop') {
      if (method !== 'POST') throw refused(405, 'Method not allowed.');
      verify();
      const task = hostOf(id)?.runningBackground(taskId);
      if (task?.kind !== 'bash' && task?.kind !== 'agent') {
        throw refused(409, '任务已经结束，无需停止。', { ok: false, outcome: 'refused' });
      }
      await stopPiBackground(id, taskId, task.kind);
      return { ok: true };
    }
    if (method !== 'GET') throw refused(405, 'Method not allowed.');
    const count = (name: 'maxBytes' | 'before' | 'tail', max: number) => {
      const value = call[name];
      const number = value === undefined ? undefined : Number(value);
      if (number !== undefined && (!/^\d{1,12}$/.test(value!) || number > max)) throw refused(400, `Invalid ${name}.`);
      return number;
    };
    const result = part === 'output'
      ? await piBackgroundOutput(id, taskId, count('maxBytes', piOutputLimit) || piOutputLimit, count('before', Number.MAX_SAFE_INTEGER))
      : await piBackgroundTranscript(id, taskId, count('tail', piTranscriptRows) || piTranscriptRows);
    verify();
    return result;
  }

  async function worktrees(_principal: Principal, { session }: { session: Session }, verify: () => void) {
    requireWorkflowHostSession(_principal, session);
    const rows = session.harness === 'pi' ? await piSessionWorktrees(session.id, worktreeRoots()) : [];
    verify();
    return { worktrees: rows };
  }

  async function command(_principal: Principal, call: {
    session: Session; input: Record<string, unknown> & { type?: unknown }; images: readonly ImageAttachment[];
    sendId?: string; verify(): void; admitWrite(): void;
  }) {
    const { session, input, images, sendId, verify, admitWrite } = call;
    requireWorkflowHostSession(_principal, session);
    const noSwitch = input.type === 'prompt' && input.harness !== undefined ? switchRefusal(session) : undefined;
    if (noSwitch) throw refused(409, noSwitch, { accepted: false, reason: 'not-switched' });
    if (handOver.changing(session.id) && (input.type !== 'prompt' || input.harness === undefined) && !['get_harness_options', 'get_commands', 'abort', 'extension_ui_response'].includes(String(input.type))) {
      throw refused(409, '会话正在换 Harness，请稍后再试。', { accepted: false, reason: 'lifecycle' });
    }
    if (session.butler && !hostOf(session.id) && (input.editOf !== undefined || !['prompt', 'get_harness_options', 'get_commands', 'abort'].includes(String(input.type)))) throw notByPage();
    const host = hostFor(session);
    if (input.type === 'get_harness_options') {
      return await host.harnessOptions(input.catalog === true, verify);
    }
    await exited(session.id);
    if (registry?.deletedAt(session.cwd)) throw refused(409, removedText, { accepted: false });
    admitWrite();
    switch (input.type) {
      case 'get_commands':
        if (Object.keys(input).length !== 1) throw refused(400, 'get_commands takes no other field.', { accepted: false });
        return { ...await host.commands(verify) };
      case 'set_harness_options': {
        const now = await host.configureHarness(input.change, verify);
        chain.withdraw(session.id);
        return now;
      }
      case 'fork': {
        if (session.kind === 'workflow') throw refused(400, '工作流会话不能分叉。', { accepted: false });
        const facts = harnessFact(session.harness);
        if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support fork.`, { accepted: false });
        const { entryId } = input;
        if (!validId(entryId)) throw refused(400, 'Invalid fork point.', { accepted: false });
        const pending = host.fork(async forkVerify => forkSession(store, session, entryId as string, () => {
          verify();
          forkVerify();
        }, await codexBinary()));
        options.onFork?.(pending);
        const child = await pending;
        return { success: true, sessionId: child.id, harness: child.harness, cwd: child.cwd };
      }
      case 'handover': {
        const { text, harness = session.harness } = input;
        if (session.kind || editsDraft(session)) throw refused(400, '此会话不能交接。', { accepted: false });
        if (text === undefined) { auto.start(session); return { success: true }; }
        if (!messageText(text) || !text.trim() || !isHarness(harness)) throw refused(400, '交接说明是空的或太长，或没有这个 Harness。', { accepted: false });
        const pending = auto.own(session, text, harness);
        options.onFork?.(pending);
        const { id: sessionId, harness: on, cwd } = await pending;
        return { success: true, sessionId, harness: on, cwd };
      }
      case 'cancel_handover': await auto.cancel(session); return { success: true };
      case 'prompt': {
        if (session.handedTo) throw refused(409, '会话已交接给新会话。', { accepted: false, reason: 'lifecycle' });
        auto.goOn(session);
        const message = input.message;
        if (!messageText(message) || (!message.trim() && !images.length)) {
          throw refused(400, 'Prompt is empty or invalid.', { accepted: false });
        }
        if (session.butler && input.editOf === undefined) {
          refuseRetired(session);
          const taken = await options.spoken?.(session, { text: message, images: images.length > 0, queued: input.queued === true || input.streamingBehavior !== undefined,
            ...(typeof input.asked === 'number' && { asked: input.asked }) });
          if (taken) return { success: true, taken };
        }
        if (input.harness !== undefined) {
          const changed = (now: Session) => ({ success: true, sessionId: now.id, harness: now.harness, cwd: now.cwd });
          if (!isHarness(input.harness)) throw refused(400, '没有这个 Harness。', { accepted: false });
          if (sendId && store.stretches(session.id).some(id => store.sessions.get(id)!.switchedBy === sendId)) return changed(session);
          if (input.harness !== session.harness) {
            if (input.editOf !== undefined) throw refused(409, '正在编辑旧消息，不能换 Harness，先取消编辑。', { accepted: false, reason: 'not-switched' });
            const pending = handOver.change(session, input.harness, Array.isArray(input.stops) ? input.stops : undefined, { text: message, images, sendId }, verify);
            options.onFork?.(pending);
            const next = await pending.catch(error => { auto.idle(session.id); throw error; });
            auto.forget(session.id);
            chain.withdraw(session.id);
            options.onPrompt?.(next.id);
            return changed(next);
          }
        }
        if (chain.places.get(session.id)?.tried.length && store.unused(session)) host.note(skippedNote(session));
        if (input.editOf !== undefined) {
          const facts = harnessFact(session.harness);
          if (!facts.features.fork) throw refused(400, `${facts.displayName} does not support message edit.`, { accepted: false });
          if (!validId(input.editOf) || input.streamingBehavior !== undefined) throw refused(400, 'Invalid message to edit from.', { accepted: false });
          const rowId = input.editOf;
          await host.edit(message, images, rowId, async () => rewindSession(store, session, rowId, message, await codexBinary()), verify, sendId);
        } else if (input.streamingBehavior === undefined) {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}), source: 'user' });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else if (input.streamingBehavior === 'steer' || input.streamingBehavior === 'followUp') {
          const result = await admit({ id: session.id, text: message, images, ...(sendId ? { sendId } : {}),
            source: 'user', mode: input.streamingBehavior });
          if (result.outcome === 'deferred') throw admissionDeferredFailure(result);
          if (result.outcome === 'refused') throw admissionFailure(result);
        } else throw refused(400, 'Invalid prompt delivery mode.', { accepted: false });
        options.onPrompt?.(session.id);
        return { success: true };
      }
      case 'resume': await host.resume(); return { success: true };
      case 'reload':
        if (session.kind || !reloadable(session.harness)) throw refused(400, '此会话不能重新加载插件和 MCP。', { accepted: false });
        await host.reload(verify);
        return { success: true };
      case 'abort': {
        const now = store.sessions.get(await settled(session.id))!, stop = async () => hostOf(now.id)?.abort();
        await ending(now, stop);
        return { success: true };
      }
      case 'next_model': {
        const { id: sessionId, harness, cwd } = await press(session);
        return { success: true, sessionId, harness, cwd };
      }
      case 'extension_ui_response':
        if (!validId(input.id)) throw refused(400, 'Invalid input request ID.');
        await host.answer(input.id as string, input);
        return { success: true };
      default: throw refused(400, 'Unsupported session command.', { accepted: false });
    }
  }

  const agentTimers = createAgentTimers(options.state, {
    agent: id => agents.read().find(row => row.id === id),
    async open({ agent, workspace, project, timer }) {
      if (registry && (!registry.of(workspace) || registry.deletedAt(workspace))) throw refused(409, '工作空间已注销');
      const onDuty = agents.read().find(row => row.id === agent)?.onDuty === true;
      const bound = !onDuty && project !== undefined ? await projectFor({ cwd: workspace }, project) : undefined;
      const opened = await ensure({ kind: 'user' }, { agent, cwd: workspace, ...(bound && { project: bound }) }, timer);
      return { sessionId: opened.sessionId, onDuty: 'onDuty' in opened && opened.onDuty === true };
    },
    async sendPrompt(sessionId, text, sendId) {
      await command({ kind: 'user' }, {
        session: store.sessions.get(sessionId)!,
        input: { type: 'prompt', message: text },
        images: [],
        sendId,
        verify() {},
        admitWrite() {},
      });
    },
    admitDuty(sessionId, text, sendId, wake) {
      const session = store.sessions.get(sessionId);
      if (!session) return { outcome: 'refused', detail: '值守会话已删除。' };
      if (registry?.deletedAt(session.cwd)) return { outcome: 'refused', detail: removedText };
      const host = wake ? hostFor(session) : hostOf(sessionId);
      if (!host || (!wake && host.gone)) return { outcome: 'refused', detail: '值守会话已停止。' };
      const result = admit({ id: sessionId, text, sendId, source: 'user' });
      if (result instanceof Promise || result.outcome === 'deferred') return { outcome: 'deferred' };
      if (result.outcome === 'refused') return { outcome: 'refused', detail: result.detail ?? result.reason };
      options.onPrompt?.(sessionId);
      return { outcome: 'accepted', submitted: result.turn.submitted };
    },
    onAvailable: (sessionId, listener) => onAvailable(sessionId, 'user', listener),
    echoed: (sessionId, sendId) => store.turns(sessionId).some(turn => turn.requestId === sendId),
    sessionState(sessionId) {
      const id = store.heir(sessionId);
      const session = store.sessions.get(id);
      if (!session) return { id, exists: false };
      const host = hostOf(id);
      const status = host?.status();
      return {
        id,
        exists: true,
        archived: session.archived === true,
        awaiting: status?.awaitingInput === true,
        busy: sessionBusy(id) || Boolean(handOver.childAtWork(session)),
        unfinished: session.doing !== undefined,
        runningOpener: status?.running ? host?.opener : undefined,
      };
    },
    onChange: () => options.onChange?.(),
  });

  const readAgents = () => ({ ...agentDrafts.read(), timers: agentTimers.view() });

  /** One found too long when 长期值守 is switched on may be at rest already. */
  async function changeAgent(principal: Principal, input: Record<string, unknown>) {
    if (input.action === 'timers') {
      agentTimers.save(input.id, input.on, input.timers);
      return readAgents();
    }
    const before = onDuty(), reply = await agentDrafts.change(principal, input);
    if (input.action === 'delete' && typeof input.id === 'string') agentTimers.remove(input.id);
    for (const id of onDuty()) if (!before.has(id)) auto.idle(id);
    options.onChange?.();
    return { ...reply, timers: agentTimers.view() };
  }

  const liaison = () => present(postOf({ agent: { id: liaisonAgent, name: '', prompt: '' }, cwd: workspaceRoot() }));
  function reader(id: string): Session | undefined {
    const session = store.sessions.get(store.heir(id));
    if (!session || session.kind || session.dispatch || session.archived || editsDraft(session) || session.agent?.id === liaisonAgent) return undefined;
    return registry?.disabledAt(session.cwd) || registry?.deletedAt(session.cwd) ? undefined : session;
  }

  function archiveUnfinishedHeirs(): void {
    const now = liaison()?.id;
    if (!now) return;
    for (const session of store.sessions.values()) {
      const heir = session.agent?.id === liaisonAgent && session.id !== now && !session.archived;
      if (heir) store.update(session, { archived: true, inFlight: false });
    }
  }
  archiveUnfinishedHeirs();

  return { liaison, reader, agents: { ...agentDrafts, read: readAgents, change: changeAgent }, skills, busyHolds, stopInside, rows, ensure, templates, startFrom, projectFor, refuseWorkflowStart, startedNamed, stopStarted, waited, removeUnused, patch, erase, background, worktrees, command, chain, handovers: auto, changing: handOver.changing,
    agentsFor, agentsToName, archiveStarted, firstHarness, childAtWork: handOver.childAtWork, forgetSeen: (id: string) => { seenSince.delete(id); },
    isOnDuty: (id: string) => onDuty().has(id), startTimers: agentTimers.start, stopTimers: agentTimers.stop, checkTimers: agentTimers.tick };
}
