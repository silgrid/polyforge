// runsummary.ts — a capsule's run summed up at a session end (pf-run-summary/1,
// conformance/tables/run-summary.schema.json): numbers only, read from the capsule's own records, never estimated —
// a field the records do not say is null (or its type's empty value). The schema names each field's source; this
// reads exactly those.

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CapsuleJSON, ExecutionJSON, HandoffMD, WorkItemJSON, DirWorkflows } from '@polyforge/pf-core/capsule';
import * as gostd from '@polyforge/pf-core/gostd';
import { loadWorkflowGraph } from '../../driver/state/index.ts';
import { labelsOf, LangEN, LangZhCN, StatusCancel, StatusRewind, StatusWaive } from '../../stepcall/index.ts';

export const RunSummarySchemaTag = 'pf-run-summary/1';

/** The reason prefixes the schema's x-reason-prefixes table names (the readers read the same table). */
export const ReasonPrefixes: readonly { prefix: string; kind: string }[] = [
  { prefix: 'rework exhausted: ', kind: 'rework_exhausted' },
  { prefix: 'parked:rework-exhausted: ', kind: 'rework_exhausted' },
  { prefix: "the lane's rewind budget is spent:", kind: 'rework_exhausted' },
  { prefix: 'no usable model: ', kind: 'model_unavailable' },
  { prefix: 'parked:', kind: 'parked' },
];

const ReasonMax = 1000;
const StepsMax = 500;
const InfraMax = 500;
const RewindsMax = 200;
const RoundsMax = 50;
const EventsMax = 200;
const ReviewSchema = 'pf-review/1';

export interface Usage {
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
}

export interface RunSummaryStep {
  step: string;
  round: number;
  dispatch: number;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  duration_s: number | null;
  model: string;
  usage: Usage | null;
}

/** A dispatch that handed off an owner's word (rewind, cancel, waive): a step entry without its status. */
export type RunSummaryEvent = Omit<RunSummaryStep, 'status'>;

/** The run notes as counted at the end (null when they could not be read). */
export interface NotesCount {
  total: number;
  by_kind: Record<string, number>;
  by_state: Record<string, number>;
}

export interface RunSummary {
  schema: string;
  written_at: string;
  work_item: { id: string; slug: string; project: string };
  lane: { source: string; name: string; version: number | null; hash: string; max_rewinds: number };
  capsule: { id: string; machine: string; first_claim_at: string; session_claimed_at: string; session_ended_at: string };
  outcome: { status: string; reason: string; reason_kind: string };
  steps: RunSummaryStep[];
  infra_failures: { step: string; at: string | null; failure_cause: string; candidate: string }[];
  rewinds: { gate: string; to_step: string; class: string; at: string | null; reason: string }[];
  review: {
    rounds: {
      round: number;
      verdict: string;
      blocking: number | null;
      non_blocking: number | null;
      classes: Record<string, number>;
      acceptance: Record<string, number>;
    }[];
    first_pass: boolean | null;
    fixup: { runs: number; done: number };
  };
  verification: { rounds: { round: number; status: string; ran: number | null; reused: number | null }[]; first_red: boolean | null };
  notes: NotesCount | null;
  events: { rewind: RunSummaryEvent[]; cancel: RunSummaryEvent[]; waive: RunSummaryEvent[] };
  usage: { known_dispatches: number; unknown_dispatches: number; total: Usage; by_step: Record<string, Usage>; by_model: Record<string, Usage> };
}

/** What the caller knows and the capsule does not: the end itself. */
export interface RunSummaryEnd {
  capsuleDir: string;
  /** the lane the capsule runs (its bundle name) */
  bundle: string;
  /** done, parked or failed */
  outcome: string;
  /** the parked or failed reason (ignored for done; a parked end falls back to execution.json blocked_reason) */
  reason: string;
  machine: string;
  /** the public lane's registry version (lane_pin.version); null for a built-in or workspace lane */
  laneVersion: number | null;
  notes: NotesCount | null;
  endedAt: string;
  writtenAt: string;
}

async function readJSON(path: string): Promise<Record<string, any> | null> {
  try {
    const v: unknown = JSON.parse(await readFile(path, 'utf8'));
    return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, any>) : null;
  } catch {
    return null;
  }
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const int = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) : typeof v === 'bigint' ? Number(v) : 0);
const rfc3339 = (v: unknown): string | null => (typeof v === 'string' && v !== '' && !Number.isNaN(Date.parse(v)) ? v : null);
const cut = (s: string, n: number): string => (s.length > n ? s.slice(0, n) : s);
const zero = (): Usage => ({ input: 0, cache_read: 0, cache_write: 0, output: 0 });

/** The reason's kind by the schema's prefix table ("" for no reason). */
export function reasonKind(outcome: string, reason: string): string {
  if (outcome === 'done') return '';
  for (const p of ReasonPrefixes) if (reason.startsWith(p.prefix)) return p.kind;
  return 'other';
}

/** One stamped section's header rows, by the label's meaning (both header languages read). */
interface Section {
  step: string;
  round: number;
  dispatch: number;
  status: string;
  started: string;
  ended: string;
  duration: string;
  model: string;
  usage: string;
}

const UsageRx = [
  /input (\d+), cache read (\d+), cache write (\d+), output (\d+)/,
  /输入 (\d+)，缓存读 (\d+)，缓存写 (\d+)，输出 (\d+)/,
];

/** The stamped step sections of a hand-off document, in document order (event sections carry no step row). */
export function stampedSections(doc: string): Section[] {
  const keys = new Map<string, keyof Section>();
  for (const lang of [LangEN, LangZhCN]) {
    const l = labelsOf(lang);
    keys.set(l.step, 'step');
    keys.set(l.round, 'round');
    keys.set(l.dispatch, 'dispatch');
    keys.set(l.status, 'status');
    keys.set(l.started, 'started');
    keys.set(l.ended, 'ended');
    keys.set(l.duration, 'duration');
    keys.set(l.model, 'model');
    keys.set(l.usage, 'usage');
  }
  const out: Section[] = [];
  for (const chunk of doc.split('\n---\n\n## ').slice(1)) {
    const rows = new Map<keyof Section, string>();
    for (const line of chunk.split('\n')) {
      if (line.startsWith('### ')) break;
      const m = /^\| (.+?) \| (.*) \|$/.exec(line);
      if (m === null) continue;
      const k = keys.get(m[1]!);
      if (k === undefined || rows.has(k)) continue;
      const v = m[2]!.replaceAll('\\|', '|');
      rows.set(k, v === '—' ? '' : v);
    }
    if (!rows.has('step') || !rows.has('status')) continue;
    out.push({
      step: rows.get('step') ?? '',
      round: int(Number(rows.get('round') ?? '0')),
      dispatch: int(Number(rows.get('dispatch') ?? '0')),
      status: (rows.get('status') ?? '').split(' ')[0] ?? '',
      started: rows.get('started') ?? '',
      ended: rows.get('ended') ?? '',
      duration: rows.get('duration') ?? '',
      model: rows.get('model') ?? '',
      usage: rows.get('usage') ?? '',
    });
  }
  return out;
}

function usageOf(cell: string): Usage | null {
  for (const rx of UsageRx) {
    const m = rx.exec(cell);
    if (m !== null) return { input: Number(m[1]), cache_read: Number(m[2]), cache_write: Number(m[3]), output: Number(m[4]) };
  }
  return null;
}

function seconds(d: string): number | null {
  const ns = d === '' ? null : gostd.parseDuration(d);
  return ns === null || ns < 0n ? null : Number(ns / 1_000_000_000n);
}

function add(into: Usage, u: Usage): void {
  into.input += u.input;
  into.cache_read += u.cache_read;
  into.cache_write += u.cache_write;
  into.output += u.output;
}

const SectionStatuses = new Set(['done', 'fail', 'fixup', 'blocked']);
const EventStatuses = new Set([StatusRewind, StatusCancel, StatusWaive]);
const VerdictOfStatus: Record<string, string> = { done: 'merge', fixup: 'fixup', fail: 'redo' };
const FindingClasses = new Set(['bug', 'ac_gap', 'regression', 'ruling', 'project_rule']);
const AcceptanceResults = new Set(['pass', 'fail', 'undetermined', 'unreachable']);
const RewindClasses = new Set(['charged', 'owner', 'uncounted', 'landing']);

/** buildRunSummary: the capsule's records at the end e describes, as one pf-run-summary/1 document. */
export async function buildRunSummary(e: RunSummaryEnd): Promise<RunSummary> {
  const cap = e.capsuleDir;
  const identity = (await readJSON(join(cap, CapsuleJSON))) ?? {};
  const doc = (await readJSON(join(cap, WorkItemJSON))) ?? {};
  const marker = (await readJSON(join(cap, 'sync', 'materialized.json'))) ?? {};
  const exec = (await readJSON(join(cap, ExecutionJSON))) ?? {};
  let handoff = '';
  try {
    handoff = await readFile(join(cap, HandoffMD), 'utf8');
  } catch {
    handoff = '';
  }
  let maxRewinds = 0;
  try {
    maxRewinds = (await loadWorkflowGraph(join(cap, DirWorkflows, e.bundle))).maxRewinds;
  } catch {
    maxRewinds = 0;
  }
  const source = ['builtin', 'workspace', 'public'].includes(str(marker['source'])) ? str(marker['source']) : 'builtin';

  const sections = stampedSections(handoff);
  const steps: RunSummaryStep[] = [];
  const events: RunSummary['events'] = { rewind: [], cancel: [], waive: [] };
  for (const s of sections) {
    const entry: RunSummaryEvent = {
      step: s.step,
      round: s.round,
      dispatch: s.dispatch,
      started_at: rfc3339(s.started),
      ended_at: rfc3339(s.ended),
      duration_s: seconds(s.duration),
      model: s.model,
      usage: usageOf(s.usage),
    };
    if (SectionStatuses.has(s.status)) {
      const { step, round, dispatch, ...rest } = entry;
      steps.push({ step, round, dispatch, status: s.status, ...rest });
    }
    else if (EventStatuses.has(s.status)) events[s.status as keyof RunSummary['events']].push(entry);
  }
  const execSteps: Record<string, any> = exec['steps'] && typeof exec['steps'] === 'object' ? exec['steps'] : {};
  for (const [id, st] of Object.entries(execSteps)) {
    if (st?.status === 'skipped') {
      steps.push({ step: id, round: 0, dispatch: 0, status: 'skipped', started_at: null, ended_at: null, duration_s: null, model: '', usage: null });
    }
  }

  const infra: RunSummary['infra_failures'] = [];
  for (const [id, st] of Object.entries(execSteps)) {
    for (const a of (Array.isArray(st?.attempts) ? st.attempts : []) as Record<string, unknown>[]) {
      if (a['cause'] !== 'infra_failure') continue;
      infra.push({ step: id, at: rfc3339(a['started_at']), failure_cause: str(a['failure_cause']), candidate: str(a['candidate']) });
    }
  }
  infra.sort((a, b) => (a.at ?? '').localeCompare(b.at ?? ''));

  const rewinds: RunSummary['rewinds'] = [];
  for (const r of (Array.isArray(exec['rewind_stats']?.rewinds) ? exec['rewind_stats'].rewinds : []) as Record<string, unknown>[]) {
    if (!RewindClasses.has(str(r['class']))) continue;
    rewinds.push({ gate: str(r['gate']), to_step: str(r['to_step']), class: str(r['class']), at: rfc3339(r['at']), reason: cut(str(r['reason']), ReasonMax) });
  }

  // review: the round a review.json records reads it; any other round reads its stamped section's status
  const record = await readJSON(join(cap, 'artifacts', 'review.json'));
  const recordRound = record !== null && record['schema'] === ReviewSchema ? int(record['round']) : 0;
  const reviewRounds = new Map<number, RunSummary['review']['rounds'][number]>();
  for (const s of sections) {
    if (s.step !== 'review' || s.round < 1) continue;
    if (s.round === recordRound && record !== null) {
      const findings = (Array.isArray(record['findings']) ? record['findings'] : []) as Record<string, unknown>[];
      const classes: Record<string, number> = {};
      let blocking = 0;
      let nonBlocking = 0;
      for (const f of findings) {
        if (f['severity'] === 'blocking') {
          blocking++;
          const c = str(f['class']);
          if (FindingClasses.has(c)) classes[c] = (classes[c] ?? 0) + 1;
        } else if (f['severity'] === 'non-blocking') nonBlocking++;
      }
      const acceptance: Record<string, number> = {};
      for (const a of (Array.isArray(record['acceptance']) ? record['acceptance'] : []) as Record<string, unknown>[]) {
        const r = str(a['result']);
        if (AcceptanceResults.has(r)) acceptance[r] = (acceptance[r] ?? 0) + 1;
      }
      const verdict = ['merge', 'fixup', 'redo'].includes(str(record['verdict'])) ? str(record['verdict']) : (VerdictOfStatus[s.status] ?? '');
      if (verdict !== '') reviewRounds.set(s.round, { round: s.round, verdict, blocking, non_blocking: nonBlocking, classes, acceptance });
      continue;
    }
    const verdict = VerdictOfStatus[s.status];
    if (verdict !== undefined) reviewRounds.set(s.round, { round: s.round, verdict, blocking: null, non_blocking: null, classes: {}, acceptance: {} });
  }
  const rounds = [...reviewRounds.values()].sort((a, b) => a.round - b.round).slice(0, RoundsMax);
  const fixups = sections.filter((s) => s.step === 'fixup');

  const verRounds = new Map<number, { round: number; status: string; ran: number | null; reused: number | null }>();
  for (const s of sections) {
    if (s.step !== 'verification' || s.round < 1 || !['done', 'fail', 'blocked'].includes(s.status)) continue;
    verRounds.set(s.round, { round: s.round, status: s.status, ran: null, reused: null });
  }
  const vr = [...verRounds.values()].sort((a, b) => a.round - b.round).slice(0, RoundsMax);

  const usage: RunSummary['usage'] = { known_dispatches: 0, unknown_dispatches: 0, total: zero(), by_step: {}, by_model: {} };
  for (const s of [...steps.filter((x) => x.status !== 'skipped'), ...events.rewind, ...events.cancel, ...events.waive]) {
    if (s.usage === null) {
      usage.unknown_dispatches++;
      continue;
    }
    usage.known_dispatches++;
    add(usage.total, s.usage);
    add((usage.by_step[s.step] ??= zero()), s.usage);
    add((usage.by_model[s.model] ??= zero()), s.usage);
  }

  const reason = e.outcome === 'done' ? '' : cut(e.reason !== '' ? e.reason : str(exec['blocked_reason']), ReasonMax);
  return {
    schema: RunSummarySchemaTag,
    written_at: e.writtenAt,
    work_item: {
      id: str(doc['id']) || str(identity['work_item_id']),
      slug: str(doc['slug']),
      project: str(doc['project']) || str(identity['project']),
    },
    lane: {
      source,
      name: str(marker['bundle_name']) || e.bundle,
      version: source === 'public' ? e.laneVersion : null,
      hash: str(marker['content_hash']),
      max_rewinds: maxRewinds,
    },
    capsule: {
      id: str(identity['capsule_id']),
      machine: e.machine,
      first_claim_at: str(identity['created_at']),
      session_claimed_at: str(marker['completed_at']) || str(identity['created_at']),
      session_ended_at: e.endedAt,
    },
    outcome: { status: e.outcome, reason, reason_kind: reasonKind(e.outcome, reason) },
    steps: steps.slice(0, StepsMax),
    infra_failures: infra.slice(0, InfraMax),
    rewinds: rewinds.slice(0, RewindsMax),
    review: { rounds, first_pass: rounds.length === 0 ? null : rounds[0]!.verdict === 'merge', fixup: { runs: fixups.length, done: fixups.filter((s) => s.status === 'done').length } },
    verification: { rounds: vr, first_red: vr.length === 0 ? null : vr[0]!.status === 'fail' },
    notes: e.notes,
    events: { rewind: events.rewind.slice(0, EventsMax), cancel: events.cancel.slice(0, EventsMax), waive: events.waive.slice(0, EventsMax) },
    usage,
  };
}

/** The run notes counted by kind and state (the summary's notes field). */
export function countNotes(notes: readonly { kind?: string; state?: string }[]): NotesCount {
  const c: NotesCount = { total: notes.length, by_kind: {}, by_state: {} };
  for (const n of notes) {
    if (n.kind) c.by_kind[n.kind] = (c.by_kind[n.kind] ?? 0) + 1;
    if (n.state) c.by_state[n.state] = (c.by_state[n.state] ?? 0) + 1;
  }
  return c;
}
