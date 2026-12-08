import { record } from '../shared/wire.ts';
import { HostError, hostJson } from './host-login.ts';
import type { HostJsonInit } from './host-login.ts';
import type { FileText, ReviewItem, SimRun } from './workflow-model.ts';

/**
 * The host's 工作流 routes (workstation/service/workflows.ts; lanes/D26-dist/WFS/interface.md, cited below as WFS §n).
 * A lane's detail is `pf workflows show` as is, a simulation `pf workflows simulate` (lanes/D26-dist/WFG/interface.md);
 * the host keeps the drafts, their revs and diffs, and saves a rev as an installed lane of this host. An installed
 * factory lane is restored to the factory version or kept as edited, never removed; the owner's own lanes are removed.
 */

export type Severity = 'error' | 'warning' | 'info';
/** WFC-* (pf validate, always errors), WFL-* (pf check) and WFS-* (the host's layout and size checks); `file` relative to the lane. */
export type Finding = { code: string; file: string; line?: number; path?: string; message: string; severity: Severity; rule?: string };
export type Chain = { models: string[]; from: string };
/**
 * A step's access as `pf workflows show` prints it (workflow contract, "access keys"): the keys some layer declares — the
 * step's own, else the lane's defaults.access —, absent when none does (each undeclared key keeps the built-in default).
 */
export type StepAccess = { files?: 'any' | 'workspace' | 'read-only'; network?: 'open' | 'off'; deny?: string[] };
/** One step of `pf workflows show` (WFG §1.1), the keys this page shows. */
export type LaneStep = {
  id: string; index: number; gate: boolean; on_fail: string; waivable: boolean; skippable: boolean; rewind_only: boolean;
  human_mergeable: boolean; model_candidates: string[];
  budget: { wall_minutes: number; tool_minutes: number }; resources: { admission: string; locks: string[] };
  hub: { verbs: string[]; attrs: string[]; allowed: string[] }; wrap_attrs: string[];
  definition: { file: string; from: Resolved };
  skill: { name: string; description: string; file: string; from: Resolved; commands: string[] } | null;
  host_effective: Chain;
  access?: StepAccess;
};
export type Resolved = 'lane' | 'shared' | 'missing';
/** `pf workflows show` (WFG §1.1). */
export type Lane = {
  name: string; source: 'builtin' | 'workspace' | ''; ok: boolean; errors: Finding[]; description: string;
  acceptance: 'required' | 'none'; exclusive: boolean; max_rewinds: number; landing_lock: { enter: string; exit: string } | null;
  epic: boolean; steps: LaneStep[];
};

/** An installed lane's state: as shipped, edited, edited with a newer factory version waiting, the owner's own, or no longer shipped. */
export type InstalledState = 'factory' | 'modified' | 'update' | 'user' | 'retired';
export type WorkflowRow = {
  name: string; source: 'builtin' | 'workspace'; description: string;
  /** Unknown (null) when pf could not describe the lane. */
  steps: number | null;
  /** Its steps' ids, which the list's search matches; empty when pf could not describe the lane. */
  stepIds: string[];
  /** pf validate's verdict; null when it could not be read. */
  ok: boolean | null;
  errors: number;
  /** A local lane named like an installed one: the installed one wins and this one never runs (WFC-122). */
  shadowed: boolean;
  /** The drafts named like this lane. */
  drafts: string[];
  /** An installed lane on a host whose release installs its lanes: where it came from and its state. */
  origin?: 'factory' | 'user';
  state?: InstalledState;
};
export type DraftRow = { id: string; lane: string; head: number; ok: boolean; updatedAt: number; rejected: boolean; editing: boolean;
  /** Its last save, if any. */
  saved: { rev: number } | null;
  /** Its head is exactly what it saved last: nothing in it is unsaved. */
  matchesSaved: boolean };
/** Where a lane of the workspace can be analyzed: a project it maps on an AIHub. */
export type AnalysisPlaceRow = { profile: string; project: string };
/**
 * `writable`: the host runs installed lanes (synced from its release) that the page saves, restores and removes; a
 * development checkout's lanes are only read.
 */
export type WorkflowList = { workspace: string; builtin: WorkflowRow[]; local: WorkflowRow[]; drafts: DraftRow[]; places: AnalysisPlaceRow[];
  writable: boolean; issue?: string };
/** A built-in or local lane with its files' text, each step's definition and skill (WFS §1.2). */
export type WorkflowDetail = {
  lane: Lane; texts: FileText[];
  definitions: Record<string, { from: Resolved; text: string | null }>;
  skills: Record<string, { name: string; from: Resolved; text: string | null }>;
};
export type FileDiff = { path: string; status: 'added' | 'removed' | 'modified'; patch: string; added: number; removed: number };
export type Simulation = { ok: boolean; scenarios: SimRun[] };
export type RevSummary = { rev: number; author: 'import' | 'owner' | 'ai'; note: string; at: number; ok: boolean; errors: number; warnings: number };
export type DraftBase = { source: 'blank' | 'builtin' | 'workspace' | 'draft' | ''; lane?: string };
/** A draft at one rev (WFS §2.2). `show` is that rev's `pf workflows show`, for its DAG (requested of WFS; absent: no DAG). */
export type Draft = {
  id: string; lane: string; workspace: string; head: number;
  /** It edits the installed lane of its name (a save replaces it). */
  editing: boolean;
  base: DraftBase;
  rev: RevSummary & { files: FileText[]; findings: Finding[]; review: ReviewItem[]; simulate: Simulation | null; simulateError?: string;
    show: Lane | null };
  revs: RevSummary[];
  /** The last patch the host refused, while no patch has passed since. */
  rejected: { author: 'owner' | 'ai'; baseRev: number; note: string; findings: Finding[] } | null;
  /** Its last save: the rev. */
  saved: { rev: number } | null;
  sessionId: string | null;
};
/**
 * A save review: the rev judged again; the installed lane it replaces (`exists`; its origin and state) or a new one; the
 * whole diff against it; a script item carries its whole text; `blockers` why it cannot be saved.
 */
export type SavePreview = {
  rev: number; lane: string; exists: boolean; origin: 'factory' | 'user'; state: InstalledState | null; contentHash: string; reviewHash: string;
  ok: boolean; blockers: string[]; findings: Finding[]; review: ReviewItem[]; diff: FileDiff[];
};

type Json = Record<string, unknown>;

const base = '/api/workflows';
const drafts = '/api/workflow-drafts';

/** Statuses the routes refuse a write with before they change anything. */
const refusing = new Set([400, 403, 409, 422]);

/**
 * A refusal the host named (`code`, WFS §0) is a HostError the page branches on, its `error` shown as is. A write the
 * host refused — with a code, or a 400/403/409/422 — changed nothing (writeRefused); other failures may have.
 */
async function request(path: string, init: HostJsonInit = {}): Promise<Json> {
  try { return await hostJson(path, init); }
  catch (error) {
    if (!(error instanceof HostError) || (init.method ?? 'GET') === 'GET' || error.outcome || error.status === undefined ||
        !(error.code || refusing.has(error.status))) throw error;
    const { status, code, detail, body } = error;
    throw new HostError(error.message, { status, code, detail, body, outcome: 'refused', cause: error });
  }
}

const text = (value: unknown) => typeof value === 'string' ? value : '';
const strings = (value: unknown) => Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0;
const maybeCount = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
const garbled = () => new Error('主机返回了无法识别的工作流数据。');
const severities = new Set(['error', 'warning', 'info']);

export function findings(value: unknown): Finding[] {
  return list(value).map(item => {
    const row = record(item);
    return {
      code: text(row.code), file: text(row.file), message: text(row.message),
      severity: severities.has(row.severity as string) ? row.severity as Severity : 'error',
      ...(count(row.line) ? { line: count(row.line) } : {}), ...(text(row.path) ? { path: text(row.path) } : {}),
      ...(text(row.rule) ? { rule: text(row.rule) } : {}),
    };
  });
}

const resolved = (value: unknown): Resolved => value === 'lane' || value === 'shared' ? value : 'missing';

/** A step's `access` as show prints it: the keys it declares with a value of their set; undefined when it declares none. */
function stepAccess(value: unknown): StepAccess | undefined {
  const row = record(value);
  const access: StepAccess = {
    ...(row.files === 'any' || row.files === 'workspace' || row.files === 'read-only' ? { files: row.files } : {}),
    ...(row.network === 'open' || row.network === 'off' ? { network: row.network } : {}),
    ...(Array.isArray(row.deny) ? { deny: strings(row.deny) } : {}),
  };
  return Object.keys(access).length ? access : undefined;
}

function laneStep(value: unknown, index: number): LaneStep {
  const row = record(value);
  if (typeof row.id !== 'string' || !row.id) throw garbled();
  const skill = row.skill && typeof row.skill === 'object' ? record(row.skill) : undefined;
  const hub = record(row.hub);
  const resources = record(row.resources);
  const budget = record(row.budget);
  const effective = record(row.host_effective);
  const access = stepAccess(row.access);
  return {
    id: row.id, index: typeof row.index === 'number' ? count(row.index) : index, gate: row.gate === true, on_fail: text(row.on_fail),
    waivable: row.waivable === true, skippable: row.skippable === true, rewind_only: row.rewind_only === true,
    human_mergeable: row.human_mergeable === true,
    model_candidates: strings(row.model_candidates),
    budget: { wall_minutes: count(budget.wall_minutes), tool_minutes: count(budget.tool_minutes) },
    resources: { admission: text(resources.admission), locks: strings(resources.locks) },
    hub: { verbs: strings(hub.verbs), attrs: strings(hub.attrs), allowed: strings(hub.allowed) }, wrap_attrs: strings(row.wrap_attrs),
    definition: { file: text(record(row.definition).file), from: resolved(record(row.definition).from) },
    skill: skill ? { name: text(skill.name), description: text(skill.description), file: text(skill.file), from: resolved(skill.from),
      commands: strings(skill.commands) } : null,
    host_effective: { models: strings(effective.models), from: text(effective.from) },
    ...(access ? { access } : {}),
  };
}

/** `pf workflows show`'s document (WFG §1.1); its loader errors are pf validate's (WFC-*, errors). */
export function lane(value: unknown): Lane {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name || !Array.isArray(row.steps)) throw garbled();
  const lock = record(row.landing_lock);
  return {
    name: row.name, source: row.source === 'builtin' || row.source === 'workspace' ? row.source : '', ok: row.ok === true,
    errors: findings(list(row.errors).map(item => ({ ...record(item), severity: 'error', rule: 'load' }))), description: text(row.description),
    acceptance: row.acceptance === 'none' ? 'none' : 'required', exclusive: row.exclusive === true, max_rewinds: count(row.max_rewinds),
    landing_lock: text(lock.enter) && text(lock.exit) ? { enter: text(lock.enter), exit: text(lock.exit) } : null,
    epic: row.epic === true, steps: row.steps.map(laneStep),
  };
}

function review(value: unknown): ReviewItem[] {
  return list(value).flatMap((item): ReviewItem[] => {
    const entry = record(item);
    if (entry.kind === 'script' && text(entry.path)) {
      return [{ kind: 'script', path: text(entry.path), sha256: text(entry.sha256), size: count(entry.size),
        referenced_by: list(entry.referenced_by).map(ref => ({ step: text(record(ref).step), via: text(record(ref).via) })),
        ...(typeof entry.text === 'string' ? { text: entry.text } : {}) }];
    }
    if (entry.kind === 'key' && text(entry.key)) {
      return [{ kind: 'key', key: text(entry.key), step: text(entry.step), file: text(entry.file), path: text(entry.path), value: text(entry.value),
        ...(count(entry.line) ? { line: count(entry.line) } : {}) }];
    }
    return [];
  });
}

const finals = new Set(['completed', 'failed_gate', 'cancelled', 'blocked', 'limit', '']);

/** `pf workflows simulate`'s document (WFG §3.2). */
export function simulation(value: unknown): Simulation | null {
  if (!value || typeof value !== 'object') return null;
  const row = record(value);
  const scenarios = list(row.scenarios).map((item): SimRun => {
    const run = record(item);
    return {
      name: text(run.name), file: text(run.file), auto: text(run.auto), ok: run.ok === true, error: text(run.error),
      final: (finals.has(run.final as string) ? run.final : '') as SimRun['final'], steps: strings(run.steps),
      rewinds: count(run.rewinds),
      timeline: list(run.timeline).map(record).filter(event => typeof event.kind === 'string' && typeof event.seq === 'number')
        .map(event => event as SimRun['timeline'][number]),
      expect: run.expect && typeof run.expect === 'object' ? record(run.expect) : null, mismatches: strings(run.mismatches),
    };
  });
  return { ok: row.ok === true && scenarios.every(run => run.ok), scenarios };
}

const installedStates = new Set(['factory', 'modified', 'update', 'user', 'retired']);
const installedState = (value: unknown): InstalledState | null => installedStates.has(value as string) ? value as InstalledState : null;

function workflowRow(value: unknown, source: WorkflowRow['source']): WorkflowRow {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name) throw garbled();
  const state = installedState(row.state);
  return { name: row.name, source, description: text(row.description), steps: maybeCount(row.steps), stepIds: strings(row.stepIds),
    ok: typeof row.ok === 'boolean' ? row.ok : null, errors: count(row.errors), shadowed: row.shadowed === true, drafts: strings(row.drafts),
    ...(state ? { state, origin: row.origin === 'factory' ? 'factory' : 'user' } : {}) };
}

/** A save's rev, or null. */
function savedAt(value: unknown): { rev: number } | null {
  if (!value || typeof value !== 'object') return null;
  const rev = count(record(value).rev);
  return rev ? { rev } : null;
}

function draftRow(value: unknown): DraftRow {
  const row = record(value);
  if (typeof row.id !== 'string' || !row.id || typeof row.lane !== 'string') throw garbled();
  return { id: row.id, lane: row.lane, head: count(row.head), ok: row.ok === true, updatedAt: count(row.updatedAt), rejected: row.rejected === true,
    editing: row.editing === true, saved: savedAt(row.saved), matchesSaved: row.matchesSaved === true };
}

function revSummary(value: unknown): RevSummary {
  const row = record(value);
  return { rev: count(row.rev), author: row.author === 'ai' || row.author === 'owner' ? row.author : 'import', note: text(row.note),
    at: count(row.at), ok: row.ok === true, errors: count(row.errors), warnings: count(row.warnings) };
}

function draft(value: unknown): Draft {
  const row = record(value);
  const head = record(row.draft);
  const rev = record(row.rev);
  if (typeof head.id !== 'string' || !head.id || typeof head.lane !== 'string' || !Array.isArray(rev.files)) throw garbled();
  const rejected = row.rejected && typeof row.rejected === 'object' ? record(row.rejected) : undefined;
  const base = record(head.base);
  return {
    id: head.id, lane: head.lane, workspace: text(head.workspace), head: count(head.head), editing: head.editing === true,
    base: { source: (['blank', 'builtin', 'workspace', 'draft'].includes(base.source as string) ? base.source : '') as DraftBase['source'],
      ...(text(base.lane) ? { lane: text(base.lane) } : {}) },
    rev: {
      ...revSummary(rev),
      files: rev.files.flatMap(item => typeof record(item).path === 'string' && typeof record(item).text === 'string'
        ? [{ path: record(item).path as string, text: record(item).text as string }] : []),
      findings: findings(rev.findings), review: review(rev.review), simulate: simulation(rev.simulate),
      show: rev.show && typeof rev.show === 'object' ? lane(rev.show) : null,
    },
    revs: list(row.revs).map(revSummary),
    rejected: rejected ? { author: rejected.author === 'owner' ? 'owner' : 'ai', baseRev: count(rejected.baseRev), note: text(rejected.note),
      findings: findings(rejected.findings) } : null,
    saved: savedAt(row.saved),
    sessionId: text(row.sessionId) || null,
  };
}

function fileDiffs(value: unknown): FileDiff[] {
  return list(value).map(item => {
    const row = record(item);
    return { path: text(row.path), status: row.status === 'added' || row.status === 'removed' ? row.status : 'modified',
      patch: text(row.patch), added: count(row.added), removed: count(row.removed) };
  });
}

function savePreview(value: unknown): SavePreview {
  const row = record(value);
  if (typeof row.contentHash !== 'string' || typeof row.reviewHash !== 'string') throw garbled();
  return {
    rev: count(row.rev), lane: text(row.lane), exists: row.exists === true, origin: row.origin === 'factory' ? 'factory' : 'user',
    state: installedState(row.state), contentHash: row.contentHash, reviewHash: row.reviewHash, ok: row.ok === true, blockers: strings(row.blockers),
    findings: findings(row.findings), review: review(row.review), diff: fileDiffs(row.diff),
  };
}

const textFiles = (value: unknown): FileText[] => Object.entries(record(value)).flatMap(([path, item]) => typeof item === 'string' ? [{ path, text: item }] : [])
  .sort((a, b) => a.path.localeCompare(b.path));
const stepDocs = (row: Json) => {
  const entries = <T,>(value: unknown, map: (item: Json) => T) => Object.fromEntries(Object.entries(record(value)).map(([key, item]) => [key, map(record(item))]));
  return {
    definitions: entries(row.definitions, item => ({ from: resolved(item.from), text: typeof item.text === 'string' ? item.text : null })),
    skills: entries(row.skills, item => ({ name: text(item.name), from: resolved(item.from), text: typeof item.text === 'string' ? item.text : null })),
  };
};

const scoped = (workspace: string, extra: Record<string, string> = {}) => `?${new URLSearchParams({ workspace, ...extra })}`;
const at = (id: string) => `${drafts}/${encodeURIComponent(id)}`;

/** The installed lanes, the workspace's local lanes, its drafts and where its lanes can be analyzed. */
export async function listWorkflows(workspace: string, signal?: AbortSignal): Promise<WorkflowList> {
  const row = await request(`${base}${scoped(workspace)}`, { signal });
  if (!Array.isArray(row.builtin) || !Array.isArray(row.local)) throw garbled();
  return {
    workspace: text(row.workspace) || workspace, builtin: row.builtin.map(item => workflowRow(item, 'builtin')),
    local: row.local.map(item => workflowRow(item, 'workspace')), drafts: list(row.drafts).map(draftRow),
    places: list(row.places).map(record).flatMap(item => text(item.profile) && text(item.project) ? [{ profile: text(item.profile), project: text(item.project) }] : []),
    writable: row.writable === true, ...(text(row.issue) ? { issue: text(row.issue) } : {}),
  };
}

/** A lane of the workspace's lane set, built-in or local (WFS §1.2). */
export async function readWorkflow(name: string, workspace: string, signal?: AbortSignal): Promise<WorkflowDetail> {
  const row = await request(`${base}/${encodeURIComponent(name)}${scoped(workspace)}`, { signal });
  return { lane: lane(row.show), texts: textFiles(row.texts), ...stepDocs(row) };
}

/** An installed lane against its factory version: the diff from the installed files to the release's. */
export async function readFactoryDiff(name: string, workspace: string, signal?: AbortSignal): Promise<{ state: InstalledState | null; diff: FileDiff[] }> {
  const row = await request(`${base}/${encodeURIComponent(name)}/factory${scoped(workspace)}`, { signal });
  return { state: installedState(row.state), diff: fileDiffs(row.diff) };
}

/** 换成出厂版本 (`factory`), 保留我的 (`keep`) or 删除 (`remove`) on an installed lane; answers its new state (null: gone). */
export async function changeInstalled(name: string, workspace: string, change: 'factory' | 'keep' | 'remove'): Promise<InstalledState | null> {
  const path = `${base}/${encodeURIComponent(name)}${change === 'remove' ? '' : `/${change}`}${scoped(workspace)}`;
  const row = await request(path, { method: change === 'remove' ? 'DELETE' : 'POST', ...(change === 'remove' ? {} : { body: {} }) });
  return installedState(row.state);
}

/** A refusal's fresh review (`stale-preview` carries it), when it is one. */
export const stalePreview = (error: unknown) => error instanceof HostError && error.code === 'stale-preview' ? error.body.preview : undefined;

export type DraftSource = { source: 'blank' } | { source: 'builtin' | 'workspace'; lane: string };

/** A new draft: blank, or a copy of an installed or local lane; named like an installed lane and started from it, it edits that lane. */
export async function createDraft(input: { workspace: string; name: string; from: DraftSource }): Promise<Draft> {
  return draft(await request(drafts, { method: 'POST', body: input }));
}

/** The draft at its head, or at `rev` (a rev never changes once made). */
export async function readDraft(id: string, signal?: AbortSignal, rev?: number): Promise<Draft> {
  return draft(await request(rev === undefined ? at(id) : `${at(id)}?${new URLSearchParams({ rev: String(rev) })}`, { signal }));
}

export async function deleteDraft(id: string): Promise<void> {
  await request(at(id), { method: 'DELETE' });
}

/** Checks the head rev again (the host default chain may have changed); no new rev. */
export async function validateDraft(id: string): Promise<{ ok: boolean; findings: Finding[] }> {
  const row = await request(`${at(id)}/validate`, { method: 'POST', body: {} });
  return { ok: row.ok === true, findings: findings(row.findings) };
}

/** Runs the head's scenarios and the automatic ones (WFS §2.5); pf never runs a lane script. */
export async function simulateDraft(id: string): Promise<{ simulate: Simulation | null; error: string | null }> {
  const row = await request(`${at(id)}/simulate`, { method: 'POST', body: {} });
  return { simulate: simulation(row.simulate), error: text(row.error) || null };
}

/** The head (or rev `to`) against the rev saved last (or empty), or against an earlier rev. */
export async function draftDiff(id: string, from: 'saved' | number, to?: number): Promise<FileDiff[]> {
  const row = await request(`${at(id)}/diff?${new URLSearchParams({ from: String(from), ...(to === undefined ? {} : { to: String(to) }) })}`);
  return fileDiffs(row.files);
}

/** A file written by hand: the same patch path as the AI's, checked before it becomes a rev (WFS §2.3). */
export async function patchDraft(id: string, input: { baseRev: number; path: string; text: string; create: boolean; note: string }): Promise<void> {
  await request(`${at(id)}/patch`, { method: 'POST', body: {
    baseRev: input.baseRev, note: input.note, files: [{ path: input.path, op: input.create ? 'create' : 'replace', text: input.text }],
  } });
}

/** The save review of the head (or rev `rev`). */
export async function readSavePreview(id: string, signal?: AbortSignal, rev?: number): Promise<SavePreview> {
  return savePreview(await request(`${at(id)}/save${rev === undefined ? '' : `?${new URLSearchParams({ rev: String(rev) })}`}`, { signal }));
}

export const savePreviewOf = savePreview;

/** Saves what the preview showed as the installed lane; the host answers `stale-preview` (with the new one) when anything changed since. */
export async function saveDraft(id: string, preview: SavePreview): Promise<{ lane: string; rev: number; state: InstalledState | null }> {
  const row = await request(`${at(id)}/save`, { method: 'POST', body: { rev: preview.rev, contentHash: preview.contentHash, reviewHash: preview.reviewHash } });
  if (typeof row.lane !== 'string') throw garbled();
  return { lane: row.lane, rev: count(row.rev), state: installedState(row.state) };
}
