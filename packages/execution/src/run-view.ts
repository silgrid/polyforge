import { object as record } from '@polyforge/contract';
import { project, type LedgerEntry, type Run } from './guard/model.ts';

type Data = Record<string, unknown>;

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

/** Display rounds follow charged rework, not the guard's per-turn CAS counter. */
export function runView(item: { id: string; slug: string; project: string; goal?: string; bundle?: string },
  profile: string, snapshot: Data | undefined, show: Data | undefined, now = Date.now()): Data | undefined {
  const execution = record(snapshot?.execution);
  if (!snapshot || snapshot.known !== true || !execution) return;
  const steps = laneSteps(show, execution.declared_steps);
  if (!steps.length) return;
  const runs: Record<string, number> = {};
  const log: string[] = [];
  let run: Run | undefined;
  const rewinds = new Map<string, number>();
  const rounds: { round: number; steps: (RunStepRow & { since: number })[] }[] = [{ round: 1, steps: [] }];
  let startedAt: string | undefined;
  let last: (RunStepRow & { since: number }) | undefined;
  // Watch with after=0 carries the full ledger. A rework request can park instead of spending a rewind.
  for (const event of Array.isArray(snapshot.events) ? snapshot.events : []) {
    const at = time(event?.at);
    if (!at || !record(event.body)) continue;
    const change = event.body as LedgerEntry['change'];
    const previous: Run | undefined = run;
    run = project(item.id, previous, { seq: event.seq, at, change });
    let step = run.step;
    let detail = '';
    switch (change.kind) {
      case 'step.started': case 'tool.started':
        startedAt ??= at;
        runs[step] = (runs[step] ?? 0) + 1;
        last = { step, status: 'in_progress', since: Date.parse(at) };
        rounds.at(-1)!.steps.push(last);
        break;
      case 'step.handed_off': case 'step.ended': case 'step.overtime': case 'tool.done':
        detail = text(change.cause) ?? '';
        if (last) {
          last.durationMs = Math.max(0, Date.parse(at) - last.since);
          if (change.kind === 'step.ended') last.status = 'interrupted';
          else if (change.kind === 'step.overtime' || change.cause) last.status = 'incomplete';
          else last.status = 'done';
          if (last.status !== 'done') last.reason = detail || change.kind;
        }
        break;
      case 'decision': {
        step = previous!.step;
        const charged = run.rework > previous!.rework;
        const why = text(change.why);
        detail = `${change.action}${change.target ? ` → ${change.target}` : ''}${why ? ` ${why}` : ''}`;
        // The decision can revise a handoff's outcome, never its measured duration.
        if (last?.status === 'done' && (charged || run.status === 'needs_owner' || change.action === 'fail')) {
          last.status = charged ? 'failed_gate' : run.status === 'needs_owner' ? 'blocked' : 'incomplete';
          if (why) last.reason = why;
        }
        if (charged) {
          const edge = `${step}\0${run.step}`;
          rewinds.set(edge, (rewinds.get(edge) ?? 0) + 1);
          rounds.push({ round: rounds.length + 1, steps: [] });
        }
        last = undefined;
        break;
      }
    }
    log.push(`${at.slice(11, 19)} ${step ? `[${step}] ` : ''}${change.kind}${detail ? ` ${detail}` : ''}`);
  }
  if (last?.status === 'in_progress') last.durationMs = Math.max(0, now - last.since);
  const counters = record(execution.rewinds);
  const overrides = record(execution.overrides) ?? {};
  const updated = time(execution.updated_at);
  const skipped = Object.entries(overrides).flatMap(([step, value]) => record(value)?.skip === true ? [step] : []);
  const maxRewinds = run ? run.lane.header.max_rework ?? 2 : whole(show?.max_rewinds) ?? 0;
  const uncountedMax = whole(counters?.max_uncounted_rewinds) ?? whole(record(show?.uncounted_rewinds)?.max);
  const lock = record(show?.landing_lock);
  const current = text(execution.current_step, 64);
  const lane = text(show?.name, 64) ?? item.bundle ?? '';
  return {
    wi: item.id, slug: item.slug, profile, project: item.project, status: text(execution.workflow_status, 64) ?? 'running',
    ...(item.goal ? { goal: item.goal } : {}), ...(current ? { currentStep: current } : {}), ...(startedAt ? { startedAt } : {}),
    ...(text(snapshot.holder_machine, 128) ? { executor: snapshot.holder_machine } : {}), local: true,
    lane: { name: lane, max_rewinds: maxRewinds, steps,
      ...(typeof lock?.enter === 'string' && typeof lock.exit === 'string' ? { landing_lock: { enter: lock.enter, exit: lock.exit } } : {}),
      ...(uncountedMax ? { uncounted_rewinds: { max: uncountedMax } } : {}) },
    runs, skipped,
    rewinds: [...rewinds].map(([key, count]) => { const [from, to] = key.split('\0'); return { from, to, count }; }),
    counts: { rewinds: rounds.length - 1, uncounted: 0, fixups: runs.fixup ?? 0 },
    rounds: rounds.filter(round => round.steps.length).map(round => ({ round: round.round,
      steps: round.steps.map(({ since: _since, ...row }) => row) })),
    // An override records no author or time of its own: the execution's last update stands for it.
    overrides: Object.fromEntries(Object.keys(overrides).filter(step => stepId.test(step)).map(step => [step, { by: 'pf override', at: updated ?? new Date(now).toISOString() }])),
    logTail: log.slice(-40),
  };
}
