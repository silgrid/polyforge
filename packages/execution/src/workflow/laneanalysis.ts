// laneanalysis.ts — what a lane's run summaries say about the lane: per-ticket statistics, numbered findings with their
// evidence, a sample of failing cases for a model to read, and the check a model's suggestions must pass. Pure
// functions over pf-run-summary/1 records (conformance/tables/run-summary.schema.json): the caller gathers them.
//
// Every number a person sees is counted here. A model only names the finding a suggestion stands on; the evidence a
// suggestion shows is copied from that finding, so a suggestion without one is dropped and no count is the model's.

export const RunSummarySchema = 'pf-run-summary/1';

type Usage = { input: number; cache_read: number; cache_write: number; output: number };
type ReasonKind = '' | 'rework_exhausted' | 'model_unavailable' | 'parked' | 'other';
type ReviewClass = 'bug' | 'ac_gap' | 'regression' | 'ruling' | 'project_rule';

/** The fields of a pf-run-summary/1 record this module reads (the schema is the full contract). */
export interface RunSummary {
  schema: string;
  written_at: string;
  work_item: { id: string; slug: string; project: string };
  // builtin and public: summaries stored by earlier releases
  lane: { source: 'installed' | 'workspace' | 'builtin' | 'public'; name: string; version: number | null; hash: string; max_rewinds: number };
  capsule: { id: string; machine: string; first_claim_at: string; session_claimed_at: string; session_ended_at: string };
  outcome: { status: 'done' | 'parked' | 'failed'; reason: string; reason_kind: ReasonKind };
  steps: {
    step: string; round: number; dispatch: number; status: 'done' | 'fail' | 'fixup' | 'blocked' | 'skipped';
    started_at: string | null; ended_at: string | null; duration_s: number | null; model: string; usage: Usage | null;
  }[];
  infra_failures: { step: string; at: string | null; failure_cause: string; candidate: string }[];
  rewinds: { gate: string; to_step: string; class: 'charged' | 'owner' | 'uncounted' | 'landing'; at: string | null; reason: string }[];
  review: {
    rounds: { round: number; verdict: 'merge' | 'fixup' | 'redo'; blocking: number | null; non_blocking: number | null;
      classes: Partial<Record<ReviewClass, number>>; acceptance: Partial<Record<string, number>> }[];
    first_pass: boolean | null;
    fixup: { runs: number; done: number };
  };
  verification: { rounds: { round: number; status: string; ran: number | null; reused: number | null }[]; first_red: boolean | null };
  notes: { total: number; by_kind: Record<string, number>; by_state: Record<string, number> } | null;
  /** optional: the stored summaries of earlier hosts carry none, and nothing here reads it */
  events?: Record<'rewind' | 'cancel' | 'waive', { step: string; round: number; dispatch: number; usage: Usage | null }[]>;
  usage: { known_dispatches: number; unknown_dispatches: number; total: Usage; by_step: Record<string, Usage>; by_model: Record<string, Usage> };
}

/** One session end: every summary keeps its outcome even when a later one of its capsule supersedes its counts. */
export interface SessionOutcome {
  work_item: string;
  capsule: string;
  ended_at: string;
  status: RunSummary['outcome']['status'];
  reason: string;
  reason_kind: ReasonKind;
}

const byTime = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const label = (s: RunSummary) => s.work_item.slug || s.work_item.id;
const naturally = (a: string, b: string) => a.localeCompare(b, 'en', { numeric: true });

/**
 * The latest summary of each (work item, capsule) — the one whose counts stand — and the outcome of every session end
 * in time order. One session end written twice (a retried write) counts once. A record of another schema is set
 * aside and counted, never read as this one.
 */
export function latestPerCapsule(rows: readonly RunSummary[]): { latest: RunSummary[]; outcomes: SessionOutcome[]; skipped: number } {
  const latest = new Map<string, RunSummary>();
  const ends = new Map<string, RunSummary>();
  let skipped = 0;
  for (const s of rows) {
    if (s?.schema !== RunSummarySchema) { skipped++; continue; }
    const key = `${s.work_item.id}\0${s.capsule.id}`;
    const seen = latest.get(key);
    if (!seen || byTime(seen.written_at, s.written_at) < 0) latest.set(key, s);
    const end = `${key}\0${s.capsule.session_claimed_at}`;
    const prior = ends.get(end);
    if (!prior || byTime(prior.written_at, s.written_at) < 0) ends.set(end, s);
  }
  const outcomes = [...ends.values()]
    .sort((a, b) => byTime(a.capsule.session_ended_at, b.capsule.session_ended_at) || byTime(a.written_at, b.written_at))
    .map(s => ({ work_item: s.work_item.id, capsule: s.capsule.id, ended_at: s.capsule.session_ended_at, status: s.outcome.status,
      reason: s.outcome.reason, reason_kind: s.outcome.reason_kind }));
  return { latest: [...latest.values()], outcomes, skipped };
}

/** The version a summary ran: a public lane's registry version, else its source and the pin's hash (prefix) when it has one. */
export function versionKey(s: RunSummary): string {
  if (s.lane.source === 'public' && s.lane.version !== null) return `v${s.lane.version}`;
  const hash = s.lane.hash.replace(/^sha256:/, '').slice(0, 12);
  return hash ? `${s.lane.source}:${hash}` : s.lane.source;
}

/** Nearest-rank percentile (the ⌈p·n⌉-th smallest); null for no value. */
export function nearestRank(values: readonly number[], p: number): number | null {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)]!;
}

type Counted<K extends string> = { [key in K]: string } & { count: number; tickets: string[] };

export interface LaneStatsBlock {
  tickets: number;
  /** each ticket's status after its last session end */
  final: { done: number; parked: number; failed: number };
  /** tickets that were parked (or failed) at least once, per reason kind ("" reads as other) */
  parked: { tickets: number; by_kind: Counted<'kind'>[] };
  failed: { tickets: number; by_kind: Counted<'kind'>[] };
  /** the first review round of a ticket's first reviewed capsule; rate over the tickets that had one */
  first_pass: { yes: number; no: number; unknown: number; rate: number | null; failed_tickets: string[] };
  /** charged rewinds per ticket, and tickets whose rework budget ran out */
  rework: { '0': number; '1': number; '2': number; '3+': number; exhausted: number };
  rewinds: (Counted<'gate' | 'to_step'>)[];
  review_classes: Counted<'class'>[];
  /** blocked hand-offs, and fails that no rewind of that gate accounts for */
  step_failures: Counted<'step'>[];
  verification_first_red: { yes: number; no: number; unknown: number; tickets: string[] };
  infra: Counted<'cause'>[];
  durations: { step: string; n: number; median_s: number | null; p90_s: number | null }[];
  tokens: { tickets_known: number; total: Usage; by_step: Record<string, Usage> };
}

export interface LaneStats {
  tickets: number;
  skipped: number;
  /** version keys in the order their first session ended */
  versions: string[];
  overall: LaneStatsBlock;
  by_version: Record<string, LaneStatsBlock>;
}

type Ticket = { label: string; capsules: RunSummary[]; outcomes: SessionOutcome[]; last: string };

const zero = (): Usage => ({ input: 0, cache_read: 0, cache_write: 0, output: 0 });
function add(into: Usage, u: Usage): void {
  into.input += u.input; into.cache_read += u.cache_read; into.cache_write += u.cache_write; into.output += u.output;
}

/** A tally of occurrences and the tickets they came from, sorted by count (desc) then key. */
function tally<K extends string>(names: readonly K[]) {
  const rows = new Map<string, { keys: string[]; count: number; tickets: Set<string> }>();
  return {
    add(keys: string[], ticket: string, count = 1) {
      if (count <= 0) return;
      const id = keys.join('\0');
      const row = rows.get(id) ?? { keys, count: 0, tickets: new Set<string>() };
      row.count += count;
      row.tickets.add(ticket);
      rows.set(id, row);
    },
    rows(): Counted<K>[] {
      return [...rows.values()]
        .sort((a, b) => b.count - a.count || naturally(a.keys.join('\0'), b.keys.join('\0')))
        .map(r => ({ ...Object.fromEntries(names.map((n, i) => [n, r.keys[i]])), count: r.count, tickets: [...r.tickets].sort(naturally) }) as Counted<K>);
    },
  };
}

function block(tickets: readonly Ticket[]): LaneStatsBlock {
  const out: LaneStatsBlock = {
    tickets: tickets.length, final: { done: 0, parked: 0, failed: 0 }, parked: { tickets: 0, by_kind: [] }, failed: { tickets: 0, by_kind: [] },
    first_pass: { yes: 0, no: 0, unknown: 0, rate: null, failed_tickets: [] }, rework: { '0': 0, '1': 0, '2': 0, '3+': 0, exhausted: 0 },
    rewinds: [], review_classes: [], step_failures: [], verification_first_red: { yes: 0, no: 0, unknown: 0, tickets: [] }, infra: [],
    durations: [], tokens: { tickets_known: 0, total: zero(), by_step: {} },
  };
  const rewinds = tally(['gate', 'to_step'] as const);
  const classes = tally(['class'] as const);
  const failures = tally(['step'] as const);
  const infra = tally(['cause'] as const);
  const stops = { parked: tally(['kind'] as const), failed: tally(['kind'] as const) };
  const durations = new Map<string, number[]>();
  const red: string[] = [];
  for (const t of tickets) {
    out.final[t.outcomes.at(-1)!.status]++;
    for (const status of ['parked', 'failed'] as const) {
      const ends = t.outcomes.filter(o => o.status === status);
      if (!ends.length) continue;
      out[status].tickets++;
      for (const kind of new Set(ends.map(o => o.reason_kind || 'other'))) stops[status].add([kind], t.label);
    }
    if (t.outcomes.some(o => o.reason_kind === 'rework_exhausted')) out.rework.exhausted++;
    const reviewed = t.capsules.find(c => c.review.first_pass !== null);
    if (!reviewed) out.first_pass.unknown++;
    else if (reviewed.review.first_pass) out.first_pass.yes++;
    else { out.first_pass.no++; out.first_pass.failed_tickets.push(t.label); }
    const verified = t.capsules.find(c => c.verification.first_red !== null);
    if (!verified) out.verification_first_red.unknown++;
    else if (verified.verification.first_red) { out.verification_first_red.yes++; red.push(t.label); }
    else out.verification_first_red.no++;
    let charged = 0;
    let known = false;
    for (const c of t.capsules) {
      for (const r of c.rewinds) {
        if (r.class !== 'charged') continue;
        charged++;
        rewinds.add([r.gate, r.to_step], t.label);
      }
      for (const round of c.review.rounds) {
        for (const [name, n] of Object.entries(round.classes)) classes.add([name], t.label, n ?? 0);
      }
      const gateRewinds = new Map<string, number>();
      for (const r of c.rewinds) gateRewinds.set(r.gate, (gateRewinds.get(r.gate) ?? 0) + 1);
      const fails = new Map<string, number>();
      for (const s of c.steps) {
        if (s.status === 'blocked') failures.add([s.step], t.label);
        if (s.status === 'fail') fails.set(s.step, (fails.get(s.step) ?? 0) + 1);
        if (s.status !== 'skipped' && s.duration_s !== null) durations.set(s.step, [...durations.get(s.step) ?? [], s.duration_s]);
      }
      for (const [name, n] of fails) failures.add([name], t.label, n - (gateRewinds.get(name) ?? 0));
      for (const f of c.infra_failures) infra.add([f.failure_cause], t.label);
      if (c.usage.known_dispatches > 0) known = true;
      add(out.tokens.total, c.usage.total);
      for (const [name, u] of Object.entries(c.usage.by_step)) add(out.tokens.by_step[name] ??= zero(), u);
    }
    out.rework[charged >= 3 ? '3+' : (String(charged) as '0' | '1' | '2')]++;
    if (known) out.tokens.tickets_known++;
  }
  const decided = out.first_pass.yes + out.first_pass.no;
  out.first_pass.rate = decided ? out.first_pass.yes / decided : null;
  out.first_pass.failed_tickets.sort(naturally);
  out.parked.by_kind = stops.parked.rows();
  out.failed.by_kind = stops.failed.rows();
  out.rewinds = rewinds.rows();
  out.review_classes = classes.rows();
  out.step_failures = failures.rows();
  out.verification_first_red.tickets = red.sort(naturally);
  out.infra = infra.rows();
  out.durations = [...durations].sort(([a], [b]) => naturally(a, b))
    .map(([step, values]) => ({ step, n: values.length, median_s: nearestRank(values, 0.5), p90_s: nearestRank(values, 0.9) }));
  return out;
}

function ticketsOf(rows: readonly RunSummary[]): { tickets: Ticket[]; skipped: number } {
  const { latest, outcomes, skipped } = latestPerCapsule(rows);
  const tickets = new Map<string, Ticket>();
  for (const s of latest.sort((a, b) => byTime(a.capsule.first_claim_at, b.capsule.first_claim_at))) {
    const t = tickets.get(s.work_item.id) ?? { label: label(s), capsules: [], outcomes: [], last: '' };
    t.capsules.push(s);
    tickets.set(s.work_item.id, t);
  }
  for (const o of outcomes) {
    const t = tickets.get(o.work_item)!;
    t.outcomes.push(o);
    t.last = o.ended_at;
  }
  return { tickets: [...tickets.values()], skipped };
}

/**
 * A lane's statistics over its summaries, overall and per version. A ticket counts under the version of its latest
 * capsule (a ticket that went back to draft and ran again may have been re-pinned).
 */
export function laneStats(rows: readonly RunSummary[]): LaneStats {
  const { tickets, skipped } = ticketsOf(rows);
  const groups = new Map<string, Ticket[]>();
  const firstEnd = new Map<string, string>();
  for (const t of tickets) {
    const key = versionKey(t.capsules.at(-1)!);
    groups.set(key, [...groups.get(key) ?? [], t]);
    const first = t.outcomes[0]!.ended_at;
    if (!firstEnd.has(key) || byTime(first, firstEnd.get(key)!) < 0) firstEnd.set(key, first);
  }
  const versions = [...groups.keys()].sort((a, b) => byTime(firstEnd.get(a)!, firstEnd.get(b)!) || naturally(a, b));
  return {
    tickets: tickets.length, skipped, versions, overall: block(tickets),
    by_version: Object.fromEntries(versions.map(v => [v, block(groups.get(v)!)])),
  };
}

/** The summaries of the tickets laneStats counts under `version` (the version of each ticket's latest capsule). */
export function versionRows(rows: readonly RunSummary[], version: string): RunSummary[] {
  const keep = new Set(ticketsOf(rows).tickets.filter(t => versionKey(t.capsules.at(-1)!) === version).map(t => t.capsules[0]!.work_item.id));
  return rows.filter(s => s?.schema === RunSummarySchema && keep.has(s.work_item.id));
}

/** The metric a suggestion expects to move: a fixed set, so a comparison across versions can read it. */
export const SuggestionMetrics = ['first_pass_rate', 'rework_rounds', 'park_rate', 'step_duration', 'tokens'] as const;
export type SuggestionMetric = (typeof SuggestionMetrics)[number];

export type FindingKind = 'parked' | 'failed' | 'first_pass' | 'rewind' | 'step_failure' | 'review_class' | 'verification_red' | 'infra';

export interface Finding {
  id: string;
  kind: FindingKind;
  key: string;
  /** occurrences (rewinds, blocking findings, failures) or tickets, as the kind counts */
  count: number;
  tickets: string[];
  metric: SuggestionMetric;
  text: string;
}

/** A reason kind as a person reads it; the kinds are the schema's x-reason-prefixes plus other. */
const reasonWords: Partial<Record<ReasonKind, string>> = { rework_exhausted: '返工次数用完', model_unavailable: '没有可用的模型', parked: '停下等人处理', other: '其他' };

/**
 * The tickets a kind needs before it is a finding: a parked or failed ticket stopped and is worth one; the
 * repeatable kinds need two tickets, since one ticket's trouble is not yet a pattern of the lane.
 */
const minTickets: Record<FindingKind, number> = {
  parked: 1, failed: 1, first_pass: 2, rewind: 2, step_failure: 2, review_class: 2, verification_red: 2, infra: 2,
};

/** The findings of a statistics block, numbered F1… in a fixed order of kinds, then by count. */
export function laneFindings(stats: LaneStatsBlock): Finding[] {
  const out: Omit<Finding, 'id'>[] = [];
  const push = (kind: FindingKind, key: string, count: number, tickets: string[], metric: SuggestionMetric, text: string) => {
    if (tickets.length >= minTickets[kind]) out.push({ kind, key, count, tickets, metric, text });
  };
  for (const status of ['parked', 'failed'] as const) {
    const verb = status === 'parked' ? '搁置' : '失败';
    for (const k of stats[status].by_kind) push(status, k.kind, k.count, k.tickets, 'park_rate', `${k.count} 张票${verb}，原因：${reasonWords[k.kind as ReasonKind] ?? k.kind}`);
  }
  if (stats.first_pass.no) {
    push('first_pass', 'review', stats.first_pass.no, stats.first_pass.failed_tickets, 'first_pass_rate',
      `首轮审查没通过 ${stats.first_pass.no} 张（有审查的 ${stats.first_pass.yes + stats.first_pass.no} 张里）`);
  }
  for (const r of stats.rewinds) push('rewind', `${r.gate}→${r.to_step}`, r.count, r.tickets, 'rework_rounds', `${r.gate} 退回 ${r.to_step} ${r.count} 次，涉及 ${r.tickets.length} 张票`);
  for (const f of stats.step_failures) push('step_failure', f.step, f.count, f.tickets, 'park_rate', `步骤 ${f.step} 失败或卡住 ${f.count} 次，涉及 ${f.tickets.length} 张票`);
  for (const c of stats.review_classes) push('review_class', c.class, c.count, c.tickets, 'first_pass_rate', `审查阻断项 ${c.class} 共 ${c.count} 条，涉及 ${c.tickets.length} 张票`);
  if (stats.verification_first_red.yes) {
    const red = stats.verification_first_red;
    push('verification_red', 'verification', red.yes, red.tickets, 'rework_rounds', `验证首轮红 ${red.yes} 张`);
  }
  for (const f of stats.infra) push('infra', f.cause, f.count, f.tickets, 'step_duration', `基础设施失败 ${f.cause} ${f.count} 次，涉及 ${f.tickets.length} 张票`);
  return out.map((f, i) => ({ id: `F${i + 1}`, ...f }));
}

export type LaneVerdict = { kind: 'insufficient'; tickets: number } | { kind: 'none' } | { kind: 'ask' };

/** The fewest tickets an analysis reads before it says anything about a lane. */
export const MinAnalysisTickets = 3;

/** Whether a model is asked at all: too few tickets, nothing found (no suggestion), or findings to suggest on. */
export function laneVerdict(stats: LaneStatsBlock, findings: readonly Finding[]): LaneVerdict {
  if (stats.tickets < MinAnalysisTickets) return { kind: 'insufficient', tickets: stats.tickets };
  return findings.length ? { kind: 'ask' } : { kind: 'none' };
}

/** A sampled failing ticket as a model reads it: the summaries' numbers and the engine's own reasons, nothing else. */
export interface SampledCase {
  ticket: string;
  version: string;
  findings: string[];
  outcomes: { status: string; reason_kind: string; reason: string }[];
  steps: { step: string; round: number; status: string; duration_s: number | null }[];
  rewinds: { gate: string; to_step: string; class: string; reason: string }[];
  review: { round: number; verdict: string; classes: Partial<Record<string, number>> }[];
  infra: { step: string; failure_cause: string }[];
}

/**
 * At most `max` tickets named by the findings, one per finding in turn (each finding's newest ticket not yet taken),
 * so every kind of trouble is shown before any is shown twice.
 */
export function sampleCases(rows: readonly RunSummary[], findings: readonly Finding[], max: number): SampledCase[] {
  const { tickets } = ticketsOf(rows);
  const byLabel = new Map(tickets.map(t => [t.label, t]));
  const ticketsFor = (f: Finding): Ticket[] => f.tickets.flatMap(l => byLabel.get(l) ?? [])
    .sort((a, b) => byTime(b.last, a.last) || naturally(a.label, b.label));
  const queues = findings.map(ticketsFor);
  const taken = new Map<string, Set<string>>();
  for (let more = true; more && taken.size < max;) {
    more = false;
    findings.forEach((f, i) => {
      if (taken.size >= max) return;
      const next = queues[i]!.find(t => !taken.has(t.label));
      if (!next) return;
      taken.set(next.label, new Set([f.id]));
      more = true;
    });
  }
  for (const [labelOf, ids] of taken) {
    findings.forEach((f, i) => { if (queues[i]!.some(t => t.label === labelOf)) ids.add(f.id); });
  }
  return [...taken].map(([labelOf, ids]) => {
    const t = byLabel.get(labelOf)!;
    return {
      ticket: t.label,
      version: versionKey(t.capsules.at(-1)!),
      findings: findings.filter(f => ids.has(f.id)).map(f => f.id),
      outcomes: t.outcomes.map(o => ({ status: o.status, reason_kind: o.reason_kind, reason: o.reason })),
      steps: t.capsules.flatMap(c => c.steps.map(s => ({ step: s.step, round: s.round, status: s.status, duration_s: s.duration_s }))),
      rewinds: t.capsules.flatMap(c => c.rewinds.map(r => ({ gate: r.gate, to_step: r.to_step, class: r.class, reason: r.reason }))),
      review: t.capsules.flatMap(c => c.review.rounds.map(r => ({ round: r.round, verdict: r.verdict, classes: r.classes }))),
      infra: t.capsules.flatMap(c => c.infra_failures.map(f => ({ step: f.step, failure_cause: f.failure_cause }))),
    };
  });
}

export interface Suggestion {
  finding: string;
  problem: string;
  change: string;
  metric: SuggestionMetric;
  expected: string;
  evidence: { kind: FindingKind; key: string; count: number; tickets: string[] };
}

/** The most suggestions kept, and the longest text field (longer is cut). */
export const MaxSuggestions = 10;
export const MaxSuggestionText = 500;

/**
 * A model's answer checked: its last JSON object with a `suggestions` array (a fenced ```json block, or the whole
 * answer). A suggestion is kept only when it names an existing finding, says the problem and the change, and picks a
 * known metric; its evidence is the finding's. An answer with no such object is a failure, not "no suggestion".
 */
export function checkSuggestions(answer: string, findings: readonly Finding[]):
  { ok: true; suggestions: Suggestion[]; dropped: number } | { ok: false; error: string } {
  const doc = lastJson(answer);
  if (!doc || !Array.isArray((doc as { suggestions?: unknown }).suggestions)) {
    return { ok: false, error: 'the answer carries no JSON object with a suggestions array' };
  }
  const byId = new Map(findings.map(f => [f.id, f]));
  const kept: Suggestion[] = [];
  let dropped = 0;
  const text = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, MaxSuggestionText) : '');
  for (const raw of (doc as { suggestions: unknown[] }).suggestions) {
    const s = (raw ?? {}) as Record<string, unknown>;
    const f = typeof s.finding === 'string' ? byId.get(s.finding.trim()) : undefined;
    const problem = text(s.problem);
    const change = text(s.change);
    const metric = SuggestionMetrics.find(m => m === s.metric);
    if (!f || !problem || !change || !metric || kept.length >= MaxSuggestions) { dropped++; continue; }
    kept.push({ finding: f.id, problem, change, metric, expected: text(s.expected),
      evidence: { kind: f.kind, key: f.key, count: f.count, tickets: [...f.tickets] } });
  }
  return { ok: true, suggestions: kept, dropped };
}

function lastJson(answer: string): unknown {
  const candidates = [...answer.matchAll(/```(?:json)?[ \t]*\n([\s\S]*?)```/g)].map(m => m[1]!).reverse();
  candidates.push(answer);
  for (const c of candidates) {
    try {
      const v: unknown = JSON.parse(c.trim());
      if (v && typeof v === 'object') return v;
    } catch { /* the next candidate */ }
  }
  return undefined;
}
