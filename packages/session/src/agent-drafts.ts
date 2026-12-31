import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object as record, type Agent, type AgentDraft, type AgentPicks, type AgentsReply, type AgentText } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { readHandoverSettings } from '@polyforge/settings/host';
import { AGENT_DRAFT_RULES } from './adapters/session-rules.ts';
import { sameText, textOf } from './agent-versions.ts';
import { agentFields, editOf, liaisonAgent, officialOf, refuseFixed, type AgentContent, type createAgents } from './agents.ts';
import type { Harness, Session, SessionStore } from './store.ts';

type Settings = Omit<AgentContent, 'id' | 'prompt'>;
type Base = AgentContent & Pick<Agent, 'version'>;

export const authoring: Agent = { id: 'authoring', builtin: true, name: '编辑智能体', note: '', prompt: AGENT_DRAFT_RULES, public: false };
export const editsAgent = ({ agent }: Session) => agent?.id === authoring.id;
const files = { prompt: 'prompt.md', settings: 'agent.json', base: 'base.json' };
/** An older host lists all of `agent-drafts` and would save the draft of a built-in agent as a second one of its id. */
const rootsIn = (state: string) => ({ own: join(state, 'agent-drafts'), builtin: join(state, 'builtin-drafts') });

export function agentDraftRoot(state: string, cwd: string): string | undefined {
  for (const root of Object.values(rootsIn(state))) {
    const [id] = relative(root, cwd).split(sep);
    if (id && id !== '..') return join(root, id);
  }
  return undefined;
}

const contentOf = ({ builtin: _builtin, news: _news, fixed: _fixed, ...content }: Agent): Base => content;

const trimmed = (content: AgentContent): AgentContent => ({ ...content, name: content.name.trim(), note: content.note.trim() });

function withText(content: AgentContent, text: AgentText): AgentContent {
  const { opening: _opening, openings: _openings, ...rest } = content;
  return { ...rest, ...textOf(text) };
}

function withSettingsInUse(content: AgentContent, base: Base, saved: AgentContent): AgentContent {
  const names = Object.keys({ ...saved, ...content }) as (keyof AgentContent)[];
  const settings = names.map(name => [name, isDeepStrictEqual(content[name], base[name]) ? saved[name] : content[name]]);
  return withText(Object.fromEntries(settings.filter(([, value]) => value !== undefined)), content);
}

const blank = (value: unknown): value is string => typeof value === 'string' && !value.trim();
const fields = { ...agentFields,
  name(value: unknown) {
    if (!blank(value)) agentFields.name(value);
    return { name: value as string };
  },
  note(value: unknown) {
    agentFields.note(value);
    return { note: value as string };
  },
  prompt: (value: unknown) => blank(value) ? { prompt: value } : agentFields.prompt(value),
};
const unreadable = (problem: string) => failure(400, `设置读不出来：${problem}。`);

function picksOf(value: Record<string, unknown>, wrong: string): AgentPicks {
  try { return agentFields.picks(value).picks; }
  catch { throw failure(400, wrong); }
}

function parseObject(file: string, text: string): Record<string, unknown> {
  let raw: Record<string, unknown> | undefined;
  try { raw = record(JSON.parse(text)); }
  catch (error) { throw failure(400, `${file} 不是有效的 JSON（${errorText(error)}）。`); }
  if (!raw) throw failure(400, `${file} 不是有效的 JSON（要写成一个对象）。`);
  return raw;
}

const liaisonSettings = { public: true, onDuty: true, access: 'look', callable: undefined, handover: undefined, opening: undefined, openings: undefined };

function parseSettings(text: string | undefined, kept = {}): Settings {
  if (text === undefined) throw failure(400, '没有 agent.json。');
  return settingsOf({ ...parseObject(files.settings, text), ...kept });
}

export function settingsOf({ name = '', note = '', opening = '', openings = {}, handover = {}, onDuty = false, models, harness, model, effort, access, callable = false, public: shared }: Record<string, unknown>): Settings {
  return { ...fields.name(name), ...fields.note(note), ...fields.opening(opening), ...fields.openings(openings), ...fields.handover(handover), ...fields.onDuty(onDuty), ...picksOf({ models, harness, model, effort }, 'models 写得不对。'),
    ...picksOf({ access }, `没有这个权限档：${access}。`), ...(fields.callable(callable).callable && { callable: true }), ...(shared === undefined ? {} : fields.public(shared)) };
}

export function createAgentDrafts<Principal>({ state, agents, store, start, archive, restore, erase }: {
  state: string; agents: ReturnType<typeof createAgents>; store: SessionStore;
  start(agent: Agent): Promise<{ harness: Harness; start: Parameters<SessionStore['create']>[2] }>;
  archive(principal: Principal, id: string): Promise<unknown>;
  restore(principal: Principal, id: string): Promise<unknown>;
  erase(principal: Principal, id: string): Promise<unknown>;
}) {
  const roots = rootsIn(state);
  const home = (id: string) => join(officialOf(id) ? roots.builtin : roots.own, id);

  function idsIn(root: string): string[] {
    try { return readdirSync(root); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }
  const ids = () => [...idsIn(roots.own), ...idsIn(roots.builtin)];

  function dir(id: unknown): string {
    const found = ids().find(name => name === id);
    if (!found) throw failure(404, '这份草稿已经不在了。');
    return home(found);
  }

  function text(id: string, name: string): string | undefined {
    try { return readFileSync(join(home(id), name), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  function baseOf(id: string): Base | undefined {
    const base = text(id, files.base);
    return base === undefined ? undefined : parseObject(files.base, base) as Base;
  }

  function standing(content: AgentContent, base: Base | undefined, saved: AgentContent, version: string | undefined): Pick<AgentDraft, 'untouched' | 'moved'> {
    if (sameText(content, saved) || (base && sameText(content, base))) {
      return isDeepStrictEqual(withText(content, saved), saved) ? { untouched: true } : {};
    }
    const began = base && base.version === version && sameText(base, saved);
    return began ? {} : { moved: true };
  }

  function draftOf(id: string, all = agents.read()): AgentDraft {
    const agent = all.find(row => row.id === id);
    const { version, ...saved } = agent ? contentOf(agent) : { id, name: '', note: '', prompt: '' } as Base;
    const kept = { ...(agent?.builtin && { name: agent.name }), ...(id === liaisonAgent && liaisonSettings) };
    const prompt = text(id, files.prompt) ?? '', fresh = agent ? {} : { fresh: true as const };
    try {
      const written = { id, ...parseSettings(text(id, files.settings), kept), prompt };
      const base = baseOf(id);
      const content = base ? withSettingsInUse(written, base, saved) : written;
      const { untouched, moved } = standing(trimmed(content), base, saved, version);
      return { ...content, ...fresh, ...(untouched && { untouched }), ...(agent && moved && { moved }) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { ...saved, name: saved.name || '未命名', prompt, ...fresh, problem: error.detail.replace(/。$/, '') };
    }
  }

  const born = (id: string) => statSync(home(id)).birthtimeMs;
  const list = (all = agents.read()) => ids().sort((a, b) => born(a) - born(b)).map(id => draftOf(id, all));
  const read = (): AgentsReply => {
    const { auto, messages, megabytes } = readHandoverSettings(state);
    const all = agents.read();
    return { agents: all, drafts: list(all), handover: { auto, messages, megabytes } };
  };
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(home(id), name), content);
  const putSettings = (id: string, settings: Settings) => put(id, files.settings, `${JSON.stringify(settings, null, 2)}\n`);
  const putBase = (base: Base) => put(base.id, files.base, `${JSON.stringify(base, null, 2)}\n`);

  function create({ id, prompt, ...settings }: AgentContent): string {
    mkdirSync(home(id), { recursive: true, mode: 0o700 });
    put(id, files.prompt, prompt);
    putSettings(id, settings);
    return id;
  }

  function open(id: unknown): string {
    if (id === undefined) return list().find(row => row.fresh && row.untouched)?.id ?? create({ id: randomUUID(), name: '', note: '', prompt: '' });
    const agent = agents.read().find(row => row.id === id);
    if (!agent) throw failure(404, '这个智能体已经不在了。');
    if (ids().includes(agent.id) && !draftOf(agent.id).untouched) return agent.id;
    const base = contentOf(agent);
    const { version: _version, ...content } = base;
    create(content);
    putBase(base);
    return agent.id;
  }

  function followSettingsInUse(id: string): void {
    const agent = agents.read().find(row => row.id === id), base = baseOf(id);
    if (!agent || !base) return;
    putBase({ ...withText(contentOf(agent), base), version: base.version });
  }

  function edit(id: string, change: unknown): void {
    const edited = editOf(fields, change);
    if ('name' in edited && officialOf(id)) throw failure(409, '内置的不能改名：别的智能体和技能按这个名字派它。');
    refuseFixed(id, edited);
    if ('prompt' in edited) return put(id, files.prompt, edited.prompt);
    const { id: _id, prompt: _prompt, fresh: _fresh, untouched: _untouched, moved: _moved, problem, ...settings } = draftOf(id);
    if (problem) throw unreadable(problem);
    if ('picks' in edited) {
      const { models: _models, access: _access, ...rest } = settings;
      putSettings(id, { ...rest, ...edited.picks });
    } else {
      const { openings, ...one } = record(change)!;
      putSettings(id, settingsOf({ ...settings, ...one, openings: { ...settings.openings, ...record(openings) } }));
    }
    followSettingsInUse(id);
  }

  const chats = (id: string) => [...store.sessions.values()].filter(session => session.cwd === home(id) && editsAgent(session));
  const sessionOf = (id: string) => chats(id).find(session => !session.archived);

  function complete(id: string, anyway: unknown): AgentContent {
    const { problem, fresh: _fresh, untouched: _untouched, moved, ...content } = draftOf(id);
    if (problem) throw unreadable(problem);
    if (moved && anyway !== true) throw failure(409, '开始编辑以后，在用的内容换过了，没有保存。');
    const tidy = { ...content, ...agentFields.name(content.name), ...agentFields.note(content.note), ...agentFields.prompt(content.prompt) };
    const agent = agents.read().find(row => row.id === id), base = baseOf(id);
    const textKept = agent && base && sameText(tidy, base);
    return textKept ? withText(tidy, agent) : tidy;
  }

  async function putAway(principal: Principal, id: string): Promise<void> {
    for (let session; (session = sessionOf(id));) await archive(principal, session.id);
  }

  async function save(principal: Principal, id: string, anyway: unknown): Promise<AgentsReply> {
    complete(id, anyway);
    await putAway(principal, id);
    const draft = dir(id);
    agents.put(complete(id, anyway));
    rmSync(draft, { recursive: true });
    return { ...read(), saved: id };
  }

  async function discard(principal: Principal, id: string): Promise<void> {
    if (agents.read().some(row => row.id === id)) await putAway(principal, id);
    else await eraseChats(principal, id);
    rmSync(dir(id), { recursive: true });
  }

  async function eraseChats(principal: Principal, id: string): Promise<void> {
    for (let session; (session = sessionOf(id) ?? chats(id)[0]);) await erase(principal, session.id);
  }

  async function change(principal: Principal, input: Record<string, unknown>): Promise<AgentsReply> {
    const { action, id } = input;
    if (action === 'draft') {
      const opened = open(id);
      return { ...read(), saved: opened };
    }
    if (action === 'draft-change' || action === 'draft-save' || action === 'draft-drop') {
      dir(id);
      if (action === 'draft-save') return await save(principal, id as string, input.anyway);
      if (action === 'draft-drop') await discard(principal, id as string);
      else edit(id as string, input.change);
      return read();
    }
    const own = action === 'delete' && agents.read().find(row => row.id === id && !row.builtin);
    if (own) await eraseChats(principal, own.id);
    const draft = ids().find(name => name === id);
    if (own && draft) rmSync(dir(draft), { recursive: true });
    agents.change(input);
    if (action === 'change' && draft && !draftOf(draft).problem) edit(draft, input.change);
    return read();
  }

  function place(input: Record<string, unknown>): { id: string; name: string } {
    const settings = parseSettings(String(input.agent));
    const { name } = agentFields.name(settings.name);
    return { id: create({ id: randomUUID(), ...settings, ...agentFields.prompt(input.prompt) }), name };
  }

  async function resumeLastChat(principal: Principal, id: string): Promise<Session | undefined> {
    const last = chats(id).filter(session => store.turns(session.id).length > 0).sort((a, b) => store.lastMessageAt(b) - store.lastMessageAt(a))[0];
    if (!last) return undefined;
    try {
      await restore(principal, last.id);
      return last;
    } catch {
      await archive(principal, last.id).catch(() => undefined);
      return undefined;
    }
  }

  const opening = new Map<string, ReturnType<typeof openChat>>();
  function ensure(principal: Principal, id: unknown) {
    const draft = dir(id);
    const pending = opening.get(draft) ?? openChat(principal, id).finally(() => opening.delete(draft));
    opening.set(draft, pending);
    return pending;
  }

  /** While it waits for the harness the draft may go. */
  async function openChat(principal: Principal, id: unknown) {
    dir(id);
    let session = sessionOf(id as string) ?? await resumeLastChat(principal, id as string);
    if (!session) {
      const picked = await start(authoring), cwd = dir(id);
      session = store.create(picked.harness, cwd, picked.start);
    }
    return { success: true, sessionId: session.id, harness: session.harness, cwd: session.cwd };
  }

  return { read, versions: agents.versions, change, place, ensure: async (principal: Principal, id: unknown) => await ensure(principal, id) };
}
