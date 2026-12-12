// lane_analysis.ts — a lane's analysis on this Cell: its run summaries read from the AIHub, the statistics and findings
// counted, and, only when there are findings, one ordinary task whose model turns them into
// suggestions. The record is kept under <dataDir>/lane-analyses/; a GET resolves the finished task's report through
// checkSuggestions, so a suggestion's evidence is always the counted finding's.
//
// Reach: the user face only. POST is refused to step and task tokens by the guard; the two GETs refuse them here,
// since an analysis reads other work items' runs and the guard lets agents read.

import { randomBytes } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { writeAsync } from '@polyforge/kernel';
import { AihubError } from '@polyforge/hub';
import { ERROR_CODES } from '../../../contract/index.ts';
import { conciseRule, taskProhibitedActions } from '../../../session/src/harness/index.ts';
import { checkSuggestions, laneFindings, laneStats, laneVerdict, sampleCases, versionRows, type Finding, type LaneStats, type LaneStatsBlock, type RunSummary, type SampledCase, type Suggestion } from '../index.ts';
import { ErrNotFound, StateCapped, StateCompleted, StateRunning, type Task } from '../../../session/src/task/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { agentRefusal } from '../../../../apps/station/src/guard/index.ts';
import { answerError, answerJSON, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import type { AnalysisFace } from './face.ts';
import { LaneAnalysisPrompt } from './lane_analysis_prompt.ts';
import { taskWorkDir } from './tasks.ts';

export const laneAnalysesDir = 'lane-analyses';
/** Records kept per (project, lane); older ones are removed after each new one. */
export const laneAnalysesKept = 20;
/** The window an analysis reads when it names none. */
export const laneAnalysisDefaultDays = 90;
/** The most summaries one analysis reads (newest first); past it the record says truncated. */
export const laneAnalysisMaxRows = 2000;
export const laneAnalysisPageSize = 200;
export const laneAnalysisCases = 8;
/** The data the model reads is cut to this (cases dropped from the end first). */
export const laneAnalysisFactsBytes = 60 * 1024;

const lanePattern = /^[a-z][a-z0-9-]{0,39}$/;
const idPattern = /^la_[0-9a-f]{16}$/;

export interface LaneAnalysisRequest {
  project: string;
  lane: string;
  /** a version key (versionKey): the findings and the suggestions are of that version only */
  version?: string;
  since?: string;
  until?: string;
  /** read every project the Cell's key reads, not the request's project only */
  all_projects?: boolean;
}

export interface LaneAnalysis {
  id: string;
  project: string;
  lane: string;
  version: string | null;
  all_projects: boolean;
  since: string;
  until: string;
  created_at: string;
  /** done: nothing more will change; running: its task runs; failed: see error */
  state: 'running' | 'done' | 'failed';
  /** insufficient: too few tickets; none: no finding (no model was asked); ask: a task was spawned */
  verdict: 'insufficient' | 'none' | 'ask';
  rows: number;
  skipped: number;
  truncated: boolean;
  stats: LaneStats;
  findings: Finding[];
  task_id: string | null;
  suggestions: Suggestion[];
  dropped: number;
  error: string;
}

type Row = { summary?: unknown };

function badInput(detail: string): EngineResponse {
  return answerError(ERROR_CODES.ErrDaemonBadInput, detail);
}

function parseRequest(body: Uint8Array): LaneAnalysisRequest | string {
  let v: unknown;
  try {
    v = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    return 'the body is not JSON';
  }
  if (v === null || typeof v !== 'object' || Array.isArray(v)) return 'the body is not a JSON object';
  const o = v as Record<string, unknown>;
  const known = new Set(['project', 'lane', 'version', 'since', 'until', 'all_projects']);
  const unknown = Object.keys(o).filter((k) => !known.has(k));
  if (unknown.length) return `unknown field(s): ${unknown.join(', ')}`;
  if (typeof o.project !== 'string' || o.project.trim() === '') return 'project is required';
  if (typeof o.lane !== 'string' || !lanePattern.test(o.lane)) return 'lane must match ^[a-z][a-z0-9-]{0,39}$';
  for (const k of ['version', 'since', 'until'] as const) {
    if (o[k] !== undefined && (typeof o[k] !== 'string' || o[k] === '')) return `${k} must be a non-empty string when given`;
  }
  for (const k of ['since', 'until'] as const) {
    if (typeof o[k] === 'string' && Number.isNaN(Date.parse(o[k] as string))) return `${k} is not an RFC 3339 time`;
  }
  if (o.all_projects !== undefined && typeof o.all_projects !== 'boolean') return 'all_projects must be a boolean';
  return o as unknown as LaneAnalysisRequest;
}

/** Every summary of the lane in the window, newest first, at most laneAnalysisMaxRows. */
async function readSummaries(face: AnalysisFace, req: LaneAnalysisRequest, since: string, until: string):
  Promise<{ rows: RunSummary[]; truncated: boolean }> {
  const rows: RunSummary[] = [];
  let after = '';
  for (;;) {
    const q = new URLSearchParams({ lane: req.lane, since, until, limit: String(laneAnalysisPageSize) });
    if (!req.all_projects) q.set('project', req.project);
    if (after !== '') q.set('after', after);
    const raw = await face.ports.hub.doRaw('GET', '/api/v1/run-summaries?' + q.toString());
    const page = JSON.parse((raw ?? Buffer.alloc(0)).toString('utf8') || '{}') as { items?: Row[]; next_cursor?: string };
    for (const item of page.items ?? []) {
      if (rows.length >= laneAnalysisMaxRows) return { rows, truncated: true };
      rows.push(item.summary as RunSummary);
    }
    if (!page.next_cursor) return { rows, truncated: false };
    after = page.next_cursor;
  }
}

/** The data the model reads: the version's block, every version's headline, the findings and the cases that fit. */
function facts(a: LaneAnalysis, block: LaneStatsBlock, cases: SampledCase[]): string {
  const versions = Object.fromEntries(a.stats.versions.map((v) => {
    const b = a.stats.by_version[v]!;
    return [v, { tickets: b.tickets, first_pass_rate: b.first_pass.rate, rework: b.rework, parked: b.parked.tickets, failed: b.failed.tickets }];
  }));
  for (let n = cases.length; n >= 0; n--) {
    const text = JSON.stringify({ lane: a.lane, version: a.version, window: { since: a.since, until: a.until }, stats: block, versions,
      findings: a.findings, cases: cases.slice(0, n) }, null, 1);
    if (Buffer.byteLength(text) <= laneAnalysisFactsBytes || n === 0) return text;
  }
  return '';
}

// One turn at a time per Cell over the records: a settle racing a prune would write a removed record back.
const turns = new WeakMap<AnalysisFace, Promise<unknown>>();
function turn<R>(face: AnalysisFace, run: () => Promise<R>): Promise<R> {
  const next = (turns.get(face) ?? Promise.resolve()).then(run, run);
  turns.set(face, next.catch(() => undefined));
  return next;
}

function recordPath(face: AnalysisFace, id: string): string {
  return join(face.ports.dataDir, laneAnalysesDir, id + '.json');
}

async function save(face: AnalysisFace, a: LaneAnalysis): Promise<void> {
  await writeAsync(recordPath(face, a.id), Buffer.from(JSON.stringify(a)), 0o600);
}

async function load(face: AnalysisFace, id: string): Promise<LaneAnalysis | null> {
  try {
    return JSON.parse(await readFile(recordPath(face, id), 'utf8')) as LaneAnalysis;
  } catch {
    return null;
  }
}

async function all(face: AnalysisFace): Promise<LaneAnalysis[]> {
  let names: string[];
  try {
    names = await readdir(join(face.ports.dataDir, laneAnalysesDir));
  } catch {
    return [];
  }
  const out: LaneAnalysis[] = [];
  for (const n of names) {
    const id = n.replace(/\.json$/, '');
    if (!idPattern.test(id) || n !== id + '.json') continue;
    const a = await load(face, id);
    if (a !== null) out.push(a);
  }
  return out.sort((x, y) => (x.created_at < y.created_at ? 1 : x.created_at > y.created_at ? -1 : 0));
}

async function prune(face: AnalysisFace, project: string, lane: string): Promise<void> {
  const mine = (await all(face)).filter((a) => a.project === project && a.lane === lane);
  for (const old of mine.slice(laneAnalysesKept)) await rm(recordPath(face, old.id), { force: true });
}

/** A running record whose task ended takes its outcome: the checked suggestions, or the failure. */
function settle(face: AnalysisFace, id: string): Promise<LaneAnalysis | null> {
  return turn(face, async () => {
    const a = await load(face, id);
    return a === null ? null : settleLoaded(face, a);
  });
}

async function settleLoaded(face: AnalysisFace, a: LaneAnalysis): Promise<LaneAnalysis> {
  if (a.state !== 'running' || a.task_id === null) return a;
  let t: Task;
  try {
    t = await face.boundTasks().show(a.task_id);
  } catch (err) {
    if (!(err instanceof ErrNotFound)) throw err;
    const gone = { ...a, state: 'failed' as const, error: 'the analysis task is no longer known to this station' };
    await save(face, gone);
    return gone;
  }
  if (t.state === StateRunning) return a;
  let next: LaneAnalysis;
  if (t.state === StateCompleted || t.state === StateCapped) {
    const checked = checkSuggestions(t.report ?? '', a.findings);
    next = checked.ok
      ? { ...a, state: 'done', suggestions: checked.suggestions, dropped: checked.dropped }
      : { ...a, state: 'failed', error: (t.state === StateCapped ? 'the model hit its token cap: ' : '') + checked.error };
  } else {
    next = { ...a, state: 'failed', error: t.error || `the analysis task ended ${t.state}` };
  }
  await save(face, next);
  return next;
}

function userOnly(req: RouteRequest): EngineResponse | null {
  const refusal = agentRefusal(req.method, req.path, req.identity);
  return refusal === '' ? null : answerError(ERROR_CODES.ErrDaemonForbidden, refusal);
}

const answer = (status: number, v: unknown) => answerJSON(status, JSON.stringify(v) + '\n');

/**
 * POST /lane-analysis: reads, counts and, when there are findings, spawns the task; answers the record. An AIHub
 * without the run-summary route answers DAEMON-503 (nothing to read there), never an empty analysis.
 */
export async function laneAnalysisStartRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const parsed = parseRequest(req.body);
  if (typeof parsed === 'string') return badInput(parsed);
  let dir: string;
  try {
    dir = taskWorkDir(face, parsed.project);
  } catch (err) {
    return answerError(ERROR_CODES.ErrDaemonUnmappedProject, (err as Error).message);
  }
  const now = face.now();
  const until = parsed.until ?? now.toISOString();
  const since = parsed.since ?? new Date(Date.parse(until) - laneAnalysisDefaultDays * 86_400_000).toISOString();
  let read: { rows: RunSummary[]; truncated: boolean };
  try {
    read = await readSummaries(face, parsed, since, until);
  } catch (err) {
    if (err instanceof AihubError && err.code === 'HTTP-404') {
      return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'this AIHub keeps no run summaries (its version predates them): upgrade it to analyze lanes');
    }
    return answerError(ERROR_CODES.ErrDaemonHubUnavailable, 'reading the run summaries failed: ' + (err as Error).message);
  }
  const version = parsed.version ?? null;
  const stats = laneStats(read.rows);
  const block = version === null ? stats.overall : stats.by_version[version] ?? laneStats([]).overall;
  const findings = laneFindings(block);
  const verdict = laneVerdict(block, findings);
  const a: LaneAnalysis = {
    id: 'la_' + randomBytes(8).toString('hex'), project: parsed.project, lane: parsed.lane, version, all_projects: parsed.all_projects ?? false,
    since, until, created_at: now.toISOString(), state: 'done', verdict: verdict.kind, rows: read.rows.length, skipped: stats.skipped,
    truncated: read.truncated, stats, findings, task_id: null, suggestions: [], dropped: 0, error: '',
  };
  if (verdict.kind === 'ask') {
    const cases = sampleCases(version === null ? read.rows : versionRows(read.rows, version), findings, laneAnalysisCases);
    const prompt = taskProhibitedActions(dir) + '\n' + conciseRule() + '\n' + LaneAnalysisPrompt +
      '\n\n---\n\n## 数据\n\n```json\n' + facts(a, block, cases) + '\n```\n';
    try {
      const t = await face.boundTasks().spawn({ project: parsed.project, prompt, title: `车道分析 ${parsed.lane}` });
      a.state = 'running';
      a.task_id = t.id;
    } catch (err) {
      a.state = 'failed';
      a.error = 'the analysis task did not start: ' + (err as Error).message;
    }
  }
  await turn(face, async () => {
    await save(face, a);
    await prune(face, a.project, a.lane);
  });
  return answer(200, a);
}

/** GET /lane-analysis/{id}: the record, settled when its task has ended. */
export async function laneAnalysisShowRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const refused = userOnly(req);
  if (refused !== null) return refused;
  const id = req.params.id ?? '';
  const a = idPattern.test(id) ? await settle(face, id) : null;
  if (a === null) return answerError(ERROR_CODES.ErrDaemonNotFound, `lane analysis ${id} not found`);
  return answer(200, a);
}

/** GET /lane-analysis?project=&lane=: this Cell's analyses of the lane, newest first, without their statistics. */
export async function laneAnalysisListRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const refused = userOnly(req);
  if (refused !== null) return refused;
  const q = new URLSearchParams(req.rawQuery);
  const project = q.get('project') ?? '';
  const lane = q.get('lane') ?? '';
  if (project === '' || !lanePattern.test(lane)) return badInput('project and lane are required');
  const rows = [];
  for (const a of (await all(face)).filter((x) => x.project === project && x.lane === lane)) {
    const s = await settle(face, a.id);
    if (s === null) continue;
    rows.push({ id: s.id, version: s.version, all_projects: s.all_projects, since: s.since, until: s.until, created_at: s.created_at,
      state: s.state, verdict: s.verdict, rows: s.rows, suggestions: s.suggestions.length });
  }
  return answer(200, { analyses: rows });
}
