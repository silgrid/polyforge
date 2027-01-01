import { harnessLabel, type Agent } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { failure as refused } from '@polyforge/kernel';
import { authorizedCwd } from '@polyforge/settings/host';
import { skillTryoutPrompt } from '../adapters/session-rules.ts';
import { createAgentDrafts } from '../agent-drafts.ts';
import { createAgents, liaisonAgent } from '../agents.ts';
import { isTryout, tryoutAgentId, validTryoutKey, type TryoutKey } from '../internal-session.ts';
import { stopAllPiBackground } from '../pi-background.ts';
import { cleanupByMarkers } from '../runtime/proc/cleanup.ts';
import { createSkills } from '../skills.ts';
import { isHarness, type Harness, type Session, type SessionStore } from '../store.ts';
import type { Place } from './model-chain.ts';
import type { Principal, SessionOptions } from './turns.ts';

export function resolveSessionCwd(
  raw: unknown,
  root: string,
  registry: SessionOptions['workspaces'],
): string {
  const cwd = authorizedCwd('/', raw);
  if (!cwd) throw refused(403, 'Working directory must resolve inside the workstation workspace.');
  if (cwd !== root && (!registry?.of(cwd) || registry.protectedPath(cwd))) {
    throw refused(403, '会话只能建在工作空间或主机根目录。');
  }
  if (registry?.disabledAt(cwd)) throw refused(409, '工作空间已停用，请先在「设置 → 工作空间」启用。');
  return cwd;
}

type TryoutDeps = {
  options: SessionOptions;
  store: SessionStore;
  agentDrafts: ReturnType<typeof createAgentDrafts<Principal>>;
  skills: ReturnType<typeof createSkills<Principal>>;
  agentStart(agent: Agent | undefined, project?: string): Promise<{
    harness: Harness;
    place?: Place;
    start: Parameters<SessionStore['create']>[2];
  }>;
  firstHarness(): Promise<Harness | undefined>;
  harnessAvailable(harness: Harness): Promise<boolean>;
  resolveCwd(raw: unknown): string;
  named(session: Session): Record<string, unknown>;
  setPlace(id: string, place: Place): void;
  erase(principal: Principal, input: { id: string; removeWorktrees: boolean }): Promise<unknown>;
};

const projectSuffix = (project?: string): string => {
  if (!project) return '';
  const [hub, ...name] = project.split('/');
  return `\n\n这次做的项目：${name.join('/')}（AIHub：${hub}）。用户没说别的，就按它来；pf 命令要写项目时用它。`;
};

const systemPrincipal: Principal = { kind: 'user' };

export function createTryouts({
  options, store, agentDrafts, skills, agentStart, firstHarness, harnessAvailable,
  resolveCwd, named, setPlace, erase,
}: TryoutDeps) {
  function matching(kind: TryoutKey['kind'], id?: string): Session[] {
    return [...store.sessions.values()].filter(session =>
      session.tryout?.kind === kind && (id === undefined || session.tryout.id === id));
  }

  async function eraseMatching(principal: Principal, kind: TryoutKey['kind'], id?: string): Promise<void> {
    for (const session of matching(kind, id)) {
      if (!store.sessions.has(session.id)) continue;
      await erase(principal, { id: session.id, removeWorktrees: false }).catch(() => undefined);
    }
  }

  async function closeAll(): Promise<void> {
    for (const session of [...store.sessions.values()].filter(isTryout)) {
      if (!store.sessions.has(session.id)) continue;
      await erase(systemPrincipal, { id: session.id, removeWorktrees: false }).catch(() => undefined);
    }
  }

  async function stopOrphaned(session: Session): Promise<void> {
    if (session.harness === 'pi') {
      await stopAllPiBackground(session.id, options.home).catch(() => undefined);
    }
    await cleanupByMarkers([`${sessionMarker}=${session.id}`], 2_000).catch(() => undefined);
  }

  const startup = [...store.sessions.values()].filter(isTryout);
  const cleanupPromise = (async () => {
    for (const session of startup) {
      await stopOrphaned(session);
      if (!store.sessions.has(session.id)) continue;
      await erase(systemPrincipal, { id: session.id, removeWorktrees: false }).catch(() => undefined);
    }
  })();

  async function ensureAgent(principal: Principal, id: string, cwd: string, project?: string) {
    if (id === liaisonAgent) throw refused(409, '联络员不能试用。');
    const draft = agentDrafts.readForTryout(id);
    const synthetic: Agent = {
      id: tryoutAgentId,
      builtin: false,
      name: draft.name.trim() || '未命名',
      note: draft.note.trim(),
      prompt: draft.prompt,
      ...(draft.models && { models: draft.models }),
      ...(draft.access && { access: draft.access }),
      public: false,
    };
    const opening = (project && draft.openings?.[project]) || draft.opening || undefined;
    const { harness, start, place } = await agentStart(synthetic, project);
    await eraseMatching(principal, 'agent', id);
    const created = store.create(harness, cwd, { ...start, public: false, tryout: { kind: 'agent', id } });
    if (place) setPlace(created.id, place);
    return {
      success: true,
      sessionId: created.id,
      harness,
      cwd,
      ...named(created),
      ...(opening && { opening }),
    };
  }

  async function ensureSkill(principal: Principal, id: string, cwd: string, project?: string, wantedHarness?: unknown) {
    if (wantedHarness !== undefined && !isHarness(wantedHarness)) {
      throw refused(400, `没有这个 Harness：${wantedHarness}`);
    }
    const skill = skills.readForTryout(id);
    let harness: Harness | undefined;
    if (wantedHarness !== undefined) {
      if (!await harnessAvailable(wantedHarness)) {
        throw refused(409, `${harnessLabel(wantedHarness)} 尚未就绪，请查看模型设置中的安装状态。`);
      }
      harness = wantedHarness;
    } else {
      harness = await firstHarness();
    }
    if (!harness) throw refused(409, '没有可用的 Harness，请先在设置中安装');
    const defaults = options.initialOptions?.(harness);
    const prompt = skillTryoutPrompt(skill) + projectSuffix(project);
    await eraseMatching(principal, 'skill', id);
    const created = store.create(harness, cwd, {
      ...defaults,
      public: false,
      tryout: { kind: 'skill', id },
      agent: { id: tryoutAgentId, name: skill.name, ...(project && { project }), prompt },
    });
    return { success: true, sessionId: created.id, harness, cwd, ...named(created) };
  }

  async function ensure(principal: Principal, input: Record<string, unknown>) {
    if (!validTryoutKey(input.tryout)) throw refused(400, '试用请求无效。');
    const cwd = resolveCwd(input.cwd);
    const project = typeof input.project === 'string' && input.project ? input.project : undefined;
    if (input.tryout.kind === 'agent') return await ensureAgent(principal, input.tryout.id, cwd, project);
    return await ensureSkill(principal, input.tryout.id, cwd, project, input.harness);
  }

  return {
    ensure,
    eraseAgent: (principal: Principal, id: string) => eraseMatching(principal, 'agent', id),
    eraseSkill: (principal: Principal, id: string) => eraseMatching(principal, 'skill', id),
    cleanup: () => cleanupPromise,
    closeAll,
  };
}

export function createLibraryDrafts(
  deps: Omit<TryoutDeps, 'agentDrafts' | 'skills'> & {
    agents: ReturnType<typeof createAgents>;
    patch(principal: Principal, input: Record<string, unknown> & { id: string }): Promise<unknown>;
    hostFor(session: Session): { resume(): Promise<unknown> };
  },
) {
  let tryouts!: ReturnType<typeof createTryouts>;
  const drafts = {
    archive: (principal: Principal, id: string) => deps.patch(principal, { id, archived: true }),
    async restore(principal: Principal, id: string) {
      await deps.patch(principal, { id, archived: false });
      await deps.hostFor(deps.store.sessions.get(id)!).resume();
    },
    erase: (principal: Principal, id: string) => deps.erase(principal, { id, removeWorktrees: false }),
  };
  const agentDrafts = createAgentDrafts<Principal>({
    state: deps.options.state,
    agents: deps.agents,
    store: deps.store,
    start: deps.agentStart,
    ...drafts,
    eraseTryouts: (principal, id) => tryouts.eraseAgent(principal, id),
  });
  const skills = createSkills<Principal>({
    state: deps.options.state,
    skill: deps.options.skill,
    home: deps.options.home,
    store: deps.store,
    start: deps.agentStart,
    ...drafts,
    eraseTryouts: (principal, id) => tryouts.eraseSkill(principal, id),
  });
  tryouts = createTryouts({ ...deps, agentDrafts, skills });
  return { agentDrafts, skills, tryouts };
}
