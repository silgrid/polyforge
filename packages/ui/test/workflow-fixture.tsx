import { useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { WorkflowCreateDialog, WorkflowDraftEditor } from '@polyforge/ui';
import type { LaneChatMessage, LaneClient, LaneDraft, LaneDraftHeader, LaneDraftOpen, LaneEntry, LaneFiles } from '@polyforge/contract';
const clone = <T,>(value: T): T => structuredClone(value);
const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });
const now = () => '2026-01-01T00:00:00.000Z';
type StoredLane = { header: LaneDraftHeader; body: string; files: LaneFiles };
const storedLane = (header: LaneDraftHeader, body: string, files: LaneFiles): StoredLane => ({ header, body, files });
const developHeader: LaneDraftHeader = { format: 1, lane: 'develop', summary: '默认开发', steps: [
  { id: 'sync', run: 'tool:sync', brief: '_shared/steps/sync.md', budget: '20m' }, { id: 'merge', run: 'tool:merge', back: ['sync'] }] };
const localHeader: LaneDraftHeader = { format: 1, lane: 'local', summary: '本地流程', steps: [{ id: 'build', run: 'session', brief: 'steps/build.md', budget: '30m' }] };
const installed = new Map<string, StoredLane>([
  ['develop', storedLane(developHeader, 'process', { '_shared/steps/sync.md': 'resolve' })],
  ['local', storedLane(localHeader, 'local body', { 'steps/build.md': 'build it' })],
]);
const builtins = new Set(['develop']);
const drafts = new Map<string, LaneDraft>();
const calls: Array<{ method: string; [key: string]: unknown }> = [];
const events: Array<{ kind: string; [key: string]: unknown }> = [];
const control = { failWrite: 0, writeDelayMs: 0, conflictNext: false, failSave: 0, failDelete: 0, applyFail: 0, failReadDraft: 0,
  takenNames: [] as string[], chatQueue: [] as Array<Record<string, any>>, chatDelayMs: 0 };
let nextDraft = 1, nextMessage = 1;
let refreshParticipant: { id: string; dirty(): boolean; flush?(): Promise<boolean> } | null = null;
let root: Root | null = null;
function entryOf(name: string): LaneEntry | undefined {
  const stored = installed.get(name);
  if (!stored) return undefined;
  const builtin = builtins.has(name);
  return { name, version: builtin ? 1 : 0, source: builtin ? 'factory' : 'workspace', hash: `sha256:${name}`, builtin, readonly: builtin,
    versionLabel: builtin ? '1' : `sha256:${name}`.slice(0, 12), header: clone(stored.header) };
}
function makeDraft(kind: LaneDraft['kind'], name: string, summary: string, header: LaneDraftHeader, body: string, files: LaneFiles, base?: LaneDraft['base']): LaneDraft {
  const draft: LaneDraft = { id: `dr_${nextDraft++}`, workspace: 'ws', project: 'p', profile: 'prof', kind, name, summary, header, body, files,
    conversation: [], input: '', revision: 1, base, createdAt: now(), updatedAt: now() };
  drafts.set(draft.id, draft); return draft;
}
function findProposal(draft: LaneDraft, id: string) {
  for (const message of draft.conversation) if (message.role === 'assistant' && message.proposal?.id === id) return message.proposal;
  return undefined;
}
const client: LaneClient = {
  async list() { return [...installed.keys()].flatMap(name => { const entry = entryOf(name); return entry ? [entry] : []; }); },
  async read(name) {
    const entry = entryOf(name), stored = installed.get(name);
    if (!entry || !stored) throw fail(404, 'lane-not-found', `未找到 ${name}`);
    return { files: clone(stored.files), header: clone(stored.header), pin: { source: entry.source, name, version: entry.version, hash: entry.hash! },
      hash: entry.hash!, builtin: entry.builtin!, readonly: entry.readonly!, versionLabel: entry.versionLabel! };
  },
  async publish() { throw new Error('unused'); }, async install() { throw new Error('unused'); }, async seeds() { return []; },
  async catalog() { return []; }, async catalogRead() { throw new Error('unused'); },
  async remove() { throw new Error('unused'); }, async installBuiltin() { throw new Error('unused'); },
  async copies() { return []; }, async openCopy() { throw new Error('unused'); }, async readCopy() { throw new Error('unused'); },
  async writeCopy() { throw new Error('unused'); }, async discardCopy() { throw new Error('unused'); },
  async saveCopy() { throw new Error('unused'); }, async versions() { return []; },
  async versionContent() { throw new Error('unused'); }, async startFromVersion() { throw new Error('unused'); },
  async ensureWorkflowSession() { throw new Error('unused'); }, async workflowSessions() { return []; },
  async drafts() { return [...drafts.values()].map(draft => ({ id: draft.id, kind: draft.kind, name: draft.name, summary: draft.summary,
    revision: draft.revision, updatedAt: draft.updatedAt, inputPending: draft.input.length > 0 })); },
  async openDraft(open: LaneDraftOpen) {
    calls.push({ method: 'openDraft', open });
    if (installed.has(open.name) || [...drafts.values()].some(draft => draft.name === open.name)) throw fail(409, 'lane-conflict', `同名工作流或草稿已存在：${open.name}`);
    if (open.kind === 'clone') {
      const source = open.source ? installed.get(open.source) : undefined;
      if (!source) throw fail(404, 'lane-not-found', `未找到克隆来源 ${open.source ?? ''}`);
      const header = { ...source.header, lane: open.name } as LaneDraftHeader, builtin = builtins.has(open.source!);
      return clone(makeDraft('clone', open.name, source.header.summary, header, source.body, { ...source.files }, { name: open.source!,
        source: builtin ? 'factory' : 'workspace', version: builtin ? 1 : 0, hash: `sha256:${open.source}`, builtin }));
    }
    const header: LaneDraftHeader = { format: 1, lane: open.name, summary: open.summary ?? '', steps: [] };
    return clone(makeDraft('new', open.name, open.summary ?? '', header, '', {}));
  },
  async readDraft(id) {
    calls.push({ method: 'readDraft', id });
    if (control.failReadDraft > 0) { control.failReadDraft--; throw fail(503, 'lane-unavailable', '读取草稿失败'); }
    const draft = drafts.get(id);
    if (!draft) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    return clone(draft);
  },
  async writeDraft(id, update) {
    calls.push({ method: 'writeDraft', id, update });
    if (control.writeDelayMs) await new Promise(resolve => setTimeout(resolve, control.writeDelayMs));
    const draft = drafts.get(id);
    if (!draft) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    if (update.name !== undefined && update.name !== draft.name && control.takenNames.includes(update.name)) throw fail(409, 'lane-name-conflict', `草稿名称 ${update.name} 已存在`);
    if (control.conflictNext) { control.conflictNext = false; draft.revision++; throw fail(409, 'lane-conflict', '草稿修订冲突'); }
    if (control.failWrite > 0) { control.failWrite--; throw fail(503, 'lane-unavailable', '服务暂时不可用'); }
    if (update.ifRevision !== draft.revision) throw fail(409, 'lane-conflict', '草稿修订冲突');
    const { ifRevision: _ifRevision, ...patch } = update;
    Object.assign(draft, patch, { revision: draft.revision + 1, updatedAt: now() });
    if (patch.header && patch.summary === undefined && typeof patch.header.summary === 'string') draft.summary = patch.header.summary;
    draft.header = { ...draft.header, lane: draft.name, summary: draft.summary };
    return clone(draft);
  },
  async deleteDraft(id, options) {
    calls.push({ method: 'deleteDraft', id, options });
    if (control.failDelete > 0) { control.failDelete--; throw fail(503, 'lane-unavailable', '删除失败'); }
    if (!drafts.has(id)) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    drafts.delete(id);
  },
  async saveDraft(id, input) {
    calls.push({ method: 'saveDraft', id, input });
    if (control.failSave > 0) { control.failSave--; throw fail(503, 'lane-unavailable', '保存失败'); }
    const draft = drafts.get(id);
    if (!draft) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    if (input.ifRevision !== draft.revision) throw fail(409, 'lane-conflict', '草稿修订冲突');
    if (!draft.name || draft.header.lane !== draft.name) throw fail(422, 'lane-invalid', 'lane 名称不一致');
    if (!draft.header.steps.length) throw fail(422, 'lane-invalid', '至少需要一个步骤');
    for (const step of draft.header.steps) if (step.brief && !(step.brief in draft.files)) throw fail(422, 'lane-invalid', `缺少说明 ${step.brief}`);
    drafts.delete(id); installed.delete(draft.name); builtins.delete(draft.name);
    installed.set(draft.name, { header: clone(draft.header), body: draft.body, files: clone(draft.files) });
    const entry = entryOf(draft.name)!;
    return { ...entry, files: clone(draft.files), pin: { source: 'workspace', name: draft.name, version: 0, hash: entry.hash! },
      header: clone(draft.header), hash: entry.hash!, builtin: false, readonly: false, versionLabel: entry.versionLabel! };
  },
  async applyProposal(id, input) {
    calls.push({ method: 'applyProposal', id, input });
    if (control.applyFail > 0) { control.applyFail--; throw fail(422, 'lane-invalid', 'AI 建议无效'); }
    const draft = drafts.get(id);
    if (!draft) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    const proposal = findProposal(draft, input.proposalId);
    if (!proposal) throw fail(404, 'lane-not-found', '未找到建议');
    if (input.ifRevision !== draft.revision || proposal.baseRevision !== draft.revision) throw fail(409, 'lane-stale', '建议已过期');
    if (!proposal.name || proposal.header.lane !== proposal.name || !proposal.header.steps.length) throw fail(422, 'lane-invalid', 'AI 建议无效');
    Object.assign(draft, { name: proposal.name, summary: proposal.summary, header: clone(proposal.header), body: proposal.body,
      files: clone(proposal.files), revision: draft.revision + 1, updatedAt: now() });
    return clone(draft);
  },
  async chatDraft(id, input, signal) {
    calls.push({ method: 'chatDraft', id, input });
    const draft = drafts.get(id);
    if (!draft) throw fail(404, 'lane-not-found', `未找到草稿 ${id}`);
    const behavior = control.chatQueue.shift() ?? { kind: 'plain', text: '已收到，当前草稿未改动。' }, baseRevision = input.ifRevision;
    return await new Promise<LaneDraft>((resolve, reject) => {
      const aborted = () => Object.assign(new Error('已取消'), { name: 'AbortError' });
      const onAbort = () => { clearTimeout(timer); calls.push({ method: 'chatAborted', id }); reject(aborted()); };
      let timer: ReturnType<typeof setTimeout> | undefined;
      if (signal) { if (signal.aborted) { onAbort(); return; } signal.addEventListener('abort', onAbort, { once: true }); }
      const finish = () => {
        if (signal) signal.removeEventListener('abort', onAbort);
        if (behavior.kind === 'error') { reject(fail(503, 'lane-unavailable', behavior.message ?? '模型不可用')); return; }
        const snapshot = clone(draft), message = input.message ?? '', retry = input.retryLast === true;
        if (!retry) snapshot.conversation.push({ id: `m${nextMessage++}`, role: 'user', text: message, at: now() } satisfies LaneChatMessage);
        if (behavior.kind === 'serverError') snapshot.conversation.push({ id: `m${nextMessage++}`, role: 'error', text: behavior.message ?? 'AI 输出无效', at: now() });
        else if (behavior.kind === 'proposal') snapshot.conversation.push({ id: `m${nextMessage++}`, role: 'assistant', text: behavior.text ?? '建议修改草稿。', at: now(),
          proposal: { id: behavior.proposalId ?? `p${nextMessage}`, baseRevision: behavior.baseRevision ?? baseRevision + 1, name: behavior.name ?? draft.name,
            summary: behavior.summary ?? draft.summary, header: behavior.header ?? clone(draft.header), body: behavior.body ?? draft.body, files: behavior.files ?? clone(draft.files) } });
        else snapshot.conversation.push({ id: `m${nextMessage++}`, role: 'assistant', text: behavior.text ?? '收到。', at: now() });
        const lastUser = [...snapshot.conversation].reverse().find(item => item.role === 'user');
        if (lastUser && 'text' in lastUser && snapshot.input === lastUser.text) snapshot.input = '';
        snapshot.revision = draft.revision + 1; snapshot.updatedAt = now();
        drafts.set(id, snapshot); resolve(clone(snapshot));
      };
      const delay = behavior.delayMs ?? control.chatDelayMs;
      if (delay) timer = setTimeout(finish, delay); else finish();
    });
  },
};
function Harness({ config }: { config: Record<string, any> }) {
  const app = useMemo(() => client, []);
  const [view, setView] = useState<{ kind: string; draftId?: string }>({ kind: config.mode, draftId: config.draftId });
  const onOpened = (draft: LaneDraft) => { events.push({ kind: 'opened', draft }); if (config.afterOpen === 'editor') setView({ kind: 'editor', draftId: draft.id }); };
  if (view.kind === 'create' || view.kind === 'clone') return <WorkflowCreateDialog client={app} mode={view.kind === 'clone' ? 'clone' : 'new'}
    source={config.source ? entryOf(config.source) : undefined} initialName={config.initialName} initialInput={config.initialInput}
    onOpened={onOpened} onClose={() => events.push({ kind: 'closed' })}/>;
  return <WorkflowDraftEditor client={app} draftId={view.draftId ?? config.draftId} models={config.models}
    onBack={() => events.push({ kind: 'back' })} onSaved={entry => events.push({ kind: 'saved', entry })}
    onDiscarded={() => events.push({ kind: 'discarded' })} registerRefresh={config.noRefresh ? undefined : participant => {
      refreshParticipant = participant; return () => { if (refreshParticipant === participant) refreshParticipant = null; };
    }}/>;
}
function mount(config: Record<string, any>) {
  if (root) root.unmount();
  const main = document.querySelector('main') ?? document.body.appendChild(document.createElement('main'));
  root = createRoot(main); root.render(<Harness config={config}/>);
}
const wf = {
  control, calls, events, mount,
  unmount() { root?.unmount(); root = null; },
  draft(id: string) { const draft = drafts.get(id); return draft ? clone(draft) : undefined; },
  seed(input: Partial<LaneDraft> & { name: string }) {
    const header = (input.header ?? { format: 1, lane: input.name, summary: input.summary ?? input.name, steps: [] }) as LaneDraftHeader;
    const draft = makeDraft(input.kind ?? 'edit', input.name, input.summary ?? header.summary ?? '', header, input.body ?? '', input.files ?? {}, input.base);
    if (input.conversation) draft.conversation = clone(input.conversation);
    if (input.input !== undefined) draft.input = input.input;
    if (input.baseline) draft.baseline = clone(input.baseline);
    if (input.previous) draft.previous = clone(input.previous);
    return draft.id;
  },
  bump(id: string) { const draft = drafts.get(id); if (draft) draft.revision++; },
  externalWrite(id: string, patch: Partial<LaneDraft>) { const draft = drafts.get(id); if (!draft) return; Object.assign(draft, patch, { revision: draft.revision + 1, updatedAt: now() }); return clone(draft); },
  installed() { return { names: [...installed.keys()], entries: [...installed.keys()].map(name => entryOf(name)!) }; },
  refreshDirty() { return refreshParticipant?.dirty() ?? false; },
  refreshFlush() { return refreshParticipant?.flush?.() ?? Promise.resolve(false); },
  refreshId() { return refreshParticipant?.id ?? null; },
};
(window as any).__wf = wf;
