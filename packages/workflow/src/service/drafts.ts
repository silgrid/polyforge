import { createHash, randomBytes } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import type {
  LaneChatInput, LaneChatMessage, LaneDraft, LaneDraftBase, LaneDraftContent, LaneDraftHeader, LaneDraftOpen,
  LaneDraftProposal, LaneDraftSummary, LaneDraftUpdate, LaneFiles, LaneRead,
} from '@polyforge/contract';
import { errorText, writeAsync } from '@polyforge/kernel';
import { formatLane, laneName, relativeFile, splitLane, validateHeader } from '../model/header.ts';
import { LaneError } from './errors.ts';
import { workflow } from './index.ts';
export type DraftScope = { workspace: string; project: string; profile: string };
export type DraftChatArgs = { candidates: readonly string[]; system: string; prompt: string; signal: AbortSignal };
export type DraftChatPort = {
  modelChain(scope: DraftScope): Promise<readonly string[]>;
  ask(input: DraftChatArgs): Promise<{ text: string; candidate: string }>;
};
export type DraftServiceOptions = { stateDir: string; factory: string; version?: number; chat?: DraftChatPort };
export { LaneError };
type StoredDraft = LaneDraft & { proposalSignatures?: Record<string, string> };
const draftIdPattern = /^dr_[0-9a-f]{16}$/;
const proposalIdPattern = /^pr_[0-9a-f]{16}$/;
const updateKeys = new Set(['ifRevision', 'name', 'summary', 'header', 'body', 'files', 'conversation', 'input']);
const draftFieldKeys = ['name', 'summary', 'header', 'body', 'files'] as const;
const proposalKeys = new Set(['id', 'baseRevision', ...draftFieldKeys]);
const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;
const hex16 = () => randomBytes(8).toString('hex');
const nowISO = () => new Date().toISOString();
const invalid = (message: string, cause?: unknown) => new LaneError('lane-invalid', message, cause === undefined ? undefined : { cause });
function publicDraft(stored: StoredDraft): LaneDraft {
  const { proposalSignatures: _signatures, ...draft } = stored;
  return draft;
}
const contentOf = (draft: LaneDraft): LaneDraftContent => clone({ name: draft.name, summary: draft.summary, header: draft.header, body: draft.body, files: draft.files });
const contentSignature = (draft: LaneDraft) => JSON.stringify([draft.name, draft.summary, draft.header, draft.body, draft.files]);
const normalizeScope = (scope: DraftScope) => {
  if (!scope || typeof scope.workspace !== 'string' || !scope.workspace.trim()) throw invalid('workspace is required');
  return resolve(scope.workspace);
};
const locks = new Map<string, Promise<void>>();
async function withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>(r => { release = r; });
  const tail = previous.then(() => current);
  locks.set(key, tail);
  await previous;
  try { return await task(); } finally {
    release();
    if (locks.get(key) === tail) locks.delete(key);
  }
}
function validateHeaderValue(value: unknown): LaneDraftHeader {
  if (!isRecord(value)) throw invalid('header 必须是对象');
  for (const key of ['format', 'lane', 'summary'] as const) {
    if (key in value && typeof value[key] !== (key === 'format' ? 'number' : 'string')) throw invalid(`header.${key} 类型错误`);
  }
  if ('steps' in value && (!Array.isArray(value.steps) || value.steps.some(step => !isRecord(step)))) throw invalid('header.steps 必须是对象数组');
  let copy: LaneDraftHeader;
  try { copy = clone(value) as LaneDraftHeader; } catch (err) { throw invalid('header 无法序列化', err); }
  if (!Array.isArray(copy.steps)) copy.steps = [];
  return copy;
}
function validateFiles(value: unknown): LaneFiles {
  if (!isRecord(value)) throw invalid('files 必须是对象');
  const out: LaneFiles = {};
  for (const [path, body] of Object.entries(value)) {
    if (path === 'LANE.md') throw invalid('files 不应包含 LANE.md');
    try { relativeFile(path); } catch (err) { throw invalid(errorText(err), err); }
    if (typeof body !== 'string') throw invalid(`文件内容不是文本：${path}`);
    out[path] = body;
  }
  return out;
}
function validateCandidate(value: unknown): Pick<LaneDraftProposal, 'name' | 'summary' | 'header' | 'body' | 'files'> {
  if (!isRecord(value)) throw invalid('候选草稿必须是对象');
  const keys = Object.keys(value);
  if (keys.some(key => !(draftFieldKeys as readonly string[]).includes(key))) throw invalid('候选草稿包含未知字段');
  for (const key of draftFieldKeys) if (!(key in value)) throw invalid(`候选草稿缺少 ${key}`);
  if (typeof value.name !== 'string') throw invalid('候选草稿 name 必须是字符串');
  try { laneName(value.name); } catch (err) { throw invalid(errorText(err), err); }
  if (typeof value.summary !== 'string') throw invalid('候选草稿 summary 必须是字符串');
  if (typeof value.body !== 'string') throw invalid('候选草稿 body 必须是字符串');
  const header = validateHeaderValue(value.header);
  if (header.lane !== value.name) throw invalid(`目标 header.lane ${String(header.lane)} 与 name ${value.name} 不一致`);
  header.lane = value.name;
  header.summary = value.summary;
  const files = validateFiles(value.files);
  let parsed: LaneDraftHeader;
  try {
    parsed = validateHeader(formatLane(header, value.body), Object.keys(files), value.name) as LaneDraftHeader;
  } catch (err) { throw invalid(errorText(err), err); }
  return { name: value.name, summary: value.summary, header: { ...parsed, lane: value.name, summary: value.summary }, body: value.body, files };
}
function validateProposalShape(value: unknown): LaneDraftProposal {
  if (!isRecord(value)) throw invalid('建议格式错误');
  if (Object.keys(value).some(key => !proposalKeys.has(key))) throw invalid('建议包含未知字段');
  if (typeof value.id !== 'string' || !proposalIdPattern.test(value.id)) throw invalid('建议 id 无效');
  if (!Number.isSafeInteger(value.baseRevision) || Number(value.baseRevision) < 0) throw invalid('建议 baseRevision 无效');
  const fields = { name: value.name, summary: value.summary, header: value.header, body: value.body, files: value.files };
  return { id: value.id, baseRevision: value.baseRevision as number, ...validateCandidate(fields) };
}
function validateConversation(value: unknown): LaneChatMessage[] {
  if (!Array.isArray(value)) throw invalid('conversation 必须是数组');
  for (const message of value) {
    if (!isRecord(message) || !['user', 'assistant', 'error'].includes(String(message.role))
      || typeof message.id !== 'string' || typeof message.text !== 'string' || typeof message.at !== 'string') throw invalid('conversation 消息格式错误');
    if ('proposal' in message && message.proposal !== undefined) validateProposalShape(message.proposal);
  }
  try { return clone(value) as LaneChatMessage[]; } catch (err) { throw invalid('conversation 无法序列化', err); }
}
function parseModelOutput(text: string): { reply: string; draft: unknown } {
  let raw = text.trim();
  const fence = /^```(?:json)?\s*([\s\S]*?)\s*```$/i.exec(raw);
  if (fence) raw = fence[1]!.trim();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (err) { throw invalid(`模型输出不是合法 JSON：${errorText(err)}`, err); }
  if (!isRecord(parsed)) throw invalid('模型输出必须是 JSON 对象');
  const unknown = Object.keys(parsed).filter(key => key !== 'reply' && key !== 'draft');
  if (unknown.length) throw invalid(`模型输出包含未知字段：${unknown.join(', ')}`);
  if (typeof parsed.reply !== 'string') throw invalid('模型输出缺少字符串 reply');
  const draft = parsed.draft === undefined ? null : parsed.draft;
  if (draft !== null && !isRecord(draft)) throw invalid('模型输出 draft 必须为 null 或对象');
  return { reply: parsed.reply, draft };
}
function referencedBriefs(header: LaneDraftHeader): string[] {
  const refs = new Set<string>();
  if (!Array.isArray(header.steps)) return [];
  for (const step of header.steps) {
    if (!isRecord(step) || step.brief === undefined) continue;
    if (typeof step.brief !== 'string') throw invalid('步骤 brief 必须是字符串');
    try { relativeFile(step.brief); } catch (err) { throw invalid(errorText(err), err); }
    refs.add(step.brief);
  }
  return [...refs];
}
function selectedFiles(draft: LaneDraft): LaneFiles {
  let md: string;
  try { md = formatLane(draft.header, draft.body); } catch (err) { throw invalid(errorText(err), err); }
  const selected: LaneFiles = { 'LANE.md': md };
  for (const ref of referencedBriefs(draft.header)) {
    if (!(ref in draft.files)) throw invalid(`${ref} 缺少说明文件`);
    const body = draft.files[ref];
    if (typeof body !== 'string') throw invalid(`文件内容不是文本：${ref}`);
    selected[ref] = body;
  }
  try { validateHeader(md, Object.keys(selected), draft.name); } catch (err) { throw invalid(errorText(err), err); }
  return selected;
}
function promptText(draft: LaneDraft, conversation: readonly LaneChatMessage[], userText: string) {
  const content = { name: draft.name, summary: draft.summary, header: draft.header, body: draft.body, files: draft.files, revision: draft.revision };
  const history = conversation.map(message => ({
    role: message.role, text: message.text,
    ...(message.role === 'assistant' && message.proposal ? { proposal: { name: message.proposal.name, summary: message.proposal.summary } } : {}),
  }));
  const system = [
    '你是工作流草稿编辑助手。只返回一个 JSON 对象，不要 Markdown 说明或额外文字。',
    '输出格式：{"reply": string, "draft": null | {"name": string, "summary": string, "header": object, "body": string, "files": {[path]: string}}}。',
    'draft 只能包含当前工作流内容（name、summary、header、body、files）；header.lane 必须等于 draft.name；files 只含说明文件，相对路径不能包含 ..。',
    '不要输出保存位置、工作区、草稿 ID 或任何文件系统路径指令。普通回答时 draft 为 null。',
  ].join('\n');
  const prompt = [
    `当前草稿（revision ${draft.revision}）：\n${JSON.stringify(content, null, 2)}`,
    `历史对话：\n${JSON.stringify(history, null, 2)}`,
    `本轮用户输入：\n${userText}`,
    '请按输出格式回答用户本轮输入。',
  ].join('\n\n');
  return { system, prompt };
}
function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const err = new Error('操作已取消');
  err.name = 'AbortError';
  return err;
}
export function createDraftService(options: DraftServiceOptions) {
  const stateRoot = resolve(options.stateDir);
  const factory = options.factory;
  const version = options.version ?? 1;
  const chat = options.chat;
  const inFlight = new Map<string, AbortController>();
  const workspaceDir = (ws: string) => join(stateRoot, 'lanes', 'drafts', createHash('sha256').update(ws).digest('hex'));
  const draftPath = (ws: string, id: string) => join(workspaceDir(ws), `${id}.json`);
  const lanesFor = (ws: string) => workflow({ factory, workspace: ws, version }).lanes;
  const flightKey = (ws: string, id: string) => `${ws}\0${id}`;
  const abortFlight = (ws: string, id: string) => inFlight.get(flightKey(ws, id))?.abort();
  async function readStored(ws: string, id: string): Promise<StoredDraft> {
    if (!draftIdPattern.test(id)) throw new LaneError('lane-not-found', `draft ${id} not found`);
    let raw: string;
    try { raw = await readFile(draftPath(ws, id), 'utf8'); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new LaneError('lane-not-found', `draft ${id} not found`);
      throw err;
    }
    let parsed: StoredDraft;
    try { parsed = JSON.parse(raw) as StoredDraft; } catch (err) { throw invalid(`草稿文件损坏：${id}`, err); }
    if (!isRecord(parsed) || parsed.id !== id || typeof parsed.workspace !== 'string' || resolve(parsed.workspace) !== ws) throw new LaneError('lane-not-found', `draft ${id} not found`);
    return parsed;
  }
  async function writeStored(ws: string, stored: StoredDraft) {
    stored.workspace = ws;
    await writeAsync(draftPath(ws, stored.id), Buffer.from(JSON.stringify(stored), 'utf8'), 0o600);
  }
  async function listStored(ws: string): Promise<StoredDraft[]> {
    let entries: string[];
    try { entries = await readdir(workspaceDir(ws)); } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
    const out: StoredDraft[] = [];
    for (const entry of entries) {
      if (!entry.endsWith('.json') || entry.startsWith('.')) continue;
      const id = entry.slice(0, -5);
      if (!draftIdPattern.test(id)) continue;
      try { out.push(await readStored(ws, id)); } catch (err) {
        if (err instanceof LaneError && err.code === 'lane-not-found') continue;
        throw err;
      }
    }
    return out.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id));
  }
  async function assertNameFree(ws: string, name: string, opts: {
    id?: string; base?: LaneDraftBase; allowBase?: boolean;
  } = {}) {
    const drafts = await listStored(ws);
    if (drafts.some(draft => draft.id !== opts.id && draft.name === name)) throw new LaneError('lane-name-conflict', `草稿名称 ${name} 已存在`);
    if (opts.allowBase && opts.base?.name === name) return;
    if ((await lanesFor(ws).list()).some(entry => entry.name === name)) throw new LaneError('lane-name-conflict', `工作流 ${name} 已安装`);
  }
  async function runSave(ws: string, stored: StoredDraft): Promise<LaneRead> {
    const lanes = lanesFor(ws);
    const draft = publicDraft(stored);
    const files = selectedFiles(draft);
    const base = draft.base;
    await assertNameFree(ws, draft.name, {
      id: draft.id, base, allowBase: draft.kind === 'edit' && base?.name === draft.name,
    });
    if (draft.kind === 'edit') {
      if (!base) throw invalid('编辑草稿缺少来源基线');
      let current: LaneRead;
      try { current = await lanes.read(base.name); }
      catch (err) {
        if (err instanceof LaneError && err.code === 'lane-not-found') {
          throw new LaneError('lane-conflict', `原工作流 ${base.name} 已被删除`);
        }
        throw err;
      }
      if (current.builtin || current.readonly) throw new LaneError('lane-readonly', `内置工作流 ${base.name} 只读`);
      if (current.hash !== base.hash) throw new LaneError('lane-conflict', `原工作流 ${base.name} 内容已变化`);
      if (draft.name === base.name) await lanes.write(draft.name, files, { ifHash: base.hash });
      else {
        const rename = (lanes as unknown as {
          rename?: (name: string, target: string, files: LaneFiles, options: { ifHash: string }) => Promise<unknown>;
        }).rename;
        if (typeof rename !== 'function') throw new LaneError('lane-unavailable', '当前工作流服务不支持原子改名');
        await rename.call(lanes, base.name, draft.name, files, { ifHash: base.hash });
      }
    } else {
      await lanes.write(draft.name, files);
    }
    const result = await lanes.read(draft.name);
    abortFlight(ws, draft.id);
    await rm(draftPath(ws, draft.id), { force: true });
    return result;
  }
  return {
    async list(scope: DraftScope): Promise<LaneDraftSummary[]> {
      const ws = normalizeScope(scope);
      return (await listStored(ws)).map(draft => ({
        id: draft.id, kind: draft.kind, name: draft.name, summary: draft.summary,
        ...(draft.base ? { source: draft.base.name } : {}),
        revision: draft.revision, updatedAt: draft.updatedAt, inputPending: draft.input.length > 0,
      }));
    },
    async open(scope: DraftScope, input: LaneDraftOpen): Promise<LaneDraft> {
      const ws = normalizeScope(scope);
      if (!input || !['new', 'edit', 'clone'].includes(input.kind)) throw invalid('草稿类型无效');
      if (typeof input.name !== 'string') throw invalid('草稿名称必须是字符串');
      return withLock(ws, async () => {
        const lanes = lanesFor(ws);
        const now = nowISO();
        let name = input.name;
        try { laneName(name); } catch (err) { throw invalid(errorText(err), err); }
        let summary = input.summary ?? '';
        if (typeof summary !== 'string') throw invalid('summary 必须是字符串');
        const header: LaneDraftHeader = { format: 1, lane: name, summary, steps: [] };
        let body = '';
        let files: LaneFiles = {};
        let base: LaneDraftBase | undefined;
        if (input.kind === 'new') {
          await assertNameFree(ws, name);
        } else {
          const sourceName = input.source ?? input.name;
          if (typeof sourceName !== 'string') throw invalid('来源工作流名称必须是字符串');
          try { laneName(sourceName); } catch (err) { throw invalid(errorText(err), err); }
          let row: LaneRead;
          try { row = await lanes.read(sourceName); }
          catch (err) {
            if (err instanceof LaneError) throw err;
            throw new LaneError('lane-invalid', errorText(err), { cause: err });
          }
          if (input.kind === 'edit') {
            if (row.builtin || row.readonly) throw new LaneError('lane-readonly', `内置工作流 ${sourceName} 只读，请克隆后编辑`);
            if (!input.source) name = sourceName;
          }
          base = { name: sourceName, source: row.pin.source, version: row.pin.version, hash: row.hash, builtin: row.builtin };
          await assertNameFree(ws, name, { base, allowBase: input.kind === 'edit' && name === sourceName });
          summary = input.summary ?? row.header.summary;
          header.format = row.header.format;
          Object.assign(header, clone(row.header));
          header.lane = name;
          header.summary = summary;
          body = splitLane(row.files['LANE.md']!).body;
          files = {};
          for (const [path, content] of Object.entries(row.files)) if (path !== 'LANE.md') files[path] = content;
        }
        const stored: StoredDraft = {
          id: `dr_${hex16()}`, workspace: ws, project: scope.project, profile: scope.profile,
          kind: input.kind, name, summary, header, body, files,
          conversation: [], input: '', revision: 1,
          baseline: { name, summary, header: clone(header), body, files: clone(files) },
          ...(base ? { base } : {}), createdAt: now, updatedAt: now,
        };
        await writeStored(ws, stored);
        return publicDraft(stored);
      });
    },
    async read(scope: DraftScope, id: string): Promise<LaneDraft> {
      return publicDraft(await readStored(normalizeScope(scope), id));
    },
    async update(scope: DraftScope, id: string, input: LaneDraftUpdate & { ifRevision: number }): Promise<LaneDraft> {
      const ws = normalizeScope(scope);
      if (!input || !isRecord(input)) throw invalid('更新内容无效');
      for (const key of Object.keys(input)) if (!updateKeys.has(key)) throw invalid(`未知字段 ${key}`);
      if (!Number.isSafeInteger(input.ifRevision)) throw invalid('ifRevision 无效');
      return withLock(ws, async () => {
        const stored = await readStored(ws, id);
        if (stored.revision !== input.ifRevision) {
          throw new LaneError('lane-conflict', `草稿 revision 不匹配（expected ${input.ifRevision}, current ${stored.revision}）`);
        }
        const next = clone(stored) as StoredDraft;
        if (input.name !== undefined) {
          if (typeof input.name !== 'string') throw invalid('name 必须是字符串');
          try { laneName(input.name); } catch (err) { throw invalid(errorText(err), err); }
          if (input.name !== stored.name) {
            await assertNameFree(ws, input.name, {
              id: stored.id, base: stored.base, allowBase: stored.kind === 'edit' && stored.base?.name === input.name,
            });
          }
          next.name = input.name;
        }
        if (input.summary !== undefined) {
          if (typeof input.summary !== 'string') throw invalid('summary 必须是字符串');
          next.summary = input.summary;
        }
        if (input.header !== undefined) {
          next.header = validateHeaderValue(input.header);
          if (input.summary === undefined && typeof next.header.summary === 'string') next.summary = next.header.summary;
        }
        if (input.body !== undefined) {
          if (typeof input.body !== 'string') throw invalid('body 必须是字符串');
          next.body = input.body;
        }
        if (input.files !== undefined) next.files = validateFiles(input.files);
        if (input.conversation !== undefined) next.conversation = validateConversation(input.conversation);
        if (input.input !== undefined) {
          if (typeof input.input !== 'string') throw invalid('input 必须是字符串');
          next.input = input.input;
        }
        next.header = validateHeaderValue(next.header);
        next.header.lane = next.name;
        next.header.summary = next.summary;
        if (contentSignature(next) !== contentSignature(stored)) next.previous = contentOf(stored);
        next.revision = stored.revision + 1;
        next.updatedAt = nowISO();
        await writeStored(ws, next);
        return publicDraft(next);
      });
    },
    async discard(scope: DraftScope, id: string, input?: { ifRevision?: number }): Promise<void> {
      const ws = normalizeScope(scope);
      await withLock(ws, async () => {
        const stored = await readStored(ws, id);
        if (input?.ifRevision !== undefined && input.ifRevision !== stored.revision) {
          throw new LaneError('lane-conflict', `草稿 revision 不匹配（expected ${input.ifRevision}, current ${stored.revision}）`);
        }
        abortFlight(ws, id);
        await rm(draftPath(ws, id), { force: true });
      });
    },
    async save(scope: DraftScope, id: string, input: { ifRevision: number }): Promise<LaneRead> {
      const ws = normalizeScope(scope);
      if (!input || !Number.isSafeInteger(input.ifRevision)) throw invalid('ifRevision 无效');
      return withLock(ws, async () => {
        const stored = await readStored(ws, id);
        if (stored.revision !== input.ifRevision) {
          throw new LaneError('lane-conflict', `草稿 revision 不匹配（expected ${input.ifRevision}, current ${stored.revision}）`);
        }
        abortFlight(ws, id);
        return runSave(ws, stored);
      });
    },
    async apply(scope: DraftScope, id: string, input: { ifRevision: number; proposalId: string }): Promise<LaneDraft> {
      const ws = normalizeScope(scope);
      if (!input || !Number.isSafeInteger(input.ifRevision) || typeof input.proposalId !== 'string') {
        throw invalid('apply 参数无效');
      }
      return withLock(ws, async () => {
        const stored = await readStored(ws, id);
        if (stored.revision !== input.ifRevision) {
          throw new LaneError('lane-conflict', `草稿 revision 不匹配（expected ${input.ifRevision}, current ${stored.revision}）`);
        }
        let found: LaneDraftProposal | undefined;
        for (const message of stored.conversation) {
          if (message.role === 'assistant' && message.proposal?.id === input.proposalId) found = message.proposal;
        }
        if (!found) throw new LaneError('lane-stale', `建议 ${input.proposalId} 不存在或已过期`);
        const proposal = validateProposalShape(found);
        const signature = stored.proposalSignatures?.[input.proposalId];
        const fresh = signature === undefined ? proposal.baseRevision === stored.revision : signature === contentSignature(stored);
        if (!fresh) throw new LaneError('lane-stale', `建议 ${input.proposalId} 的工作流内容已变化，已过期`);
        const base = stored.base;
        await assertNameFree(ws, proposal.name, {
          id: stored.id, base, allowBase: stored.kind === 'edit' && base?.name === proposal.name,
        });
        const next = clone(stored) as StoredDraft;
        next.name = proposal.name;
        next.summary = proposal.summary;
        next.header = { ...proposal.header, lane: proposal.name };
        next.body = proposal.body;
        next.files = proposal.files;
        if (contentSignature(next) !== contentSignature(stored)) next.previous = contentOf(stored);
        if (next.proposalSignatures) delete next.proposalSignatures[input.proposalId];
        next.revision = stored.revision + 1;
        next.updatedAt = nowISO();
        await writeStored(ws, next);
        return publicDraft(next);
      });
    },
    async chat(scope: DraftScope, id: string, input: LaneChatInput, signal: AbortSignal): Promise<LaneDraft> {
      const ws = normalizeScope(scope);
      if (!input || !Number.isSafeInteger(input.ifRevision)) throw invalid('ifRevision 无效');
      if (input.message !== undefined && typeof input.message !== 'string') throw invalid('message 必须是字符串');
      const message = typeof input.message === 'string' && input.message.trim().length > 0 ? input.message : undefined;
      if (!message && input.retryLast !== true) throw invalid('消息不能为空');
      if (signal.aborted) throw abortError(signal);
      const start = await withLock(ws, async () => {
        const stored = await readStored(ws, id);
        if (stored.revision !== input.ifRevision) {
          throw new LaneError('lane-conflict', `草稿 revision 不匹配（expected ${input.ifRevision}, current ${stored.revision}）`);
        }
        let userText = message;
        if (!userText) {
          const lastUser = [...stored.conversation].reverse().find(item => item.role === 'user');
          if (!lastUser) throw invalid('没有可重试的用户消息');
          userText = lastUser.text;
        }
        return {
          requestRevision: stored.revision, appendUser: !!message, userText,
          draft: publicDraft(stored), contentSignature: contentSignature(stored),
        };
      });
      const key = flightKey(ws, id);
      inFlight.get(key)?.abort();
      const controller = new AbortController();
      inFlight.set(key, controller);
      const combined = AbortSignal.any([signal, controller.signal]);
      const canceled = async (): Promise<never> => {
        await withLock(ws, async () => { await readStored(ws, id); });
        throw new LaneError('lane-unavailable', '对话已取消');
      };
      try {
        if (!chat) throw new LaneError('lane-unavailable', '草稿 AI 对话不可用（未配置模型端口），仍可手动编辑');
        let chain: readonly string[];
        try { chain = await chat.modelChain(scope); }
        catch (err) { throw new LaneError('lane-unavailable', `读取模型配置失败：${errorText(err)}`, { cause: err }); }
        const candidates = [...(chain ?? [])];
        if (!candidates.length) throw new LaneError('lane-unavailable', '未配置默认模型链，无法使用 AI 对话；仍可手动编辑');
        const pending: LaneChatMessage[] = message
          ? [...start.draft.conversation, { id: 'pending', role: 'user', text: start.userText, at: nowISO() }]
          : start.draft.conversation;
        const prompt = promptText(start.draft, pending, start.userText);
        let answer: { text: string; candidate: string };
        try { answer = await chat.ask({ candidates, system: prompt.system, prompt: prompt.prompt, signal: combined }); }
        catch (err) {
          if (signal.aborted) throw abortError(signal);
          if (controller.signal.aborted) return await canceled();
          throw new LaneError('lane-unavailable', `模型调用失败：${errorText(err)}`, { cause: err });
        }
        if (combined.aborted) {
          if (signal.aborted) throw abortError(signal);
          return await canceled();
        }
        let parsed: ReturnType<typeof parseModelOutput> | undefined;
        let candidate: ReturnType<typeof validateCandidate> | undefined;
        let failure: string | undefined;
        try {
          parsed = parseModelOutput(answer.text);
          if (parsed.draft !== null) {
            candidate = validateCandidate(parsed.draft);
            await assertNameFree(ws, candidate.name, {
              id, base: start.draft.base, allowBase: start.draft.kind === 'edit' && start.draft.base?.name === candidate.name,
            });
          }
        } catch (err) { failure = errorText(err); }
        return await withLock(ws, async () => {
          const current = await readStored(ws, id);
          const next = clone(current) as StoredDraft;
          const at = nowISO();
          if (start.appendUser) next.conversation.push({ id: `m_${hex16()}`, role: 'user', text: start.userText, at });
          if (failure !== undefined || !parsed) {
            next.conversation.push({ id: `m_${hex16()}`, role: 'error', text: `AI 输出无效：${failure ?? '未知错误'}`, at });
          } else {
            const item: Extract<LaneChatMessage, { role: 'assistant' }> = {
              id: `m_${hex16()}`, role: 'assistant', text: parsed.reply, at,
            };
            if (candidate) {
              const proposalId = `pr_${hex16()}`;
              item.proposal = { id: proposalId, baseRevision: start.requestRevision, ...candidate };
              if (!next.proposalSignatures) next.proposalSignatures = {};
              next.proposalSignatures[proposalId] = start.contentSignature;
            }
            next.conversation.push(item);
          }
          if (next.input === start.userText) next.input = '';
          next.revision = current.revision + 1;
          next.updatedAt = at;
          await writeStored(ws, next);
          return publicDraft(next);
        });
      } finally {
        if (inFlight.get(key) === controller) inFlight.delete(key);
      }
    },
    close() {
      for (const controller of inFlight.values()) controller.abort();
      inFlight.clear();
    },
  };
}
