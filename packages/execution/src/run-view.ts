// GET /api/polyforge/run: a work item's run as the 运行态 panel's run detail shows it, composed from what this host
// already reads — the work item, its `pf watch` snapshot (the execution, its declared steps, rewinds, overrides and the
// event log) and its lane as `pf workflows show` prints it. Nothing here is stored: every read composes it anew.

import { record } from '../../../apps/workstation/service/http.ts';
import type { Data } from '../../../apps/workstation/service/http.ts';

export type RunStepRow = { step: string; status: string; durationMs?: number; reason?: string };
type LaneStep = { id: string; gate: boolean; on_fail: string; rewind_only: boolean; skippable: boolean; human_mergeable: boolean; fixup_only?: boolean };

const stepId = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/;
const text = (value: unknown, max = 500) => typeof value === 'string' && value && value.length <= max ? value : undefined;
const whole = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const time = (value: unknown) => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? value : undefined;

/** The lane's steps: the show document's when it read, else the capsule's declared steps (a gate is a step with on_fail). */
function laneSteps(show: Data | undefined, declared: unknown): LaneStep[] {
  const shown = Array.isArray(show?.steps) ? show.steps : [];
  const steps = shown.flatMap(value => {
    const row = record(value);
    if (!row || typeof row.id !== 'string' || !stepId.test(row.id)) return [];
    return [{ id: row.id, gate: row.gate === true, on_fail: typeof row.on_fail === 'string' ? row.on_fail : '', rewind_only: row.rewind_only === true,
      skippable: row.skippable === true, human_mergeable: row.human_mergeable === true, ...(row.fixup_only === true ? { fixup_only: true } : {}) }];
  });
  if (steps.length) return steps;
  return (Array.isArray(declared) ? declared : []).flatMap(value => {
    const row = record(value);
    if (!row || typeof row.id !== 'string' || !stepId.test(row.id)) return [];
    const onFail = typeof row.on_fail === 'string' ? row.on_fail : '';
    return [{ id: row.id, gate: onFail !== '', on_fail: onFail, rewind_only: false, skippable: row.skippable === true, human_mergeable: false }];
  });
}

/**
 * The run of `item` (the work item's record) from its watch `snapshot` and its lane's show document (undefined when the
 * lane could not be read). Answers undefined when this host keeps no execution of it.
 *
 * Rounds follow the event log: every rewind starts the next round, a step's start opens its row there and the result
 * that follows closes it (`step_done`, `gate_verdict` with the rewind's reason, `incomplete`, `blocked`, `interrupted`).
 * A resumed start continues the row it resumes and counts no run.
 */
export function runView(item: { id: string; slug: string; project: string; goal?: string; bundle?: string },
  profile: string, snapshot: Data | undefined, show: Data | undefined, now = Date.now()): Data | undefined {
  const execution = record(snapshot?.execution);
  if (!snapshot || snapshot.known !== true || !execution) return;
  const steps = laneSteps(show, execution.declared_steps);
  if (!steps.length) return;
  const events = (Array.isArray(snapshot.events) ? snapshot.events : []).flatMap(value => {
    const row = record(value);
    const at = time(row?.at);
    return row && at && typeof row.kind === 'string' ? [{ at, kind: row.kind, body: record(row.body) ?? {} }] : [];
  });
  const runs: Record<string, number> = {};
  const rewinds = new Map<string, number>();
  const rounds: { round: number; steps: (RunStepRow & { since: number })[] }[] = [{ round: 1, steps: [] }];
  let fixups = 0;
  let open: (RunStepRow & { since: number }) | undefined;
  const close = (status: string, at: string, reason?: string) => {
    if (!open) return;
    open.status = status;
    open.durationMs = Math.max(0, Date.parse(at) - open.since);
    if (reason) open.reason = reason;
    open = undefined;
  };
  let startedAt: string | undefined;
  for (const { at, kind, body } of events) {
    const step = typeof body.step === 'string' ? body.step : undefined;
    if (kind === 'step_started' && step) {
      startedAt ??= at;
      if (body.resume === true && open?.step === step) continue;
      if (open) close('interrupted', at);
      runs[step] = (runs[step] ?? 0) + 1;
      open = { step, status: 'in_progress', since: Date.parse(at) };
      rounds.at(-1)!.steps.push(open);
    } else if (kind === 'step_done') {
      if (body.status === 'fixup') fixups++;
      close('done', at);
    } else if (kind === 'gate_verdict') {
      close('failed_gate', at);
    } else if (kind === 'rewind') {
      const from = text(body.gate, 64);
      const to = text(body.target, 64);
      if (from && to) rewinds.set(`${from}\0${to}`, (rewinds.get(`${from}\0${to}`) ?? 0) + 1);
      const last = rounds.at(-1)!.steps.at(-1);
      const reason = text(body.reason);
      if (last && last.step === from && reason && !last.reason) last.reason = reason;
      rounds.push({ round: rounds.length + 1, steps: [] });
    } else if (kind === 'incomplete' || kind === 'blocked' || kind === 'interrupted') {
      close(kind, at, text(body.reason) ?? text(body.detail));
    }
  }
  if (open) open.durationMs = Math.max(0, now - open.since);
  const counters = record(execution.rewinds);
  const overrides = record(execution.overrides) ?? {};
  const updated = time(execution.updated_at);
  const skipped = Object.entries(overrides).flatMap(([step, value]) => record(value)?.skip === true ? [step] : []);
  const logTail = events.slice(-40).map(({ at, kind, body }) => {
    const step = typeof body.step === 'string' ? body.step : typeof body.gate === 'string' ? body.gate : '';
    const detail = text(body.reason) ?? text(body.detail) ?? (kind === 'rewind' && typeof body.target === 'string' ? `→ ${body.target}` : '');
    return `${at.slice(11, 19)} ${step ? `[${step}] ` : ''}${kind}${detail ? ` ${detail}` : ''}`;
  });
  const uncountedMax = whole(counters?.max_uncounted_rewinds) ?? whole(record(show?.uncounted_rewinds)?.max);
  const lock = record(show?.landing_lock);
  const current = text(execution.current_step, 64);
  const lane = text(show?.name, 64) ?? item.bundle ?? '';
  return {
    wi: item.id, slug: item.slug, profile, project: item.project, status: text(execution.workflow_status, 64) ?? 'running',
    ...(item.goal ? { goal: item.goal } : {}), ...(current ? { currentStep: current } : {}), ...(startedAt ? { startedAt } : {}),
    ...(text(snapshot.holder_machine, 128) ? { executor: snapshot.holder_machine } : {}), local: true,
    lane: { name: lane, max_rewinds: whole(counters?.max_rewinds) ?? whole(show?.max_rewinds) ?? 0, steps,
      ...(typeof lock?.enter === 'string' && typeof lock.exit === 'string' ? { landing_lock: { enter: lock.enter, exit: lock.exit } } : {}),
      ...(uncountedMax ? { uncounted_rewinds: { max: uncountedMax } } : {}) },
    runs, skipped,
    rewinds: [...rewinds].map(([key, count]) => { const [from, to] = key.split('\0'); return { from, to, count }; }),
    counts: { rewinds: (whole(counters?.agent) ?? 0) + (whole(counters?.owner) ?? 0), uncounted: whole(counters?.uncounted) ?? 0, fixups },
    rounds: rounds.filter(round => round.steps.length).map(round => ({ round: round.round,
      steps: round.steps.map(({ since: _since, ...row }) => row) })),
    // An override records no author or time of its own: the execution's last update stands for it.
    overrides: Object.fromEntries(Object.keys(overrides).filter(step => stepId.test(step)).map(step => [step, { by: 'pf override', at: updated ?? new Date(now).toISOString() }])),
    logTail,
  };
}
