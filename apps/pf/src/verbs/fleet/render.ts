import type { api } from '@polyforge/contract/host';
import type { Writer } from '../../kernel/flag.ts';
import { orDash, printTable } from '../../render/index.ts';

export function shortAge(seconds: number): string {
  const s = Math.max(Math.floor(seconds), 0);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m`;
}

function modelCell(j: api.FleetLiveJob): string {
  if ((j.model ?? '') === '') return orDash(j.harness ?? '');
  return [j.harness ?? '', j.model ?? '', j.effort ?? ''].filter((p) => p !== '').join(':');
}

function stepHub(j: api.FleetLiveJob): string {
  const step = j.step ?? '';
  if (step === '') return '-';
  return (j.round ?? 0) > 1 ? `${step} (round ${j.round})` : step;
}

function stepAge(j: api.FleetLiveJob, now: Date): string {
  const at = Date.parse(j.step_started_at ?? '');
  return Number.isNaN(at) ? '-' : shortAge((now.getTime() - at) / 1000);
}

function noteCell(j: api.FleetLiveJob, m: api.FleetLiveMachine): string {
  const notes: string[] = [];
  if (m.stale) notes.push(`stale (${shortAge(m.age_seconds)} since its last summary)`);
  if (j.throttled) notes.push('throttled');
  return notes.join('; ');
}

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
    jobs.map(({ m, j }) => [orDash(j.slug || j.wi), orDash(j.project), m.machine_id, j.state, stepHub(j), modelCell(j), stepAge(j, now), noteCell(j, m)]),
  );
}
