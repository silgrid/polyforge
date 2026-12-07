// @polyforge/pf-core/alerts — the alert conditions, judged on a host from AIHub's machines table and live fleet view
// (api/alerts.go). Pure: the caller reads AIHub, hands the answers in with its clock, and makes the opens and clears
// this answers; AIHub keeps one open record per key, so hosts judging at once change a record only once.

import type { api } from '../contract/index.ts';

/** A machine-lost record clears once the machine's heartbeat is younger than this (two heartbeat periods). */
export const MachineBackSeconds = 120;
/** A machine silent longer than this is not raised any more (it left long ago; only a fresh loss is news). */
export const MachineForgetSeconds = 7 * 24 * 3600;
/** A rate-limit record clears after this long without a throttled job of its model. */
export const RateLimitQuietMs = 10 * 60_000;
/** At most this many work items are named in one alert. */
const nameMax = 5;

/**
 * What a patrol remembers between two looks: since when each model's throttling has been seen at every look, and
 * since when each open rate-limit record's model has been quiet. A look that fails changes neither; a look that
 * misses a model's throttling starts its window again.
 */
export interface AlertMemory {
  throttled: Map<string, number>;
  quiet: Map<string, number>;
}

export function newAlertMemory(): AlertMemory {
  return { throttled: new Map(), quiet: new Map() };
}

/** One look's inputs: the settings, GET /machines (an admin's), GET /fleet/live (its admin view), the open records. */
export interface AlertInputs {
  settings: api.AlertSettings;
  machines: readonly api.MachineStatus[];
  live: api.FleetLive;
  open: readonly api.Alert[];
  nowMs: number;
}

/** One look's outcome: the records to open and those to clear, each with its team message. */
export interface AlertPlan {
  open: api.AlertOpen[];
  clear: { alert: api.Alert; message: string }[];
}

/** The key of a record (AIHub derives the same from kind and subject). */
export function alertKey(kind: string, subject: string): string {
  return `${kind}:${subject}`;
}

/**
 * Whether a job's model is unavailable to it right now: its current dispatch last met a rate limit. One predicate
 * for every reader of the live view, so the alert and any patrol acting on the same signal agree on it.
 */
export function modelUnavailable(job: api.MachineLiveJob): boolean {
  return job.throttled;
}

/** A job's model as an alert names it: "<harness>/<model>", the harness alone (its default model), or 未知模型. */
export function modelSubject(job: api.MachineLiveJob): string {
  if (!job.harness) return '未知模型';
  return job.model ? `${job.harness}/${job.model}` : job.harness;
}

function names(list: readonly string[]): string {
  const shown = list.slice(0, nameMax).join('、');
  return list.length > nameMax ? `${shown} 等 ${list.length} 张` : shown;
}

/** evaluateAlerts: one look. It updates mem and answers what to open and clear. */
export function evaluateAlerts(inp: AlertInputs, mem: AlertMemory): AlertPlan {
  const plan: AlertPlan = { open: [], clear: [] };
  const openByKey = new Map(inp.open.map((a) => [a.key, a]));
  machineLost(inp, openByKey, plan);
  rateLimit(inp, openByKey, mem, plan);
  return plan;
}

function machineLost(inp: AlertInputs, openByKey: Map<string, api.Alert>, plan: AlertPlan): void {
  const lostAfter = inp.settings.machine_lost_minutes * 60;
  const byID = new Map(inp.machines.map((m) => [m.id, m]));
  for (const m of inp.machines) {
    const age = m.heartbeat_age_seconds;
    const held = m.live_wi_ids ?? [];
    if (lostAfter <= 0 || age === undefined || age === null || age < lostAfter || age >= MachineForgetSeconds || held.length === 0) continue;
    if (openByKey.has(alertKey('machine_lost', m.id))) continue;
    const detail = `最后心跳在 ${Math.floor(age / 60)} 分钟前，当时手上有 ${held.length} 张票（${names(held)}）`;
    plan.open.push({ kind: 'machine_lost', subject: m.id, detail, message: `【告警】主机 ${m.id} 失联：${detail}。` });
  }
  for (const a of inp.open) {
    if (a.kind !== 'machine_lost') continue;
    const m = byID.get(a.subject);
    if (m === undefined) {
      plan.clear.push({ alert: a, message: `【已恢复】主机 ${a.subject} 已不在 AIHub 的机器表里。` });
      continue;
    }
    const age = m.heartbeat_age_seconds;
    if (age !== undefined && age !== null && age < MachineBackSeconds) {
      plan.clear.push({ alert: a, message: `【已恢复】主机 ${a.subject} 恢复心跳。` });
    }
  }
}

function rateLimit(inp: AlertInputs, openByKey: Map<string, api.Alert>, mem: AlertMemory, plan: AlertPlan): void {
  // the throttled jobs of each model, from the machines whose summary is fresh (a stale one says nothing of now)
  const jobs = new Map<string, string[]>();
  for (const m of inp.live.machines ?? []) {
    if (m.stale) continue;
    for (const j of m.jobs ?? []) {
      if (!modelUnavailable(j)) continue;
      const subject = modelSubject(j);
      jobs.set(subject, [...(jobs.get(subject) ?? []), j.slug || j.wi]);
    }
  }
  const window = inp.settings.rate_limit_minutes * 60_000;
  for (const [subject, list] of jobs) {
    const key = alertKey('rate_limit', subject);
    if (openByKey.has(key)) {
      mem.throttled.delete(subject);
      continue;
    }
    const since = mem.throttled.get(subject) ?? inp.nowMs;
    mem.throttled.set(subject, since);
    if (window <= 0 || inp.nowMs - since < window) continue;
    const detail = `${list.length} 个作业在限流退避，已持续 ${Math.floor((inp.nowMs - since) / 60_000)} 分钟（${names(list)}）`;
    plan.open.push({ kind: 'rate_limit', subject, detail, message: `【告警】模型 ${subject} 持续限流：${detail}。` });
  }
  for (const subject of [...mem.throttled.keys()]) {
    if (!jobs.has(subject)) mem.throttled.delete(subject);
  }
  const openSubjects = new Set<string>();
  for (const a of inp.open) {
    if (a.kind !== 'rate_limit') continue;
    openSubjects.add(a.subject);
    if (jobs.has(a.subject)) {
      mem.quiet.delete(a.subject);
      continue;
    }
    const since = mem.quiet.get(a.subject) ?? inp.nowMs;
    mem.quiet.set(a.subject, since);
    if (inp.nowMs - since >= RateLimitQuietMs) {
      plan.clear.push({ alert: a, message: `【已恢复】模型 ${a.subject} 已 ${RateLimitQuietMs / 60_000} 分钟没有限流。` });
    }
  }
  for (const subject of [...mem.quiet.keys()]) {
    if (!openSubjects.has(subject)) mem.quiet.delete(subject);
  }
}
