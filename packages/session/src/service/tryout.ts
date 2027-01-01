import { harnessLabel, type Agent } from '@polyforge/contract';
import { sessionMarker } from '@polyforge/contract/host';
import { errorText, failure as refused, PfError } from '@polyforge/kernel';
import { authorizedCwd } from '@polyforge/settings/host';
import { projectPromptSuffix, skillTryoutPrompt } from '../adapters/session-rules.ts';
import { createAgentDrafts } from '../agent-drafts.ts';
import { createAgents, liaisonAgent } from '../agents.ts';
import { isTryout, tryoutAgentId, validTryoutKey, type TryoutKey } from '../internal-session.ts';
import { stopAllPiBackground } from '../pi-background.ts';
import { cleanupByMarkers, killGroup } from '../runtime/proc/cleanup.ts';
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
  stopFor(id: string, action: '注销' | '归档' | '删除' | '停下'): Promise<void>;
  eraseDirect(principal: Principal, id: string): Promise<unknown>;
};

const systemPrincipal: Principal = { kind: 'user' };
const draftKey = (kind: TryoutKey['kind'], id: string) => `${kind}:${id}`;

export async function cleanupOrphanedTryouts({
  store, home, log = console.error, eraseDirect,
  stopGroup = killGroup,
  sweepMarkers = cleanupByMarkers,
}: {
  store: SessionStore;
  home?: string;
  log?: (line: string) => void;
  eraseDirect(principal: Principal, id: string): Promise<unknown>;
  stopGroup?: (pgid: number, boundMs: number) => Promise<void>;
  sweepMarkers?: typeof cleanupByMarkers;
}): Promise<void> {
  const orphaned = [...store.sessions.values()].filter(isTryout);
  for (const session of orphaned) {
    const failures: string[] = [];
    if (session.harness === 'pi') {
      failures.push(...await stopAllPiBackground(session.id, home, stopGroup));
    }
    try {
      const marked = await sweepMarkers([`${sessionMarker}=${session.id}`], 2_000);
      if (marked.err) failures.push(marked.err.detail);
    } catch (err) {
      failures.push(errorText(err));
    }
    if (failures.length > 0) {
      log(`tryout cleanup kept ${session.id}: ${failures.join('; ')}`);
      continue;
    }
    if (!store.sessions.has(session.id)) continue;
    try {
      await eraseDirect(systemPrincipal, session.id);
    } catch (err) {
      if (!(err instanceof PfError && err.httpStatus === 404)) {
        log(`tryout cleanup failed to erase ${session.id}: ${errorText(err)}`);
      }
    }
  }
}

export function createTryouts({
  options, store, agentDrafts, skills, agentStart, firstHarness, harnessAvailable,
  resolveCwd, named, setPlace, stopFor, eraseDirect,
}: TryoutDeps) {
  const queues = new Map<string, Promise<void>>();

  function enqueue<T>(key: string, work: () => Promise<T>): Promise<T> {
    const prior = queues.get(key) ?? Promise.resolve();
    const result = prior.then(work, work);
    const settled = result.then(() => undefined, () => undefined);
    queues.set(key, settled);
    void settled.finally(() => {
      if (queues.get(key) === settled) queues.delete(key);
    });
    return result;
  }

  function matching(kind: TryoutKey['kind'], id?: string): Session[] {
    return [...store.sessions.values()].filter(session =>
      session.tryout?.kind === kind && (id === undefined || session.tryout.id === id));
  }

  async function eraseOne(principal: Principal, id: string): Promise<void> {
    if (!store.sessions.has(id)) return;
    await stopFor(id, '停下');
    if (!store.sessions.has(id)) return;
    try {
      await eraseDirect(principal, id);
    } catch (err) {
      if (!(err instanceof PfError && err.httpStatus === 404)) throw err;
    }
  }

  async function eraseMatching(principal: Principal, kind: TryoutKey['kind'], id: string): Promise<void> {
    for (const session of matching(kind, id)) {
      await eraseOne(principal, session.id);
    }
  }

  async function eraseDraft(
    principal: Principal,
    kind: TryoutKey['kind'],
    id: string,
    after?: () => void | Promise<void>,
  ): Promise<void> {
    await enqueue(draftKey(kind, id), async () => {
      await eraseMatching(principal, kind, id);
      await after?.();
    });
  }

  async function eraseById(principal: Principal, id: string): Promise<{ ok: true; sessionId: string }> {
    const tryout = store.sessions.get(id)?.tryout;
    if (!tryout) {
      await eraseOne(principal, id);
      return { ok: true, sessionId: id };
    }
    await enqueue(draftKey(tryout.kind, tryout.id), () => eraseOne(principal, id));
    return { ok: true, sessionId: id };
  }

  async function closeAll(): Promise<void> {
    for (const session of [...store.sessions.values()].filter(isTryout)) {
      try {
        await eraseById(systemPrincipal, session.id);
      } catch (err) {
        (options.log ?? console.error)(`tryout close failed ${session.id}: ${errorText(err)}`);
      }
    }
  }

  const cleanupPromise = cleanupOrphanedTryouts({
    store,
    home: options.home,
    log: options.log,
    eraseDirect,
  });

  async function ensureAgent(principal: Principal, id: string, rawCwd: unknown, project?: string) {
    if (id === liaisonAgent) throw refused(409, '联络员不能试用。');
    resolveCwd(rawCwd);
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
    const { harness, start, place } = await agentStart(synthetic, project);
    const cwd = resolveCwd(rawCwd);
    const latest = agentDrafts.readForTryout(id);
    const opening = (project && latest.openings?.[project]) || latest.opening || undefined;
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

  async function ensureSkill(principal: Principal, id: string, rawCwd: unknown, project?: string, wantedHarness?: unknown) {
    if (wantedHarness !== undefined && !isHarness(wantedHarness)) {
      throw refused(400, `没有这个 Harness：${wantedHarness}`);
    }
    resolveCwd(rawCwd);
    skills.readForTryout(id);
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
    const cwd = resolveCwd(rawCwd);
    const skill = skills.readForTryout(id);
    const defaults = options.initialOptions?.(harness);
    const prompt = skillTryoutPrompt(skill) + projectPromptSuffix(project);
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
    const { kind, id } = input.tryout;
    const project = typeof input.project === 'string' && input.project ? input.project : undefined;
    return await enqueue(draftKey(kind, id), () => (kind === 'agent'
      ? ensureAgent(principal, id, input.cwd, project)
      : ensureSkill(principal, id, input.cwd, project, input.harness)));
  }

  return {
    ensure,
    eraseById,
    eraseAgent: (principal: Principal, id: string, after?: () => void | Promise<void>) => eraseDraft(principal, 'agent', id, after),
    eraseSkill: (principal: Principal, id: string, after?: () => void | Promise<void>) => eraseDraft(principal, 'skill', id, after),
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
    erase: (principal: Principal, id: string) => deps.eraseDirect(principal, id),
  };
  const agentDrafts = createAgentDrafts<Principal>({
    state: deps.options.state,
    agents: deps.agents,
    store: deps.store,
    start: deps.agentStart,
    ...drafts,
    eraseTryouts: (principal, id, after) => tryouts.eraseAgent(principal, id, after),
  });
  const skills = createSkills<Principal>({
    state: deps.options.state,
    skill: deps.options.skill,
    home: deps.options.home,
    store: deps.store,
    start: deps.agentStart,
    ...drafts,
    eraseTryouts: (principal, id, after) => tryouts.eraseSkill(principal, id, after),
  });
  tryouts = createTryouts({ ...deps, agentDrafts, skills });
  return { agentDrafts, skills, tryouts };
}
