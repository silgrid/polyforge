// render.ts — `pf fleet live`'s human face (polyforge#286 dev.31 FLEET): a header naming the AIHub's stamp and
// view, the machine table (admin view only: slots, drain, age), then one row per job the key may see.

import type { api } from '@polyforge/pf-core/contract';
import type { Writer } from '../../kernel/flag.ts';
import { orDash, printTable, truncate } from '../../render/index.ts';

/** A duration in seconds as the table shows it: 45s, 12m, 3h05m. */
export function shortAge(seconds: number): string {
  const s = Math.max(Math.floor(seconds), 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

/** harness:model[:effort], or the harness alone (its default model), or "-". */
function modelCell(j: api.FleetLiveJob): string {
  if ((j.model ?? '') === '') return orDash(j.harness ?? '');
  return [j.harness ?? '', j.model ?? '', j.effort ?? ''].filter((p) => p !== '').join(':');
}

/** The step and its round. */
function stepCell(j: api.FleetLiveJob): string {
  const step = j.step ?? '';
  if (step === '') return '-';
  return (j.round ?? 0) > 1 ? `${step} (round ${j.round})` : step;
}

/** How long the step's dispatch has run (from its start stamp to now). */
function stepAge(j: api.FleetLiveJob, now: Date): string {
  const at = Date.parse(j.step_started_at ?? '');
  return Number.isNaN(at) ? '-' : shortAge((now.getTime() - at) / 1000);
}

/** The note cell: throttled, a stale machine, the waiting question. */
function noteCell(j: api.FleetLiveJob, m: api.FleetLiveMachine): string {
  const notes: string[] = [];
  if (m.stale) notes.push(`stale (${shortAge(m.age_seconds)} since its last summary)`);
  if (j.throttled) notes.push('throttled');
  if (j.question) notes.push(`asks: ${truncate(j.question.summary.replace(/\s+/g, ' '), 60)}`);
  return notes.join('; ');
}

/** renderFleetLive: the human face of one fleet live answer. */
export function renderFleetLive(w: Writer, live: api.FleetLive, now: Date): void {
  const machines = live.machines ?? [];
  const jobs = machines.flatMap((m) => (m.jobs ?? []).map((j) => ({ m, j })));
  let head = `fleet live as of ${live.as_of}: ${machines.length} machine(s), ${jobs.length} job(s)`;
  if (live.mine) head += `, mine=${live.mine}`;
  head += live.admin_view
    ? ' (admin view: every reporting machine with its slots)'
    : ' (only the machines running work items this key may read; slots are shown to an AIHub admin)';
  w.write(head + '\n');
  if (live.admin_view && machines.length > 0) {
    w.write('\n');
    printTable(
      w,
      ['MACHINE', 'OPERATOR', 'SLOTS', 'PENDING', 'TASKS', 'DRAIN', 'AGE'],
      machines.map((m) => [
        m.machine_id,
        orDash(m.operator_id ?? ''),
        m.slots ? `${m.slots.busy}/${m.slots.max}` : '-',
        m.slots ? String(m.slots.pending) : '-',
        m.slots ? `${m.slots.tasks_busy}/${m.slots.tasks_max}` : '-',
        orDash(m.drain ?? ''),
        shortAge(m.age_seconds) + (m.stale ? ' (stale)' : ''),
      ]),
    );
  }
  if (jobs.length === 0) {
    w.write('\nno job running on a reporting machine\n');
    return;
  }
  w.write('\n');
  printTable(
    w,
    ['WORK ITEM', 'PROJECT', 'MACHINE', 'STATE', 'STEP', 'MODEL', 'STEP AGE', 'NOTE'],
    jobs.map(({ m, j }) => [orDash(j.slug || j.wi), orDash(j.project), m.machine_id, j.state, stepCell(j), modelCell(j), stepAge(j, now), noteCell(j, m)]),
  );
}

const kindNames: Record<string, string> = { machine_lost: '主机失联', rate_limit: '模型限流' };

/** renderAlerts: the alert records, newest first, or a line saying there is none. */
export function renderAlerts(w: Writer, list: api.AlertsList, all: boolean): void {
  const alerts = list.alerts ?? [];
  if (alerts.length === 0) {
    w.write(all ? 'no alert in the last 30 days\n' : 'no open alert\n');
    return;
  }
  printTable(
    w,
    ['KIND', 'SUBJECT', 'OPENED', 'CLEARED', 'DETAIL'],
    alerts.map((a) => [kindNames[a.kind] ?? a.kind, a.subject, a.opened_at, orDash(a.cleared_at ?? ''), truncate(a.detail, 100)]),
  );
}

/** renderAlertSettings: the alert settings, one per line. */
export function renderAlertSettings(w: Writer, s: api.AlertSettings): void {
  const minutes = (n: number): string => (n > 0 ? `${n} minutes` : 'off');
  const group = s.group_id === '' ? 'none (no team messages)' : s.group_name ? `${s.group_name} (${s.group_id})` : `${s.group_id} (not readable: deleted, or you are not in it)`;
  w.write(`group:        ${group}\n`);
  w.write(`machine lost: ${minutes(s.machine_lost_minutes)}\n`);
  w.write(`rate limit:   ${minutes(s.rate_limit_minutes)}\n`);
  w.write(`updated:      ${s.updated_at ? `${s.updated_at} by ${s.updated_by}` : 'never (the defaults)'}\n`);
}
