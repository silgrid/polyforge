import { WriteRefused } from '../shared/contract.ts';
import { fetchWithLogin } from './host-login.ts';
import type { FileText, ReviewItem, SimRun } from './workflow-model.ts';

/**
 * The host's 工作流 routes (workstation/service/workflows.ts; lanes/D26-dist/WFS/interface.md, cited below as WFS §n).
 * A lane's detail is `pf workflows show` as is, a simulation `pf workflows simulate` (lanes/D26-dist/WFG/interface.md);
 * the host keeps the drafts, their revs, the diffs and the publish preview.
 */

export type Severity = 'error' | 'warning' | 'info';
/** WFC-* (pf validate, always errors), WFL-* (pf check) and WFS-* (the host's layout and size checks); `file` relative to the lane. */
export type Finding = { code: string; file: string; line?: number; path?: string; message: string; severity: Severity; rule?: string };
export type Chain = { models: string[]; from: string };
/** One step of `pf workflows show` (WFG §1.1), the keys this page shows. */
export type LaneStep = {
  id: string; index: number; gate: boolean; on_fail: string; waivable: boolean; skippable: boolean; rewind_only: boolean;
  protected_stop: boolean; human_mergeable: boolean; model_tier: string; model_candidates: string[]; tier_candidates: string[];
  budget: { wall_minutes: number; tool_minutes: number }; resources: { admission: string; locks: string[] };
  hub: { verbs: string[]; attrs: string[]; allowed: string[] }; wrap_attrs: string[];
  definition: { file: string; from: Resolved };
  skill: { name: string; description: string; file: string; from: Resolved; commands: string[] } | null;
  host_effective: Chain;
};
export type Resolved = 'lane' | 'shared' | 'missing';
/** `pf workflows show` (WFG §1.1). */
export type Lane = {
  name: string; source: 'builtin' | 'workspace' | ''; ok: boolean; errors: Finding[]; description: string;
  acceptance: 'required' | 'none'; exclusive: boolean; max_rewinds: number; landing_lock: { enter: string; exit: string } | null;
  epic: boolean; steps: LaneStep[];
};

export type WorkflowRow = {
  name: string; source: 'builtin' | 'workspace'; description: string;
  /** Unknown (null) when pf could not describe the lane. */
  steps: number | null;
  /** Its steps' ids, which the list's search matches; empty when pf could not describe the lane. */
  stepIds: string[];
  /** pf validate's verdict; null when it could not be read. */
  ok: boolean | null;
  errors: number;
  /** A workspace lane named like a built-in one: the built-in wins and this one never runs (WFC-122). */
  shadowed: boolean;
  /** The published version this page wrote last; null for a built-in or hand-written lane. */
  version: number | null;
  /** The drafts aimed at this lane. */
  drafts: string[];
};
export type DraftRow = { id: string; lane: string; head: number; ok: boolean; updatedAt: number; rejected: boolean;
  /** Its head is exactly the workspace's lane of that name: nothing in it is unpublished. */
  matchesPublished: boolean };
export type WorkflowList = { workspace: string; builtin: WorkflowRow[]; custom: WorkflowRow[]; drafts: DraftRow[]; issue?: string };
/** A published lane with its files' text, each step's definition and skill (WFS §1.2). */
export type WorkflowDetail = {
  lane: Lane; texts: FileText[]; version: number | null;
  definitions: Record<string, { from: Resolved; text: string | null }>;
  skills: Record<string, { name: string; from: Resolved; text: string | null }>;
};
export type WorkItemRef = { id: string; slug?: string; project: string; profile: string; status: string; goal: string };
export type FileDiff = { path: string; status: 'added' | 'removed' | 'modified'; patch: string; added: number; removed: number };
export type Simulation = { ok: boolean; scenarios: SimRun[] };
export type RevSummary = { rev: number; author: 'import' | 'owner' | 'ai'; note: string; at: number; ok: boolean; errors: number; warnings: number };
/** A draft at one rev (WFS §2.2). `show` is that rev's `pf workflows show`, for its DAG (requested of WFS; absent: no DAG). */
export type Draft = {
  id: string; lane: string; workspace: string; head: number; editing: boolean;
  rev: RevSummary & { files: FileText[]; findings: Finding[]; review: ReviewItem[]; simulate: Simulation | null; simulateError?: string;
    show: Lane | null };
  revs: RevSummary[];
  /** The last patch the host refused, while no patch has passed since. */
  rejected: { author: 'owner' | 'ai'; baseRev: number; note: string; findings: Finding[] } | null;
  published: { version: number | null } | null;
  sessionId: string | null;
};
/** The publish preview (WFS §2.7): checked again at once; a script item carries its whole text. */
export type PublishPreview = {
  rev: number; contentHash: string; reviewHash: string; ok: boolean; refusal: string | null; findings: Finding[];
  review: ReviewItem[]; target: { exists: boolean; contentHash: string | null; version: number | null }; diff: FileDiff[];
  workItems: WorkItemRef[]; queueIssues: string[];
};
export type DeletePreview = { lane: string; workItems: WorkItemRef[]; queueIssues: string[]; expect: string };

type Json = Record<string, unknown>;
/** A refusal the host named (`code`, WFS §0): the page branches on it and shows `error` as is. */
export class WorkflowRefusal extends WriteRefused {
  readonly code: string;
  readonly body: Json;

  constructor(message: string, code: string, body: Json) {
    super(message);
    this.code = code;
    this.body = body;
  }
}

const base = '/api/workflows';
const drafts = '/api/workflow-drafts';

async function request(path: string, init: { method?: string; body?: unknown; signal?: AbortSignal } = {}): Promise<Json> {
  let response: Response;
  try {
    response = await fetchWithLogin(path, {
      method: init.method ?? 'GET', signal: init.signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
      ...(init.body !== undefined ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
    });
  } catch (error) {
    if (init.signal?.aborted) throw error;
    throw new Error('无法连接主机，请稍后重试。', { cause: error });
  }
  const data: unknown = await response.json().catch(() => undefined);
  const row = data && typeof data === 'object' && !Array.isArray(data) ? data as Json : undefined;
  if (response.status === 401) throw new Error('主机登录已失效，请重新登录主机。');
  if (!response.ok) {
    const message = typeof row?.error === 'string' && row.error ? row.error : `主机请求失败（HTTP ${response.status}）。`;
    if (row && typeof row.code === 'string') throw new WorkflowRefusal(message, row.code, row);
    // A write the host refused changed nothing; other failures may have.
    throw response.status === 400 || response.status === 403 || response.status === 409 || response.status === 422
      ? new WriteRefused(message) : new Error(message);
  }
  if (!row) throw new Error('主机未返回工作流数据。');
  return row;
}

const text = (value: unknown) => typeof value === 'string' ? value : '';
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const object = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const maybeCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const garbled = () => new Error('主机返回了无法识别的工作流数据。');
const severities = new Set(['error', 'warning', 'info']);

export function findings(value: unknown): Finding[] {
  return list(value).map(item => {
    const row = object(item);
    return {
      code: text(row.code), file: text(row.file), message: text(row.message),
      severity: severities.has(row.severity as string) ? row.severity as Severity : 'error',
      ...(count(row.line) ? { line: count(row.line) } : {}), ...(text(row.path) ? { path: text(row.path) } : {}),
      ...(text(row.rule) ? { rule: text(row.rule) } : {}),
    };
  });
}

const resolved = (value: unknown): Resolved => value === 'lane' || value === 'shared' ? value : 'missing';

function laneStep(value: unknown, index: number): LaneStep {
  const row = object(value);
  if (typeof row.id !== 'string' || !row.id) throw garbled();
  const skill = row.skill && typeof row.skill === 'object' ? object(row.skill) : undefined;
  const hub = object(row.hub);
  const resources = object(row.resources);
  const budget = object(row.budget);
  const effective = object(row.host_effective);
  return {
    id: row.id, index: typeof row.index === 'number' ? count(row.index) : index, gate: row.gate === true, on_fail: text(row.on_fail),
    waivable: row.waivable === true, skippable: row.skippable === true, rewind_only: row.rewind_only === true,
    protected_stop: row.protected_stop === true, human_mergeable: row.human_mergeable === true, model_tier: text(row.model_tier),
    model_candidates: strings(row.model_candidates), tier_candidates: strings(row.tier_candidates),
    budget: { wall_minutes: count(budget.wall_minutes), tool_minutes: count(budget.tool_minutes) },
    resources: { admission: text(resources.admission), locks: strings(resources.locks) },
    hub: { verbs: strings(hub.verbs), attrs: strings(hub.attrs), allowed: strings(hub.allowed) }, wrap_attrs: strings(row.wrap_attrs),
    definition: { file: text(object(row.definition).file), from: resolved(object(row.definition).from) },
    skill: skill ? { name: text(skill.name), description: text(skill.description), file: text(skill.file), from: resolved(skill.from),
      commands: strings(skill.commands) } : null,
    host_effective: { models: strings(effective.models), from: text(effective.from) },
  };
}

/** `pf workflows show`'s document (WFG §1.1); its loader errors are pf validate's (WFC-*, errors). */
export function lane(value: unknown): Lane {
  const row = object(value);
  if (typeof row.name !== 'string' || !row.name || !Array.isArray(row.steps)) throw garbled();
  const lock = object(row.landing_lock);
  return {
    name: row.name, source: row.source === 'builtin' || row.source === 'workspace' ? row.source : '', ok: row.ok === true,
    errors: findings(list(row.errors).map(item => ({ ...object(item), severity: 'error', rule: 'load' }))), description: text(row.description),
    acceptance: row.acceptance === 'none' ? 'none' : 'required', exclusive: row.exclusive === true, max_rewinds: count(row.max_rewinds),
    landing_lock: text(lock.enter) && text(lock.exit) ? { enter: text(lock.enter), exit: text(lock.exit) } : null,
    epic: row.epic === true, steps: row.steps.map(laneStep),
  };
}

function review(value: unknown): ReviewItem[] {
  return list(value).flatMap((item): ReviewItem[] => {
    const entry = object(item);
    if (entry.kind === 'script' && text(entry.path)) {
      return [{ kind: 'script', path: text(entry.path), sha256: text(entry.sha256), size: count(entry.size),
        referenced_by: list(entry.referenced_by).map(ref => ({ step: text(object(ref).step), via: text(object(ref).via) })),
        ...(typeof entry.text === 'string' ? { text: entry.text } : {}) }];
    }
    if (entry.kind === 'key' && text(entry.key)) {
      return [{ kind: 'key', key: text(entry.key), step: text(entry.step), file: text(entry.file), path: text(entry.path), value: text(entry.value),
        ...(count(entry.line) ? { line: count(entry.line) } : {}) }];
    }
    return [];
  });
}

const finals = new Set(['completed', 'failed_gate', 'cancelled', 'blocked', 'awaiting_owner', 'limit', '']);

/** `pf workflows simulate`'s document (WFG §3.2). */
export function simulation(value: unknown): Simulation | null {
  if (!value || typeof value !== 'object') return null;
  const row = object(value);
  const scenarios = list(row.scenarios).map((item): SimRun => {
    const run = object(item);
    return {
      name: text(run.name), file: text(run.file), auto: text(run.auto), ok: run.ok === true, error: text(run.error),
      final: (finals.has(run.final as string) ? run.final : '') as SimRun['final'], steps: strings(run.steps), asks: count(run.asks),
      rewinds: count(run.rewinds),
      timeline: list(run.timeline).map(object).filter(event => typeof event.kind === 'string' && typeof event.seq === 'number')
        .map(event => event as SimRun['timeline'][number]),
      expect: run.expect && typeof run.expect === 'object' ? object(run.expect) : null, mismatches: strings(run.mismatches),
    };
  });
  return { ok: row.ok === true && scenarios.every(run => run.ok), scenarios };
}

function workflowRow(value: unknown, source: WorkflowRow['source']): WorkflowRow {
  const row = object(value);
  if (typeof row.name !== 'string' || !row.name) throw garbled();
  return { name: row.name, source, description: text(row.description), steps: maybeCount(row.steps), stepIds: strings(row.stepIds),
    ok: typeof row.ok === 'boolean' ? row.ok : null, errors: count(row.errors), shadowed: row.shadowed === true,
    version: maybeCount(row.version), drafts: strings(row.drafts) };
}

function draftRow(value: unknown): DraftRow {
  const row = object(value);
  if (typeof row.id !== 'string' || !row.id || typeof row.lane !== 'string') throw garbled();
  return { id: row.id, lane: row.lane, head: count(row.head), ok: row.ok === true, updatedAt: count(row.updatedAt), rejected: row.rejected === true,
    matchesPublished: row.matchesPublished === true };
}

function revSummary(value: unknown): RevSummary {
  const row = object(value);
  return { rev: count(row.rev), author: row.author === 'ai' || row.author === 'owner' ? row.author : 'import', note: text(row.note),
    at: count(row.at), ok: row.ok === true, errors: count(row.errors), warnings: count(row.warnings) };
}

function draft(value: unknown): Draft {
  const row = object(value);
  const head = object(row.draft);
  const rev = object(row.rev);
  if (typeof head.id !== 'string' || !head.id || typeof head.lane !== 'string' || !Array.isArray(rev.files)) throw garbled();
  const rejected = row.rejected && typeof row.rejected === 'object' ? object(row.rejected) : undefined;
  const published = row.published && typeof row.published === 'object' ? object(row.published) : undefined;
  return {
    id: head.id, lane: head.lane, workspace: text(head.workspace), head: count(head.head), editing: head.editing === true,
    rev: {
      ...revSummary(rev),
      files: rev.files.flatMap(item => typeof object(item).path === 'string' && typeof object(item).text === 'string'
        ? [{ path: object(item).path as string, text: object(item).text as string }] : []),
      findings: findings(rev.findings), review: review(rev.review), simulate: simulation(rev.simulate),
      show: rev.show && typeof rev.show === 'object' ? lane(rev.show) : null,
    },
    revs: list(row.revs).map(revSummary),
    rejected: rejected ? { author: rejected.author === 'owner' ? 'owner' : 'ai', baseRev: count(rejected.baseRev), note: text(rejected.note),
      findings: findings(rejected.findings) } : null,
    published: published ? { version: maybeCount(published.version) } : null,
    sessionId: text(row.sessionId) || null,
  };
}

const workItems = (value: unknown): WorkItemRef[] => list(value).map(item => {
  const row = object(item);
  return { id: text(row.id), project: text(row.project), profile: text(row.profile), status: text(row.status), goal: text(row.goal),
    ...(text(row.slug) ? { slug: text(row.slug) } : {}) };
});

function fileDiffs(value: unknown): FileDiff[] {
  return list(value).map(item => {
    const row = object(item);
    return { path: text(row.path), status: row.status === 'added' || row.status === 'removed' ? row.status : 'modified',
      patch: text(row.patch), added: count(row.added), removed: count(row.removed) };
  });
}

function publishPreview(value: unknown): PublishPreview {
  const row = object(value);
  if (typeof row.contentHash !== 'string' || typeof row.reviewHash !== 'string') throw garbled();
  const target = object(row.target);
  return {
    rev: count(row.rev), contentHash: row.contentHash, reviewHash: row.reviewHash, ok: row.ok === true,
    refusal: text(row.refusal) || null, findings: findings(row.findings), review: review(row.review),
    target: { exists: target.exists === true, contentHash: text(target.contentHash) || null, version: maybeCount(target.version) },
    diff: fileDiffs(row.diff), workItems: workItems(row.workItems), queueIssues: strings(row.queueIssues),
  };
}

const scoped = (workspace: string, extra: Record<string, string> = {}) => `?${new URLSearchParams({ workspace, ...extra })}`;
const at = (id: string) => `${drafts}/${encodeURIComponent(id)}`;

/** Built-in lanes, the workspace's own lanes and the drafts for it (WFS §1.1). */
export async function listWorkflows(workspace: string, signal?: AbortSignal): Promise<WorkflowList> {
  const row = await request(`${base}${scoped(workspace)}`, { signal });
  if (!Array.isArray(row.builtin) || !Array.isArray(row.custom)) throw garbled();
  return {
    workspace: text(row.workspace) || workspace, builtin: row.builtin.map(item => workflowRow(item, 'builtin')),
    custom: row.custom.map(item => workflowRow(item, 'workspace')), drafts: list(row.drafts).map(draftRow),
    ...(text(row.issue) ? { issue: text(row.issue) } : {}),
  };
}

/** A lane of the workspace's lane set, built-in or its own (WFS §1.2). */
export async function readWorkflow(name: string, workspace: string, signal?: AbortSignal): Promise<WorkflowDetail> {
  const row = await request(`${base}/${encodeURIComponent(name)}${scoped(workspace)}`, { signal });
  const texts = Object.entries(object(row.texts)).flatMap(([path, value]) => typeof value === 'string' ? [{ path, text: value }] : []);
  const entries = <T,>(value: unknown, map: (item: Json) => T) => Object.fromEntries(Object.entries(object(value)).map(([key, item]) => [key, map(object(item))]));
  return {
    lane: lane(row.show), texts, version: maybeCount(row.version),
    definitions: entries(row.definitions, item => ({ from: resolved(item.from), text: typeof item.text === 'string' ? item.text : null })),
    skills: entries(row.skills, item => ({ name: text(item.name), from: resolved(item.from), text: typeof item.text === 'string' ? item.text : null })),
  };
}

/** What deleting a workspace lane would strand (WFS §1.4): its unfinished work items; `expect` confirms this preview. */
export async function deletePreview(name: string, workspace: string, signal?: AbortSignal): Promise<DeletePreview> {
  const row = await request(`${base}/${encodeURIComponent(name)}/delete${scoped(workspace)}`, { signal });
  if (typeof row.expect !== 'string') throw garbled();
  return { lane: text(row.lane) || name, workItems: workItems(row.workItems), queueIssues: strings(row.queueIssues), expect: row.expect };
}

/** Deletes a workspace lane against its preview; a changed lane or queue answers `stale-preview` with the new one. */
export async function deleteWorkflow(name: string, workspace: string, expect: string): Promise<void> {
  await request(`${base}/${encodeURIComponent(name)}${scoped(workspace, { expect })}`, { method: 'DELETE' });
}

export const stalePreview = (error: unknown) => error instanceof WorkflowRefusal && error.code === 'stale-preview' ? error.body.preview : undefined;
export const deletePreviewOf = (value: unknown): DeletePreview => {
  const row = object(value);
  return { lane: text(row.lane), workItems: workItems(row.workItems), queueIssues: strings(row.queueIssues), expect: text(row.expect) };
};

export type DraftSource = { source: 'blank' } | { source: 'builtin' | 'workspace'; lane: string };

/** A new draft named `name`: blank, or a copy of a lane; editing a workspace lane is a draft of it under its own name. */
export async function createDraft(input: { workspace: string; name: string; from: DraftSource }): Promise<Draft> {
  return draft(await request(drafts, { method: 'POST', body: input }));
}

export async function readDraft(id: string, signal?: AbortSignal): Promise<Draft> {
  return draft(await request(at(id), { signal }));
}

export async function deleteDraft(id: string): Promise<void> {
  await request(at(id), { method: 'DELETE' });
}

/** Checks the head rev again (the host's tiers may have changed); no new rev. */
export async function validateDraft(id: string): Promise<{ ok: boolean; findings: Finding[] }> {
  const row = await request(`${at(id)}/validate`, { method: 'POST', body: {} });
  return { ok: row.ok === true, findings: findings(row.findings) };
}

/** Runs the head's scenarios and the automatic ones (WFS §2.5); pf never runs a lane script. */
export async function simulateDraft(id: string): Promise<{ simulate: Simulation | null; error: string | null }> {
  const row = await request(`${at(id)}/simulate`, { method: 'POST', body: {} });
  return { simulate: simulation(row.simulate), error: text(row.error) || null };
}

/** The head against the published lane (or empty), or against the rev before it. */
export async function draftDiff(id: string, from: 'published' | number): Promise<FileDiff[]> {
  const row = await request(`${at(id)}/diff?${new URLSearchParams({ from: String(from) })}`);
  return fileDiffs(row.files);
}

/** A file written by hand: the same patch path as the AI's, checked before it becomes a rev (WFS §2.3). */
export async function patchDraft(id: string, input: { baseRev: number; path: string; text: string; create: boolean; note: string }): Promise<void> {
  await request(`${at(id)}/patch`, { method: 'POST', body: {
    baseRev: input.baseRev, note: input.note, files: [{ path: input.path, op: input.create ? 'create' : 'replace', text: input.text }],
  } });
}

export async function readPublishPreview(id: string, signal?: AbortSignal): Promise<PublishPreview> {
  return publishPreview(await request(`${at(id)}/publish`, { signal }));
}

export const publishPreviewOf = publishPreview;

/** Publishes what the preview showed; the host answers `stale-preview` (with the new one) when anything changed since. */
export async function publishDraft(id: string, preview: PublishPreview): Promise<{ lane: string; version: number }> {
  const row = await request(`${at(id)}/publish`, { method: 'POST', body: {
    rev: preview.rev, contentHash: preview.contentHash, reviewHash: preview.reviewHash, target: preview.target.contentHash,
  } });
  if (typeof row.lane !== 'string') throw garbled();
  return { lane: row.lane, version: count(row.version) };
}

/** The draft's workflow-author session, created on first use (the host returns the same one after that, WFS §5). */
export async function startAuthorSession(id: string): Promise<string> {
  const row = await request('/api/sessions', { method: 'POST', body: { kind: 'workflow-author', draftId: id } });
  if (typeof row.sessionId !== 'string' || !row.sessionId) throw garbled();
  return row.sessionId;
}
