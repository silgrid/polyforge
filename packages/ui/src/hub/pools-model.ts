import type { DashboardLiveJob, DashboardMachine } from '@polyforge/contract';
import { formatDuration, modelText } from '../kit/format.ts';

export function slotsText({ live }: DashboardMachine): string {
  if (!live) return '—';
  const { busy, max, pending } = live.slots;
  return `${busy}/${max}${pending ? ` · 等待 ${pending}` : ''}`;
}

export function heartbeatText(machine: DashboardMachine): string {
  const age = machine.heartbeatAgeSeconds;
  if (machine.stale) return age === undefined ? '失联' : `失联 ${formatDuration(age * 1000, true)}`;
  return age === undefined ? '—' : `${formatDuration(age * 1000, true)}前`;
}

export function poolsSummary(machines: readonly DashboardMachine[], staleAfter: number): string {
  const stale = machines.filter(machine => machine.stale).length;
  const base = `${machines.length} 台机器 · 失联 ${stale} · 心跳超过 ${formatDuration(staleAfter * 1000, true)} 算失联`;
  const reporting = machines.filter(machine => machine.live && !machine.stale);
  if (!reporting.length) return base;
  const busy = reporting.reduce((sum, machine) => sum + machine.live!.slots.busy, 0);
  const max = reporting.reduce((sum, machine) => sum + machine.live!.slots.max, 0);
  const draining = reporting.filter(machine => machine.live!.drain).length;
  return `${base} · 槽位 ${busy}/${max} · 已暂停接活 ${draining}`;
}

export function byModel(jobs: readonly DashboardLiveJob[]): { model: string; running: number; throttled: number }[] {
  const rows = new Map<string, { model: string; running: number; throttled: number }>();
  for (const job of jobs) {
    const model = modelText(job) ?? '未上报';
    const row = rows.get(model) ?? { model, running: 0, throttled: 0 };
    row.running++;
    if (job.throttled) row.throttled++;
    rows.set(model, row);
  }
  return [...rows.values()].sort((a, b) => b.running - a.running || a.model.localeCompare(b.model));
}
