import { record } from '../shared/wire.ts';
import { HostError, hostJson } from './host-login.ts';
import type { HostJsonInit } from './host-login.ts';
import type { FileText, ReviewItem, SimRun } from './workflow-model.ts';

/**
 * The host's 工作流 routes (workstation/service/workflows.ts; lanes/D26-dist/WFS/interface.md, cited below as WFS §n;
 * since dev.31 the AIHub workflow registry). A lane's detail is `pf workflows show` as is, a simulation `pf workflows
 * simulate` (lanes/D26-dist/WFG/interface.md); the host keeps the drafts, their revs and diffs, and publishes a rev to an
 * AIHub as a public workflow's next version. Public workflows, their versions, the lane installs (one per AIHub, every
 * project's), the workflow market and the one-time migration of a lane the old editor published are AIHub's, read and
 * written through the host.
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

export type WorkflowRow = {
  name: string; source: 'builtin' | 'workspace'; description: string;
  /** Unknown (null) when pf could not describe the lane. */
  steps: number | null;
  /** Its steps' ids, which the list's search matches; empty when pf could not describe the lane. */
  stepIds: string[];
  /** pf validate's verdict; null when it could not be read. */
  ok: boolean | null;
  errors: number;
  /** A local lane named like a built-in one: the built-in wins and this one never runs (WFC-122). */
  shadowed: boolean;
  /** The drafts named like this lane. */
  drafts: string[];
};
export type DraftRow = { id: string; lane: string; head: number; ok: boolean; updatedAt: number; rejected: boolean; editing: boolean;
  /** Its last publish (the AIHub and the version), if any. */
  published: { profile: string; version: number } | null;
  /** Its head is exactly what it published last: nothing in it is unpublished. */
  matchesPublished: boolean };
/**
 * A public workflow of an AIHub (its newest version), seen by every member. `canDelete`: the page's key is its
 * publisher's or an admin's.
 */
export type PublicRow = { name: string; status: 'active' | 'deleted'; latest: number; publisher: string; publisherId: string; derivedFrom: string | null;
  publishedAt: string; deletedAt: string | null; mine: boolean; canDelete: boolean; drafts: string[] };
/** A lane install: the version every project's new work items pin; `latest` > `version` is a newer version, status deleted its author's delete. */
export type InstallRow = { name: string; version: number; latest: number; status: 'active' | 'deleted'; contentHash: string; installedBy: string; installedAt: string };
/**
 * One AIHub the workspace maps (`builtin`: the host's own): `registry` absent for an AIHub too old for public workflows
 * (publishing and installing there are greyed out), unavailable when it could not be read (`issue` says why).
 * `installs`: its lane installs; `canInstall`: the page's key may install (an admin, or a maintainer of one of the
 * workspace's projects — AIHub decides).
 */
export type HubView = { profile: string; builtin: boolean; registry: 'ok' | 'absent' | 'unavailable'; issue?: string;
  me: { id: string; admin: boolean } | null; catalog: PublicRow[]; deleted: PublicRow[]; installs: InstallRow[]; canInstall: boolean; projects: string[] };
/** A local lane the old editor published (its history has it): offered once to publish to AIHub and install. */
export type MigrationRow = { lane: string; published: string[] };
export type WorkflowList = { workspace: string; builtin: WorkflowRow[]; local: WorkflowRow[]; drafts: DraftRow[]; hubs: HubView[];
  migration: MigrationRow[]; issue?: string };
/** A built-in or local lane with its files' text, each step's definition and skill (WFS §1.2). */
export type WorkflowDetail = {
  lane: Lane; texts: FileText[];
  definitions: Record<string, { from: Resolved; text: string | null }>;
  skills: Record<string, { name: string; from: Resolved; text: string | null }>;
};
export type FileDiff = { path: string; status: 'added' | 'removed' | 'modified'; patch: string; added: number; removed: number };
export type Simulation = { ok: boolean; scenarios: SimRun[] };
export type RevSummary = { rev: number; author: 'import' | 'owner' | 'ai'; note: string; at: number; ok: boolean; errors: number; warnings: number };
export type DraftBase = { source: 'blank' | 'builtin' | 'workspace' | 'draft' | 'public' | ''; lane?: string; name?: string; profile?: string; version?: number };
/** A draft at one rev (WFS §2.2). `show` is that rev's `pf workflows show`, for its DAG (requested of WFS; absent: no DAG). */
export type Draft = {
  id: string; lane: string; workspace: string; head: number;
  /** It continues the public workflow of its name (a draft of one of its versions). */
  editing: boolean;
  base: DraftBase;
  /** A clone's derivation record, carried by its first publish. */
  derivedFrom: string | null;
  rev: RevSummary & { files: FileText[]; findings: Finding[]; review: ReviewItem[]; simulate: Simulation | null; simulateError?: string;
    show: Lane | null };
  revs: RevSummary[];
  /** The last patch the host refused, while no patch has passed since. */
  rejected: { author: 'owner' | 'ai'; baseRev: number; note: string; findings: Finding[] } | null;
  /** Its last publish: the AIHub, the version, the rev. */
  published: { profile: string; version: number; rev: number } | null;
  sessionId: string | null;
};
/** A step's access looser than the default (OD-AM15): confirmed before a clone or an install is written. */
export type Looser = { step: string; key: string; value: string };
/**
 * A publish review (to the AIHub `profile`): the rev judged again; `base` the newest version there (0 for a new
 * workflow) — the optimistic lock; the whole diff against it; a script item carries its whole text; `blockers` why it
 * cannot be published.
 */
export type PublishPreview = {
  rev: number; profile: string; profiles: { profile: string; builtin: boolean }[]; name: string; base: number; version: number; exists: boolean;
  /** A new lane installed for every project with its first version. */
  install: boolean;
  status: string; publisher: string; latest: number; contentHash: string; reviewHash: string; derivedFrom: string | null; looser: Looser[];
  ok: boolean; blockers: string[]; findings: Finding[]; review: ReviewItem[]; diff: FileDiff[];
};
/** The migration's review: as a publish of the local lane (base 0), installed for every project. */
export type MigrationPreview = PublishPreview & { lane: string };
export type PublicVersionRow = { version: number; contentHash: string; publishedAt: string; builtAgainst: string; size: number; contract: number };
/** A public version as this host reads it: pf's show, its texts and step documents, the workflow with every version. */
export type PublicDetail = WorkflowDetail & { profile: string; version: number; workflow: PublicRow & { versions: PublicVersionRow[] }; policySummary: unknown };
/** A public version's files and the diff from it to the newest version. */
export type PublicVersionView = { version: PublicVersionRow; latest: number; status: string; files: FileText[]; diff: FileDiff[] };
/** What installing (or upgrading to) a version would do; `queued`: at most this many queued work items get re-pinned. */
export type InstallPlan = { profile: string; name: string; version: number; contentHash: string; status: string; latest: number;
  from: InstallRow | null; looser: Looser[]; official: Official | null; review: ReviewItem[]; diff: FileDiff[]; blockers: string[]; queued: number | null };
/** A version this host's own release names as official: its review was the release's. */
export type Official = { name: string; release: string };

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

function workflowRow(value: unknown, source: WorkflowRow['source']): WorkflowRow {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name) throw garbled();
  return { name: row.name, source, description: text(row.description), steps: maybeCount(row.steps), stepIds: strings(row.stepIds),
    ok: typeof row.ok === 'boolean' ? row.ok : null, errors: count(row.errors), shadowed: row.shadowed === true, drafts: strings(row.drafts) };
}

/** A publish's AIHub and version, or null. */
function publishedAt(value: unknown): { profile: string; version: number } | null {
  if (!value || typeof value !== 'object') return null;
  const row = record(value);
  return text(row.profile) && count(row.version) ? { profile: text(row.profile), version: count(row.version) } : null;
}

function draftRow(value: unknown): DraftRow {
  const row = record(value);
  if (typeof row.id !== 'string' || !row.id || typeof row.lane !== 'string') throw garbled();
  return { id: row.id, lane: row.lane, head: count(row.head), ok: row.ok === true, updatedAt: count(row.updatedAt), rejected: row.rejected === true,
    editing: row.editing === true, published: publishedAt(row.published), matchesPublished: row.matchesPublished === true };
}

function publicRow(value: unknown): PublicRow {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name) throw garbled();
  return { name: row.name, status: row.status === 'deleted' ? 'deleted' : 'active', latest: count(row.latest), publisher: text(row.publisher),
    publisherId: text(row.publisherId), derivedFrom: text(row.derivedFrom) || null, publishedAt: text(row.publishedAt),
    deletedAt: text(row.deletedAt) || null, mine: row.mine === true, canDelete: row.canDelete === true, drafts: strings(row.drafts) };
}

function installRow(value: unknown): InstallRow {
  const row = record(value);
  if (typeof row.name !== 'string' || !row.name) throw garbled();
  return { name: row.name, version: count(row.version), latest: count(row.latest), status: row.status === 'deleted' ? 'deleted' : 'active',
    contentHash: text(row.contentHash), installedBy: text(row.installedBy), installedAt: text(row.installedAt) };
}

function hubView(value: unknown): HubView {
  const row = record(value);
  if (typeof row.profile !== 'string' || !row.profile) throw garbled();
  const me = row.me && typeof row.me === 'object' ? record(row.me) : undefined;
  return {
    profile: row.profile, builtin: row.builtin === true, registry: row.registry === 'ok' || row.registry === 'absent' ? row.registry : 'unavailable',
    ...(text(row.issue) ? { issue: text(row.issue) } : {}), me: me && text(me.id) ? { id: text(me.id), admin: me.admin === true } : null,
    catalog: list(row.catalog).map(publicRow), deleted: list(row.deleted).map(publicRow), installs: list(row.installs).map(installRow),
    canInstall: row.canInstall === true, projects: strings(row.projects),
  };
}

/** An AIHub as every page names it (aihub-label.ts aihubName). */
export const hubName = (hub: { profile: string; builtin: boolean }) => hub.builtin ? '内置 AIHub' : `AIHub ${hub.profile}`;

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
  const published = row.published && typeof row.published === 'object' ? record(row.published) : undefined;
  const base = record(head.base);
  return {
    id: head.id, lane: head.lane, workspace: text(head.workspace), head: count(head.head), editing: head.editing === true,
    base: { source: (['blank', 'builtin', 'workspace', 'draft', 'public'].includes(base.source as string) ? base.source : '') as DraftBase['source'],
      ...(text(base.lane) ? { lane: text(base.lane) } : {}), ...(text(base.name) ? { name: text(base.name) } : {}),
      ...(text(base.profile) ? { profile: text(base.profile) } : {}), ...(count(base.version) ? { version: count(base.version) } : {}) },
    derivedFrom: text(head.derivedFrom) || null,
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
    published: published && text(published.profile) && count(published.version) ? { profile: text(published.profile), version: count(published.version),
      rev: count(published.rev) } : null,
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

const loosers = (value: unknown): Looser[] => list(value).map(record).flatMap(item => text(item.step) && text(item.key)
  ? [{ step: text(item.step), key: text(item.key), value: text(item.value) }] : []);

function publishPreview(value: unknown): PublishPreview {
  const row = record(value);
  if (typeof row.contentHash !== 'string' || typeof row.reviewHash !== 'string' || typeof row.profile !== 'string') throw garbled();
  return {
    rev: count(row.rev), profile: row.profile, profiles: list(row.profiles).map(record).flatMap(item => text(item.profile)
      ? [{ profile: text(item.profile), builtin: item.builtin === true }] : []),
    name: text(row.name), base: count(row.base), version: count(row.version), exists: row.exists === true, status: text(row.status),
    install: row.install === true,
    publisher: text(row.publisher), latest: count(row.latest), contentHash: row.contentHash, reviewHash: row.reviewHash,
    derivedFrom: text(row.derivedFrom) || null, looser: loosers(row.looser), ok: row.ok === true, blockers: strings(row.blockers),
    findings: findings(row.findings), review: review(row.review), diff: fileDiffs(row.diff),
  };
}

function versionRow(value: unknown): PublicVersionRow {
  const row = record(value);
  return { version: count(row.version), contentHash: text(row.contentHash), publishedAt: text(row.publishedAt), builtAgainst: text(row.builtAgainst),
    size: count(row.size), contract: count(row.contract) };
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

function installPlan(value: unknown): InstallPlan {
  const row = record(value);
  if (typeof row.name !== 'string' || !count(row.version)) throw garbled();
  return {
    profile: text(row.profile), name: row.name, version: count(row.version), contentHash: text(row.contentHash),
    status: text(row.status), latest: count(row.latest), from: row.from && typeof row.from === 'object' ? installRow(row.from) : null,
    looser: loosers(row.looser), official: official(row.official), review: review(row.review), diff: fileDiffs(row.diff), blockers: strings(row.blockers),
    queued: maybeCount(row.queued),
  };
}

function official(value: unknown): Official | null {
  const row = record(value);
  return text(row.name) ? { name: text(row.name), release: text(row.release) } : null;
}

const scoped = (workspace: string, extra: Record<string, string> = {}) => `?${new URLSearchParams({ workspace, ...extra })}`;
const at = (id: string) => `${drafts}/${encodeURIComponent(id)}`;

/** Built-in lanes, the workspace's local lanes, its drafts, and each AIHub it maps: public workflows and lane installs. */
export async function listWorkflows(workspace: string, signal?: AbortSignal): Promise<WorkflowList> {
  const row = await request(`${base}${scoped(workspace)}`, { signal });
  if (!Array.isArray(row.builtin) || !Array.isArray(row.local)) throw garbled();
  return {
    workspace: text(row.workspace) || workspace, builtin: row.builtin.map(item => workflowRow(item, 'builtin')),
    local: row.local.map(item => workflowRow(item, 'workspace')), drafts: list(row.drafts).map(draftRow), hubs: list(row.hubs).map(hubView),
    migration: list(row.migration).map(record).flatMap(item => text(item.lane) ? [{ lane: text(item.lane), published: strings(item.published) }] : []),
    ...(text(row.issue) ? { issue: text(row.issue) } : {}),
  };
}

/** A lane of the workspace's lane set, built-in or local (WFS §1.2). */
export async function readWorkflow(name: string, workspace: string, signal?: AbortSignal): Promise<WorkflowDetail> {
  const row = await request(`${base}/${encodeURIComponent(name)}${scoped(workspace)}`, { signal });
  return { lane: lane(row.show), texts: textFiles(row.texts), ...stepDocs(row) };
}

const publicAt = (profile: string, name: string, extra: Record<string, string> = {}) =>
  `/api/public-workflows/${encodeURIComponent(name)}?${new URLSearchParams({ profile, ...extra })}`;

/** A public version (the newest without `version`) as this host reads it; a deleted workflow's too. */
export async function readPublicWorkflow(profile: string, name: string, options: { version?: number; workspace?: string; signal?: AbortSignal } = {}): Promise<PublicDetail> {
  const row = await request(publicAt(profile, name, { ...(options.version ? { version: String(options.version) } : {}),
    ...(options.workspace ? { workspace: options.workspace } : {}) }), { signal: options.signal });
  const workflow = record(row.workflow);
  return { lane: lane(row.show), texts: textFiles(row.texts), ...stepDocs(row), profile: text(row.profile) || profile, version: count(row.version),
    workflow: { ...publicRow(workflow), versions: list(workflow.versions).map(versionRow) }, policySummary: row.policySummary ?? null };
}

/** One public version's files and the diff from it to the newest version; nothing is written. */
export async function readPublicVersion(profile: string, name: string, version: number, signal?: AbortSignal): Promise<PublicVersionView> {
  const row = await request(`/api/public-workflows/${encodeURIComponent(name)}/versions/${version}?${new URLSearchParams({ profile })}`, { signal });
  return { version: versionRow(row.version), latest: count(row.latest), status: text(row.status), files: textFiles(row.files), diff: fileDiffs(row.diff) };
}

/** Deletes (tombstones) a public workflow: its publisher or an admin, its name typed as the confirmation. */
export async function deletePublicWorkflow(profile: string, name: string, confirm: string): Promise<void> {
  await request(publicAt(profile, name, { confirm }), { method: 'DELETE' });
}

const installsAt = (query: Record<string, string>, plan = false) => `/api/workflow-installs${plan ? '/plan' : ''}?${new URLSearchParams(query)}`;

/** What installing (upgrading to) `version` of a lane would do for every project; the host judges the version here and writes nothing. */
export async function readInstallPlan(input: { profile: string; name: string; version: number; workspace?: string }, signal?: AbortSignal): Promise<InstallPlan> {
  const { profile, name, version, workspace } = input;
  return installPlan(await request(installsAt({ profile, name, version: String(version), ...(workspace ? { workspace } : {}) }, true), { signal }));
}

/** Installs exactly the reviewed version for every project; `repinned`: the work items the host says it re-pinned. */
export async function installWorkflow(input: { profile: string; name: string; version: number; repinUnclaimed: boolean; workspace?: string;
  confirmRelaxations: boolean }): Promise<{ install: InstallRow; repinned: string[] }> {
  const { workspace, ...body } = input;
  const row = await request(`/api/workflow-installs${workspace ? scoped(workspace) : ''}`, { method: 'PUT', body });
  return { install: installRow(row.install), repinned: strings(row.repinned) };
}

export async function uninstallWorkflow(input: { profile: string; name: string }): Promise<void> {
  await request(installsAt(input), { method: 'DELETE' });
}

/** The one-time migration's review of a local lane the old editor published. */
export async function readMigration(workspace: string, laneName: string, profile: string, signal?: AbortSignal): Promise<MigrationPreview> {
  const row = await request(`/api/workflow-migrations${scoped(workspace, { lane: laneName, profile })}`, { signal });
  return { ...publishPreview({ ...row, profiles: [] }), lane: text(row.lane) };
}

/** Publishes the reviewed local lane to AIHub, installed for every project in the same step. */
export async function migrateLane(input: { workspace: string; lane: string; profile: string; contentHash: string; reviewHash: string;
  confirmRelaxations: boolean }): Promise<{ version: number }> {
  const row = await request('/api/workflow-migrations', { method: 'POST', body: input });
  return { version: count(row.version) };
}

/** A lane of the market of an AIHub the workspace maps: `installed` the version installed there (null: not installed). */
export type MarketHubRow = PublicRow & { installed: number | null };
/** `admin`: the page key is the AIHub's admin (it alone switches the AIHub's own market); `market`: that market is open (null: unread). */
export type MarketHub = { profile: string; builtin: boolean; registry: 'ok' | 'absent' | 'unavailable'; issue?: string; canInstall: boolean;
  admin: boolean; market: boolean | null; rows: MarketHubRow[] };
/** A lane of the public AIHub's market and the copies made of it on the workspace's AIHubs (by its derivation record). */
/**
 * A lane of the public market: `version` the one this host takes (its release's official one, else the newest it
 * reads; 0 none, `unavailable` says why), `newer` a later version beside it (0 none).
 */
export type MarketPublicRow = { name: string; publisher: string; latest: number; version: number; newer: number; official: Official | null;
  unavailable?: string; contentHash: string; publishedAt: string; copies: { profile: string; name: string; installed: number | null }[] };
/**
 * The public AIHub's market as the host's setting names it (`url` null: turned off). `encrypted` false: an http
 * address, its answers travel unencrypted. `sameAs`: it is one of the AIHubs the workspace maps (listed there instead).
 */
export type MarketPublic = { url: null } | { url: string; encrypted: boolean; sameAs: string | null; state: 'ok' | 'closed' | 'absent' | 'unreachable';
  issue?: string; rows: MarketPublicRow[] };
export type Market = { workspace: string; hubs: MarketHub[]; public: MarketPublic };
/** The copy of a market lane into an AIHub the workspace maps: its publish review, with what it copies. */
export type MarketCopyPreview = PublishPreview & { url: string; encrypted: boolean; as: string; official: Official | null;
  source: { name: string; version: number; contentHash: string; derivedFrom: string } };
export type MarketSettings = { url: string | null; defaultUrl: string; encrypted: boolean | null };

function marketHub(value: unknown): MarketHub {
  const row = record(value);
  if (typeof row.profile !== 'string' || !row.profile) throw garbled();
  return { profile: row.profile, builtin: row.builtin === true, registry: row.registry === 'ok' || row.registry === 'absent' ? row.registry : 'unavailable',
    ...(text(row.issue) ? { issue: text(row.issue) } : {}), canInstall: row.canInstall === true, admin: row.admin === true,
    market: typeof row.market === 'boolean' ? row.market : null,
    rows: list(row.rows).map(item => ({ ...publicRow(item), installed: maybeCount(record(item).installed) || null })) };
}

function marketPublic(value: unknown): MarketPublic {
  const row = record(value);
  if (typeof row.url !== 'string' || !row.url) return { url: null };
  const state = row.state === 'ok' || row.state === 'closed' || row.state === 'absent' ? row.state : 'unreachable';
  return { url: row.url, encrypted: row.encrypted === true, sameAs: text(row.sameAs) || null, state, ...(text(row.issue) ? { issue: text(row.issue) } : {}),
    rows: list(row.rows).map(record).flatMap(item => text(item.name) ? [{ name: text(item.name), publisher: text(item.publisher), latest: count(item.latest),
      version: maybeCount(item.version) ?? count(item.latest), newer: maybeCount(item.newer) ?? 0, official: official(item.official),
      ...(text(item.unavailable) ? { unavailable: text(item.unavailable) } : {}), contentHash: text(item.contentHash), publishedAt: text(item.publishedAt),
      copies: list(item.copies).map(record).flatMap(copy => text(copy.profile) && text(copy.name)
        ? [{ profile: text(copy.profile), name: text(copy.name), installed: maybeCount(copy.installed) || null }] : []) }] : []) };
}

/** 工作流市场 of a workspace: the AIHubs it maps and the public AIHub's market. */
export async function readMarket(workspace: string, signal?: AbortSignal): Promise<Market> {
  const row = await request(`/api/workflow-market${scoped(workspace)}`, { signal });
  return { workspace: text(row.workspace) || workspace, hubs: list(row.hubs).map(marketHub), public: marketPublic(row.public) };
}

/** Opens or closes the market of the AIHub `profile` the workspace maps; AIHub lets only its admin. */
export async function setHubMarket(workspace: string, profile: string, open: boolean): Promise<boolean> {
  const row = await request('/api/workflow-market', { method: 'PUT', body: { workspace, profile, open } });
  return row.open === true;
}

function marketCopyPreview(value: unknown): MarketCopyPreview {
  const row = record(value);
  const source = record(row.source);
  return { ...publishPreview({ ...row, profiles: [] }), url: text(row.url), encrypted: row.encrypted === true, as: text(row.as), official: official(row.official),
    source: { name: text(source.name), version: count(source.version), contentHash: text(source.content_hash), derivedFrom: text(source.derived_from) } };
}

/** The review of copying the market lane `name` (as `as`) into the AIHub `profile`, installed for every project. */
export async function readMarketCopy(input: { workspace: string; profile: string; url: string; name: string; version?: number; as?: string },
  signal?: AbortSignal): Promise<MarketCopyPreview> {
  const { workspace, profile, url, name, version, as } = input;
  return marketCopyPreview(await request(`/api/workflow-market/copy${scoped(workspace, { profile, url, name, ...(version ? { version: String(version) } : {}),
    ...(as ? { as } : {}) })}`, { signal }));
}

/** Copies what the review showed; the host answers `stale-preview` (with the new one) when anything changed since. */
export async function copyFromMarket(workspace: string, preview: MarketCopyPreview): Promise<{ name: string; version: number }> {
  const row = await request('/api/workflow-market/copy', { method: 'POST', body: { workspace, profile: preview.profile, url: preview.url,
    name: preview.source.name, version: preview.source.version, as: preview.as, contentHash: preview.contentHash, reviewHash: preview.reviewHash } });
  return { name: text(row.name), version: count(row.version) };
}
export const marketCopyPreviewOf = marketCopyPreview;

function marketSettings(value: unknown): MarketSettings {
  const row = record(value);
  return { url: text(row.url) || null, defaultUrl: text(row.defaultUrl), encrypted: typeof row.encrypted === 'boolean' ? row.encrypted : null };
}
/** The host's market setting (the product's default until changed; null: turned off). */
export async function readMarketSettings(signal?: AbortSignal): Promise<MarketSettings> {
  return marketSettings(await request('/api/workflow-market/settings', { signal }));
}
export async function writeMarketSettings(url: string | null): Promise<MarketSettings> {
  return marketSettings(await request('/api/workflow-market/settings', { method: 'PUT', body: { url } }));
}

/**
 * 初始化车道 (GET /api/workflow-market/init reads, POST installs): per AIHub the host's workspaces map, each official lane
 * of this release — copied, installed, present, missing (a read), or why not (conflict, unavailable, failed) — or why
 * that AIHub could not be looked at. `needed`: something is still to install or could not be.
 */
export type LaneInitRow = { name: string; state: string; version: number; reason: string };
export type LaneInit = { needed: boolean; cells: { profile: string; issue: string; lanes: LaneInitRow[] }[] };
function laneInit(value: unknown): LaneInit {
  const row = record(value);
  return { needed: row.needed === true, cells: list(row.cells).map(raw => {
    const cell = record(raw);
    return { profile: text(cell.profile), issue: text(cell.issue), lanes: list(cell.lanes).map(item => {
      const lane = record(item);
      return { name: text(lane.name), state: text(lane.state), version: count(lane.version), reason: text(lane.reason) };
    }) };
  }) };
}
export async function readLaneInit(signal?: AbortSignal): Promise<LaneInit> {
  return laneInit(await request('/api/workflow-market/init', { signal }));
}
export async function initLanes(): Promise<LaneInit> {
  return laneInit(await request('/api/workflow-market/init', { method: 'POST', body: {} }));
}
const laneStates: Record<string, string> = { copied: '已安装', installed: '已安装', present: '已有', missing: '待安装', conflict: '有同名工作流',
  unavailable: '市场里没有', failed: '没装上' };
/** What an initialization did, or what a read found left, one line per AIHub that has something to say. */
export function laneInitText(r: LaneInit): string[] {
  return r.cells.flatMap(cell => cell.issue ? [`${cell.profile}：${cell.issue}`]
    : cell.lanes.some(lane => lane.state !== 'present') ? [`${cell.profile}：${cell.lanes.map(lane => `${lane.name} ${laneStates[lane.state] ?? lane.state}`).join('，')}`] : []);
}

/**
 * A work item pinned to a public version whose steps loosen access keys this host has not confirmed (OD-AM15): the
 * version (`pin`), its looser keys and those still unconfirmed here (`<step>.<key>=<value>`). A claim of it here ends
 * blocked until they are confirmed.
 */
export type LaneConfirmation = { pin: { name: string; version: number; hash: string } | null; looser: string[]; unconfirmed: string[] };

export async function readLaneConfirmation(input: { profile: string; wi: string; workspace?: string }, signal?: AbortSignal): Promise<LaneConfirmation> {
  const row = await request(`/api/workflow-confirmations?${new URLSearchParams({ profile: input.profile, wi: input.wi,
    ...(input.workspace ? { workspace: input.workspace } : {}) })}`, { signal });
  const pin = row.pin && typeof row.pin === 'object' ? record(row.pin) : undefined;
  return { pin: pin && text(pin.name) ? { name: text(pin.name), version: count(pin.version), hash: text(pin.hash) } : null,
    looser: strings(row.looser), unconfirmed: strings(row.unconfirmed) };
}

/** Confirms the keys on this host (they are recorded here, never in AIHub), then resumes the blocked work item. */
export async function confirmLane(input: { profile: string; wi: string; workspace?: string; hash: string; keys: string[] }): Promise<{ resumed: boolean; resumeError?: string }> {
  const row = await request('/api/workflow-confirmations', { method: 'POST', body: input });
  return { resumed: row.resumed === true, ...(text(row.resumeError) ? { resumeError: text(row.resumeError) } : {}) };
}

/** A refusal's fresh review (`stale-preview` carries it), when it is one. */
export const stalePreview = (error: unknown) => error instanceof HostError && error.code === 'stale-preview' ? error.body.preview : undefined;
/** An AIHub too old for public workflows refused (`registry-absent`). */
export const registryAbsent = (error: unknown) => error instanceof HostError && error.code === 'registry-absent';

export type DraftSource = { source: 'blank' } | { source: 'builtin' | 'workspace'; lane: string } | { source: 'public'; profile: string; name: string; version?: number };

/**
 * A new draft named `name`: blank, or a copy of a lane; a public version under its own name continues that workflow.
 * A clone looser than the default access is refused `relaxations` (with `looser`) until `confirmRelaxations`.
 */
export async function createDraft(input: { workspace: string; name: string; from: DraftSource; confirmRelaxations?: boolean }): Promise<Draft> {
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

/** The head (or rev `to`) against the published lane (or empty), or against an earlier rev. */
export async function draftDiff(id: string, from: 'published' | number, to?: number): Promise<FileDiff[]> {
  const row = await request(`${at(id)}/diff?${new URLSearchParams({ from: String(from), ...(to === undefined ? {} : { to: String(to) }) })}`);
  return fileDiffs(row.files);
}

/** A file written by hand: the same patch path as the AI's, checked before it becomes a rev (WFS §2.3). */
export async function patchDraft(id: string, input: { baseRev: number; path: string; text: string; create: boolean; note: string }): Promise<void> {
  await request(`${at(id)}/patch`, { method: 'POST', body: {
    baseRev: input.baseRev, note: input.note, files: [{ path: input.path, op: input.create ? 'create' : 'replace', text: input.text }],
  } });
}

/**
 * The publish review of the head for the AIHub `profile` (the draft's own, else the workspace's first, by default);
 * `install`: a new lane installed for every project with its first version.
 */
export async function readPublishPreview(id: string, target: { profile?: string; install?: boolean }, signal?: AbortSignal): Promise<PublishPreview> {
  const query = new URLSearchParams({ ...(target.profile ? { profile: target.profile } : {}), ...(target.install ? { install: '1' } : {}) });
  return publishPreview(await request(`${at(id)}/publish${query.size ? `?${query}` : ''}`, { signal }));
}

export const publishPreviewOf = publishPreview;
export const migrationPreviewOf = (value: unknown): MigrationPreview => {
  const row = record(value);
  return { ...publishPreview({ ...row, profiles: [] }), lane: text(row.lane) };
};

/** Publishes what the preview showed; the host answers `stale-preview` (with the new one) when anything changed since. */
export async function publishDraft(id: string, preview: PublishPreview): Promise<{ lane: string; profile: string; version: number }> {
  const row = await request(`${at(id)}/publish`, { method: 'POST', body: {
    rev: preview.rev, profile: preview.profile, base: preview.base, contentHash: preview.contentHash, reviewHash: preview.reviewHash,
    ...(preview.install ? { install: true } : {}),
  } });
  if (typeof row.lane !== 'string') throw garbled();
  return { lane: row.lane, profile: text(row.profile), version: count(row.version) };
}
