import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { object as record, type Agent, type AgentDraft, type AgentPicks, type AgentsReply } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { writeFileAtomic } from '@polyforge/settings';
import { readHandoverSettings } from '@polyforge/settings/host';
import { AGENT_DRAFT_RULES } from './adapters/session-rules.ts';
import { agentFields, editOf, type createAgents } from './agents.ts';
import type { Harness, Session, SessionStore } from './store.ts';

type Content = Omit<Agent, 'builtin'>;
type Settings = Omit<Content, 'id' | 'prompt'>;

export const authoring: Agent = { id: 'authoring', builtin: true, name: '编辑智能体', note: '', prompt: AGENT_DRAFT_RULES, public: false };
export const editsAgent = ({ agent }: Session) => agent?.id === authoring.id;
const files = { prompt: 'prompt.md', settings: 'agent.json' };
const root = (state: string) => join(state, 'agent-drafts');

export function agentDraftRoot(state: string, cwd: string): string | undefined {
  const at = root(state), [id] = relative(at, cwd).split(sep);
  return id && id !== '..' ? join(at, id) : undefined;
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

function parseSettings(text: string | undefined): Settings {
  if (text === undefined) throw failure(400, '没有 agent.json。');
  let raw: Record<string, unknown> | undefined;
  try { raw = record(JSON.parse(text)); }
  catch (error) { throw failure(400, `agent.json 不是有效的 JSON（${errorText(error)}）。`); }
  if (!raw) throw failure(400, 'agent.json 不是有效的 JSON（要写成一个对象）。');
  return settingsOf(raw);
}

export function settingsOf({ name = '', note = '', opening = '', openings = {}, handover = {}, onDuty = false, models, harness, model, effort, access, callable = false, public: shared }: Record<string, unknown>): Settings {
  return { ...fields.name(name), ...fields.note(note), ...fields.opening(opening), ...fields.openings(openings), ...fields.handover(handover), ...fields.onDuty(onDuty), ...picksOf({ models, harness, model, effort }, 'models 写得不对。'),
    ...picksOf({ access }, `没有这个权限档：${access}。`), ...(fields.callable(callable).callable && { callable: true }), ...(shared === undefined ? {} : fields.public(shared)) };
}

export function createAgentDrafts<Principal>({ state, agents, store, start, archive, restore, erase }: {
  state: string; agents: ReturnType<typeof createAgents>; store: SessionStore;
  start(agent: Agent): Promise<{ harness: Harness; start: Parameters<SessionStore['create']>[2] }>;
  archive(principal: Principal, id: string): Promise<unknown>;
  /** Rejects when its harness does not take the conversation up again. */
  restore(principal: Principal, id: string): Promise<unknown>;
  erase(principal: Principal, id: string): Promise<unknown>;
}) {
  const at = root(state);

  function ids(): string[] {
    try { return readdirSync(at); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw error;
    }
  }

  function dir(id: unknown): string {
    const found = ids().find(name => name === id);
    if (!found) throw failure(404, '这份草稿已经不在了。');
    return join(at, found);
  }

  function text(id: string, name: string): string | undefined {
    try { return readFileSync(join(at, id, name), 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
  }

  function draftOf(id: string): AgentDraft {
    const agent = agents.read().find(row => row.id === id);
    const { builtin: _builtin, ...saved } = agent ?? { builtin: false, id, name: '', note: '', prompt: '' };
    const prompt = text(id, files.prompt) ?? '', fresh = agent ? {} : { fresh: true as const };
    try {
      const content = { id, ...parseSettings(text(id, files.settings)), prompt };
      return { ...content, ...fresh, ...(isDeepStrictEqual(content, saved) && { untouched: true as const }) };
    } catch (error) {
      if (!(error instanceof PfError)) throw error;
      return { ...saved, name: saved.name || '未命名', prompt, ...fresh, problem: error.detail.replace(/。$/, '') };
    }
  }

  const list = () => ids().sort((a, b) => statSync(join(at, a)).birthtimeMs - statSync(join(at, b)).birthtimeMs).map(draftOf);
  const read = (): AgentsReply => {
    const { auto, messages, megabytes } = readHandoverSettings(state);
    return { agents: agents.read(), drafts: list(), handover: { auto, messages, megabytes } };
  };
  const put = (id: string, name: string, content: string) => writeFileAtomic(join(at, id, name), content);
  const putSettings = (id: string, settings: Settings) => put(id, files.settings, `${JSON.stringify(settings, null, 2)}\n`);

  function create({ id, prompt, ...settings }: Content): string {
    mkdirSync(join(at, id), { recursive: true, mode: 0o700 });
    put(id, files.prompt, prompt);
    putSettings(id, settings);
    return id;
  }

  function open(id: unknown): string {
    if (id === undefined) return list().find(row => row.fresh && row.untouched)?.id ?? create({ id: randomUUID(), name: '', note: '', prompt: '' });
    const agent = agents.read().find(row => row.id === id);
    if (!agent) throw failure(404, '这个智能体已经不在了。');
    const { builtin, ...content } = agent;
    if (builtin) return create({ ...content, callable: undefined, id: randomUUID(), name: `${agent.name}（我的）` });
    return ids().includes(agent.id) ? agent.id : create(content);
  }

  function edit(id: string, change: unknown): void {
    const edited = editOf(fields, change);
    if ('prompt' in edited) return put(id, files.prompt, edited.prompt);
    const { id: _id, prompt: _prompt, fresh: _fresh, untouched: _untouched, problem, ...settings } = draftOf(id);
    if (problem) throw unreadable(problem);
    const { openings, ...one } = record(change)!;
    if (!('picks' in edited)) return putSettings(id, settingsOf({ ...settings, ...one, openings: { ...settings.openings, ...record(openings) } }));
    const { models: _models, access: _access, ...rest } = settings;
    putSettings(id, { ...rest, ...edited.picks });
  }

  const chats = (id: string) => [...store.sessions.values()].filter(session => session.cwd === join(at, id) && editsAgent(session));
  const sessionOf = (id: string) => chats(id).find(session => !session.archived);

  function complete(id: string): Content {
    const { problem, fresh: _fresh, untouched: _untouched, ...content } = draftOf(id);
    if (problem) throw unreadable(problem);
    return { ...content, ...agentFields.name(content.name), ...agentFields.note(content.note), ...agentFields.prompt(content.prompt) };
  }

  async function putAway(principal: Principal, id: string): Promise<void> {
    for (let session; (session = sessionOf(id));) await archive(principal, session.id);
  }

  async function save(principal: Principal, id: string): Promise<AgentsReply> {
    complete(id);
    await putAway(principal, id);
    const draft = dir(id);
    agents.put(complete(id));
    rmSync(draft, { recursive: true });
    return { ...read(), saved: id };
  }

  async function discard(principal: Principal, id: string): Promise<void> {
    if (agents.read().some(row => row.id === id)) await putAway(principal, id);
    else await eraseChats(principal, id);
    rmSync(dir(id), { recursive: true });
  }

  /** The open one first: should it not stop, nothing is gone. */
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
      if (action === 'draft-save') return await save(principal, id as string);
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

  /** The last conversation about this agent goes on; one that cannot stays archived. */
  async function goOn(principal: Principal, id: string): Promise<Session | undefined> {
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
  /** Pages that open a draft at once get the same session. */
  function ensure(principal: Principal, id: unknown) {
    const draft = dir(id);
    const pending = opening.get(draft) ?? openChat(principal, id).finally(() => opening.delete(draft));
    opening.set(draft, pending);
    return pending;
  }

  /** While it waits for the harness the draft may go. */
  async function openChat(principal: Principal, id: unknown) {
    dir(id);
    let session = sessionOf(id as string) ?? await goOn(principal, id as string);
    if (!session) {
      const picked = await start(authoring), cwd = dir(id);
      session = store.create(picked.harness, cwd, picked.start);
    }
    return { success: true, sessionId: session.id, harness: session.harness, cwd: session.cwd };
  }

  return { read, change, place, ensure: async (principal: Principal, id: unknown) => await ensure(principal, id) };
}
