import { existsSync, unlinkSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { failure as refused, PfError } from '@polyforge/kernel';
import { candidateHarnesses, candidatePicksOf, harnessEfforts, harnessLabel, matchWorkspace, readPicks, sameModel, taskDeleted, type Agent, type AgentModel, type SessionAgents } from '@polyforge/contract';
import { claudeConfigDir, readHandoverSettings } from '@polyforge/settings/host';
import { isHarness, maxSessionTitle, validId, validTitle, type Harness, type Session, type SessionStore } from '../store.ts';
import { sessionProject } from '../dashboard/project.ts';
import { recordTurnLink } from '../turn-record.ts';
import { agyNetworkRefusal, allowAll, presets, strictest, type PresetId } from '../access/index.ts';
import { settingsOf } from '../agent-drafts.ts';
import { createAgents, liaisonAgent, promptOf } from '../agents.ts';
import { isInternalSession, isTryout } from '../internal-session.ts';
import { readCatalog } from '../session-defaults.ts';
import { startRefusal, workflowRefusal } from '../refusals.ts';
import { projectPromptSuffix } from '../adapters/session-rules.ts';
import { claudeTranscript } from '../adapters/claude-fork.ts';
import { codexThread, deleteCodexThread } from '../adapters/codex-threads.ts';
import { removePiBackground } from '../pi-background.ts';
import { piSessionWorktrees, removePiSubagentWorktree } from '../pi-worktree.ts';
import { TranscriptSizes } from '../transcript-size.ts';
import { autoHandover } from './auto-handover.ts';
import { createBackground } from './background.ts';
import { carry } from '../carry.ts';
import { createCommand } from './command.ts';
import { handover } from './handover.ts';
import { lines, modelChain, modelName, same, type Choice, type Place } from './model-chain.ts';
import { mayBePublic, type Sharing } from './sharing.ts';
import { createStarted } from './started.ts';
import { cloneSessionForModel, createAgentTriggers, sessionTriggers } from './listeners.ts';
import { createLibraryDrafts, resolveSessionCwd } from './tryout.ts';
import { requireWorkflowHostSession, type Principal, type Ref, type SessionOptions, type Turns } from './turns.ts';

export function createPages(options: SessionOptions, store: SessionStore,
  { admit, deliver, drop, holdSession, hostFor, onAvailable, refuseRetired, notByPage, hostOf, sessionBusy, exited, switching, settled, writeNote, say, accessOf }: Pick<Turns, 'admit' | 'deliver' | 'drop' | 'holdSession' | 'hostFor' | 'onAvailable' | 'refuseRetired' | 'notByPage' | 'hostOf' | 'sessionBusy' | 'exited' | 'switching' | 'settled' | 'writeNote' | 'say' | 'accessOf'>,
  { publicByDefault, publicSessions }: Sharing,
  harnessAvailable: (harness: Harness) => Promise<boolean>) {
  const workspaceRoot = () => (typeof options.workspace === 'function' ? options.workspace() : options.workspace);
  const registry = options.workspaces;
  const agents = createAgents(options.state, adopt, store);
  try { agents.settleVersions(); } catch { /* the page of the agents says why */ }
  const { agentDrafts, skills, tryouts } = createLibraryDrafts({
    options, store, agents, agentStart, firstHarness, harnessAvailable, patch, hostFor, stopFor, named: s => named(s),
    eraseDirect: (p, id) => erase(p, { id, removeWorktrees: false }, true),
    resolveCwd: raw => resolveSessionCwd(raw, workspaceRoot(), registry),
    setPlace: (id, place) => chain.places.set(id, place),
  });
  const codexBinary = async () => (await options.adapters.codex?.taskLaunch?.())?.binary;
  const worktreeRoots = () => registry?.roots?.() ?? workspaceRoot();
  const removedText = '工作空间已移除，此会话只读：可以查看、复制，或另起新会话继续。';

  function busyHolds(path: string): string[] {
    const inside = [...store.sessions.values()]
      .filter(session => !isTryout(session) && matchWorkspace([{ path }], session.cwd) !== undefined);
    const lines = inside.flatMap(session => {
      const host = hostOf(session.id);
      const status = host?.status();
      const title = Array.from(session.firstMessage ?? '新会话').slice(0, 40).join('');
      return (status?.running || status?.awaitingInput || host?.held || host?.backgroundRunning)
        ? [`会话「${title}」正在运行，请先停止。`] : [];
    });
    const terminals = options.busyOutside?.(path);
    return terminals ? [...lines, `有 ${terminals} 个终端开在此目录，请先关闭。`] : lines;
  }

  function refuseChanging(id: string, action: '移除' | '归档' | '删除'): void {
    if (handOver.changing(id)) throw refused(409, `会话正在换 Harness，请稍后再${action}。`, { ok: false, outcome: 'refused' });
  }

  async function stopFor(id: string, action: '移除' | '归档' | '删除'): Promise<void> {
    refuseChanging(id, action);
    auto.forget(id);
    await hostOf(id)?.stopFor(action);
  }

  async function stopInside(path: string): Promise<void> {
    const inside = [...store.sessions.values()].filter(session => matchWorkspace([{ path }], session.cwd) !== undefined);
    await Promise.all(inside.map(session => (isTryout(session)
      ? tryouts.eraseById({ kind: 'user' }, session.id)
      : stopFor(session.id, '移除'))));
  }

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

  const running = (id: string) => hostOf(id)?.status().running === true || switching(id);

  function rows(_principal: Principal) {
    const isOutdated = outdatedLiaison();
    const root = workspaceRoot(), isPublic = publicSessions(), handoverOf = auto.states(), duty = onDuty();
    const places = new Map<string, { workspace: string | null; deleted?: string }>();
    const runningSessionIds: string[] = [];
    const awaitingSessionIds: string[] = [];
    const backgroundSessionIds: string[] = [];
    const workingSince: Record<string, number> = {};
    const sessions = [...store.sessions.values()].filter(session => !session.kind && session.dispatch !== 'step' && !session.taking && !isInternalSession(session)).sort((a, b) => b.createdAt - a.createdAt).map(session => {
      const host = hostOf(session.id);
      const status = host?.status();
      const since = host?.workingSince;
      const offer = running(session.id) ? undefined : chain.offer(session.id);
      if (running(session.id)) runningSessionIds.push(session.id);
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
        workspace,
        general: session.cwd === root,
        ...named(session),
        ...(session.timer && { timed: true as const }),
        ...(session.event && { event: true as const }),
        ...(store.latestStretch(session.id) !== session.id && { continued: true }),
        ...(duty.has(session.id) && { onDuty: true }),
        ...(handover && { handover }),
        ...(store.blank(session) && { blank: true }),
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
    start: (old, choice) => cloneSessionForModel(store, old, choice),
    onDone: (session, doing) => triggers.api.consumedBy(session.id, doing),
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
    const working = projectPromptSuffix(project);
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
      ...(replaced?.agent && { agent: replaced.agent, access: replaced.access }), ...sessionTriggers(replaced) } };
  }

  async function ensure(_principal: Principal, input: Record<string, unknown>, opener?: { timer?: string; event?: string }) {
    if (input.tryout !== undefined) return await tryouts.ensure(_principal, input);
    if (input.skill !== undefined) return await skills.ensure(_principal, input.skill);
    if (input.draft !== undefined) return await agentDrafts.ensure(_principal, input.draft);
    if (store.sessions.get(input.replaces as string)?.agent?.id === liaisonAgent) throw refused(409, '联络员只有一个，不能另开一个来替它。');
    if (input.agent === undefined && !isHarness(input.harness)) throw refused(400, 'Expected ensure_session and a supported harness.');
    const cwd = input.agent === liaisonAgent ? workspaceRoot() : resolveSessionCwd(input.cwd, workspaceRoot(), registry);
    const agent = input.agent === undefined ? undefined : agents.read().find(row => row.id === input.agent), where = placeOf(cwd);
    const found = () => agent && present(postOf({ agent, cwd }));
    const begun = found() ? undefined : input.agent === undefined ? { ...await harnessStart(input.harness as Harness, input.replaces), place: undefined } : await agentStart(agent, input.project as string | undefined);
    const existing = found();
    if (existing) return { success: true, sessionId: existing.id, harness: existing.harness, cwd: existing.cwd, ...named(existing), onDuty: true, existing: true };
    const { harness, start, place } = begun!, duty = agent?.onDuty || onDuty().has(input.replaces as string);
    const created = store.create(harness, cwd, { ...start, ...(!duty && sessionTriggers(opener)) });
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
    takingFrom: (old, harness) => ({ ...options.initialOptions?.(harness), access: old.access, agent: old.agent, taking: old.id, ...sessionTriggers(old),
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
    if (session.kind || session.dispatch || session.startedBy
      || isInternalSession(session) || session.agent?.id === liaisonAgent) return [];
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

  const { waited, stopStarted, ending, startedNamed, archive, archiveStarted } = createStarted({
    options, store, calledOf, refuseChanging, stopFor,
  });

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
      if (!mayBePublic(item)) {
        const msg = isInternalSession(item) ? '内部会话不能公开。' : '步骤会话和工作流会话不能公开。';
        throw refused(409, msg, { ok: false, outcome: 'refused' });
      }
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

  async function erase(principal: Principal, { id, removeWorktrees }: Ref & { removeWorktrees: boolean }, bypassTryout = false) {
    if (!bypassTryout && store.sessions.get(id)?.tryout) return await tryouts.eraseById(principal, id);
    if (store.sessions.get(id)?.agent?.id === liaisonAgent) throw refused(409, '联络员不能删除。', { ok: false, outcome: 'refused' });
    for (const stretch of store.stretches(id)) {
      const item = store.sessions.get(stretch);
      if (!item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
      let remove = async () => {};
      await ending(item, async () => { remove = await eraseStretch(principal, item, removeWorktrees); }, taskDeleted);
      await remove();
    }
    return { ok: true, sessionId: id };
  }

  /** The checks and the removal run without awaiting, so a prompt that started meanwhile refuses the delete. */
  async function eraseStretch(_principal: Principal, item: Session, removeWorktrees: boolean): Promise<() => Promise<void>> {
    const { id } = item;
    requireWorkflowHostSession(_principal, item);
    refuseChanging(id, '删除');
    const wasArchived = item.archived === true;
    if (!wasArchived) store.update(item, { archived: true });
    try {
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
      const transcript = item.harness === 'claude'
        ? (await claudeTranscript(id, claudeConfigDir()).catch(() => undefined))?.path
        : undefined;
      const thread = item.harness === 'codex' ? (await codexThread(store.runtimeDir(id)))?.threadId : undefined;
      if (store.sessions.get(id) !== item) throw refused(404, 'Session not found.', { ok: false, outcome: 'refused' });
      if (sessionBusy(id)) throw refused(409, '会话又开始运行，未删除，请重试。', { ok: false, outcome: 'refused' });
      if (transcript) {
        try { unlinkSync(transcript); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw refused(500, '无法删除 Claude Code 的会话文件，会话未删除。', { ok: false, outcome: 'refused' });
          }
        }
      }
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
        if (item.harness === 'pi') await removePiBackground(id, options.home).catch(() => undefined);
        // Codex keeps a thread that a fork still reads from.
        const binary = thread && await codexBinary();
        if (binary) await deleteCodexThread(binary, thread).catch(() => undefined);
      };
    } catch (error) {
      if (!wasArchived && store.sessions.get(id) === item) store.update(item, { archived: undefined });
      throw error;
    }
  }

  const background = createBackground({ store, hostFor, hostOf, worktreeRoots });

  async function worktrees(_principal: Principal, { session }: { session: Session }, verify: () => void) {
    requireWorkflowHostSession(_principal, session);
    const rows = session.harness === 'pi' ? await piSessionWorktrees(session.id, worktreeRoots()) : [];
    verify();
    return { worktrees: rows };
  }

  const command = createCommand({
    options, store, admit, hostFor, hostOf, exited, settled, refuseRetired, notByPage,
    handOver, auto, chain, codexBinary, removedText, skippedNote, press, ending,
  });

  const triggers = createAgentTriggers({
    options, store, agents, admit, hostFor, hostOf, onAvailable, sessionBusy, handOver, projectFor, ensure, erase, removedText, command,
  });
  const readAgents = () => ({ ...agentDrafts.read(), ...triggers.view() });
  /** One found too long when 长期值守 is switched on may be at rest already. */
  async function changeAgent(principal: Principal, input: Record<string, unknown>) {
    if (triggers.handle(input)) return readAgents();
    const before = onDuty();
    const reply = await agentDrafts.change(principal, input);
    if (input.action === 'delete' && typeof input.id === 'string') triggers.remove(input.id);
    for (const id of onDuty()) if (!before.has(id)) auto.idle(id);
    options.onChange?.();
    return { ...reply, ...triggers.view() };
  }

  const liaison = () => present(postOf({ agent: { id: liaisonAgent, name: '', prompt: '' }, cwd: workspaceRoot() }));
  function reader(id: string): Session | undefined {
    const session = store.sessions.get(store.heir(id));
    if (!session || session.kind || session.dispatch || session.archived) return undefined;
    if (isInternalSession(session) || session.agent?.id === liaisonAgent) return undefined;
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

  return {
    liaison, reader, agents: { ...agentDrafts, read: readAgents, change: changeAgent }, skills, agentStart, busyHolds, stopInside,
    rows, running, ensure, templates, startFrom, projectFor, refuseWorkflowStart, startedNamed, stopStarted, waited,
    removeUnused, patch, erase, background, worktrees, command, chain, handovers: auto, changing: handOver.changing,
    agentsFor, agentsToName, archiveStarted, firstHarness, childAtWork: handOver.childAtWork,
    forgetSeen: (id: string) => { seenSince.delete(id); }, isOnDuty: (id: string) => onDuty().has(id), ...triggers.api,
    cleanupTryouts: tryouts.cleanup, closeTryouts: tryouts.closeAll,
  };
}
