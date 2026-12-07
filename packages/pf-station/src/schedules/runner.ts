// runner.ts — one run of a schedule on this host: the per-day limit, the lock (the schedule's AIHub lease, project
// keyed, released when the run ends and lapsing by itself when the host goes away), the check (a command, never a
// model: exit 0 fires, 1 skips, anything else is a check error; stdout one JSON object), then the actions, executed
// here with the Cell's own AIHub client so a filed work item's source is this host's stamp and never the check's
// word. A run never half-writes: every placeholder renders before the first action is sent.
//
// Reach: the scheduler only (the Cell's timer and the operator's `pf ops schedules run`); a step or task agent
// reaches no part of it, and the check's process carries no step or task token.

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import type { CreateWorkItemRequest } from '@polyforge/pf-core/aihub';
import type { api } from '@polyforge/pf-core/contract';
import { at as crashAt } from '@polyforge/pf-core/crashpoint';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import { renderTemplate, type Schedule, type ScheduleAction } from '@polyforge/pf-core/workflow';

/** A run's outcome. */
export const RunSkipped = 'skipped';
export const RunFired = 'fired';
export const RunLockBusy = 'lock_busy';
export const RunCheckError = 'check_error';
export const RunLimitReached = 'limit_reached';
export const RunActionError = 'action_error';

/** One run as the run log keeps it. */
export interface RunRecord {
  at: string;
  schedule: string;
  source: string;
  project: string;
  fire: string;
  result: string;
  detail: string;
  /** the rendered idempotency key (a fire that files) */
  key?: string;
  /** the work items filed now, and those an earlier run (here or on another host) had filed for the key */
  filed?: string[];
  replayed?: string[];
  ms: number;
}

/** The lease kind of a schedule's run lock and how often a run renews it (the AIHub keeps it 120 s). */
export const ScheduleLeaseKind = 'schedule';
export const LockRenewEveryMs = 30_000;
/** The bytes of a check's stdout read; more is a check error. */
export const MaxCheckOutputBytes = 1 << 20;

/** The AIHub calls a run makes (the Cell's machine-signed client). */
export interface RunHub {
  acquireLease(kind: string, req: api.LeaseAcquire): Promise<api.LeaseGrant>;
  renewLease(kind: string, req: api.LeaseRenew): Promise<api.LeaseGrant>;
  releaseLease(kind: string, req: api.LeaseRelease): Promise<api.LeaseGrant>;
  createWorkItemIdempotent(req: CreateWorkItemRequest): Promise<{ workItem: api.WorkItem; created: boolean }>;
  addComment(id: string, req: api.AddCommentRequest): Promise<unknown>;
  sendMessage(req: api.SendMessage): Promise<unknown>;
  listWorkItemsFilteredRaw(f: { project?: string; status?: string; limit?: number; source?: string }): Promise<Buffer | null>;
}

/** What one run reads besides the schedule. */
export interface RunInput {
  schedule: Schedule;
  source: string;
  /** '' for a global schedule */
  project: string;
  /** the directory the check runs in (the project's workspace, else the data dir) */
  cwd: string;
  /** the fire slot */
  fire: Date;
  /** the runs of this schedule and project that fired today (UTC), from the run log */
  firedToday: number;
  /** the station's environment: the check inherits only an allowlist of it */
  env: Readonly<Record<string, string | undefined>>;
  hub: RunHub;
  submit(wi: string): Promise<void>;
  log(line: string): void;
  now(): number;
}

/** The variables a check inherits from the station (no AIHub key, no step or task token). */
export const CheckEnvAllowlist: readonly string[] = ['PATH', 'HOME', 'LANG', 'LC_ALL', 'TMPDIR', 'USER', 'TZ'];

function reason(err: unknown): string {
  const pe = asPfError(err);
  if (pe === null || pe.extra === undefined) return '';
  try {
    const v = JSON.parse(pe.extra.text) as Record<string, unknown>;
    return typeof v.reason === 'string' ? v.reason : '';
  } catch {
    return '';
  }
}

function extraOf(err: unknown, key: string): string {
  const pe = asPfError(err);
  if (pe === null || pe.extra === undefined) return '';
  try {
    const v = (JSON.parse(pe.extra.text) as Record<string, unknown>)[key];
    return typeof v === 'string' ? v : '';
  } catch {
    return '';
  }
}

/** checkCommand: the check's command line, a leading scripts/<file> made the schedule's own absolute path. */
export function checkCommand(s: Schedule): string {
  const m = /^(scripts\/[A-Za-z0-9][A-Za-z0-9._-]{0,63})(\s|$)/.exec(s.checkRun);
  if (m === null) return s.checkRun;
  return `'${join(s.dir, m[1]!).replace(/'/g, `'\\''`)}'` + s.checkRun.slice(m[1]!.length);
}

/** The check's answer: its exit code (null: killed by its timeout), its stdout and the tail of its stderr. */
interface CheckAnswer {
  code: number | null;
  stdout: string;
  stderr: string;
  overflow: boolean;
}

/** runCheck: the command under /bin/sh in its own process group, killed whole past the timeout. */
export function runCheck(cmd: string, cwd: string, env: Record<string, string>, timeoutMs: number): Promise<CheckAnswer> {
  return new Promise((resolve) => {
    const p = spawn('/bin/sh', ['-c', cmd], { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    let outBytes = 0;
    let overflow = false;
    let err = '';
    let timedOut = false;
    const kill = (): void => {
      try {
        if (p.pid !== undefined) process.kill(-p.pid, 'SIGKILL');
      } catch {
        // the group already ended
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutMs);
    p.stdout.on('data', (c: Buffer) => {
      if (outBytes + c.length > MaxCheckOutputBytes) {
        overflow = true;
        kill();
        return;
      }
      out.push(c);
      outBytes += c.length;
    });
    p.stderr.on('data', (c: Buffer) => {
      err = (err + c.toString('utf8')).slice(-2000);
    });
    p.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, stdout: '', stderr: e.message, overflow: false });
    });
    p.on('close', (code) => {
      clearTimeout(timer);
      // the group's other members end with their leader's run
      kill();
      resolve({ code: timedOut ? null : code, stdout: Buffer.concat(out).toString('utf8'), stderr: err, overflow });
    });
  });
}

/** One action rendered: every template resolved, nothing sent yet. */
type Rendered =
  | { verb: 'file'; req: CreateWorkItemRequest }
  | { verb: 'submit'; wi: string }
  | { verb: 'comment'; wi: string; body: string }
  | { verb: 'msg'; to: string; body: string };

const FiledMarker = '\u0000filed\u0000';

/** render: the actions with the context's values; a file's {{filed}} in a later action stays a marker until it exists. */
function renderActions(s: Schedule, ctx: Record<string, unknown>, project: string, key: string): Rendered[] {
  const r = (t: string): string => renderTemplate(t, { ...ctx, filed: FiledMarker });
  let files = 0;
  return s.actions.map((a: ScheduleAction): Rendered => {
    switch (a.verb) {
      case 'file': {
        const req: CreateWorkItemRequest = {
          project, goal: r(a.goal), priority: a.priority, labels: a.labels.length > 0 ? a.labels : null,
          idempotency_key: files === 0 ? key : `${key}#${files}`,
        };
        if (a.content !== '') req.content = r(a.content);
        if (a.bundle !== '') req.bundle_name = a.bundle;
        // TODO(#346): ready files through the create's status (T2, a schedule's stamp only) and every relation kind (provenance-ok: a marker the merge removes)
        // through `relations`; until the state model lands a blocks relation rides `after` and the others wait
        const blocks = a.relations.filter((x) => x.kind === 'blocks').map((x) => r(x.from));
        if (blocks.length > 0) req.after = blocks;
        files++;
        return { verb: 'file', req };
      }
      case 'submit':
        return { verb: 'submit', wi: r(a.wi) };
      case 'comment':
        return { verb: 'comment', wi: r(a.wi), body: r(a.body) };
      case 'msg':
        return { verb: 'msg', to: r(a.to), body: r(a.body) };
    }
  });
}

/**
 * openFiled: how many work items the schedule filed in the project are still open, or null when this AIHub cannot
 * tell (its answer carries no source: the bound is then not applied, and the log says so once per run).
 */
async function openFiled(hub: RunHub, project: string, name: string): Promise<number | null> {
  // TODO(#346): the source filter and the open status set are the state model's (provenance-ok: a marker the merge removes)
  const raw = await hub.listWorkItemsFilteredRaw({ project, source: `schedule:${name}`, limit: 1000 });
  const doc = raw === null ? null : (JSON.parse(raw.toString('utf8')) as { items?: Record<string, unknown>[] } | Record<string, unknown>[]);
  const items = Array.isArray(doc) ? doc : (doc?.items ?? []);
  if (items.some((it) => !Object.hasOwn(it, 'source'))) return null;
  const done = new Set(['done', 'canceled', 'failed', 'wrapped']);
  return items.filter((it) => it.source === `schedule:${name}` && !done.has(String(it.status))).length;
}

/** runOnce: the whole run; never rejects (a failure is the record's result and detail). */
export async function runOnce(input: RunInput): Promise<RunRecord> {
  const t0 = input.now();
  const s = input.schedule;
  const rec: RunRecord = {
    at: new Date(t0).toISOString(), schedule: s.name, source: input.source, project: input.project,
    fire: input.fire.toISOString(), result: RunSkipped, detail: '', ms: 0,
  };
  const done = (result: string, detail: string): RunRecord => {
    rec.result = result;
    rec.detail = detail;
    rec.ms = input.now() - t0;
    return rec;
  };
  if (input.firedToday >= s.perDay) return done(RunLimitReached, `fired ${input.firedToday} time(s) today (UTC): per_day is ${s.perDay}`);
  let lock: { rid: string; token: string } | null = null;
  let renew: ReturnType<typeof setInterval> | null = null;
  try {
    if (s.lock) {
      if (input.project === '') return done(RunCheckError, 'a global schedule takes no lock (its lock is a project\'s)');
      const rid = 'sch_' + randomBytes(8).toString('hex');
      try {
        const g = await input.hub.acquireLease(ScheduleLeaseKind, { key: s.name, request_id: rid, work_item: '', project: input.project });
        lock = { rid, token: g.token ?? '' };
      } catch (err) {
        if (reason(err) === 'LEASE_HELD') return done(RunLockBusy, `the lock is held by machine ${extraOf(err, 'machine_id') || '?'} until ${extraOf(err, 'expires_at') || '?'}`);
        return done(RunCheckError, `the lock could not be taken: ${errorText(err)}`);
      }
      const held = lock;
      renew = setInterval(() => {
        void input.hub.renewLease(ScheduleLeaseKind, { key: s.name, request_id: held.rid, work_item: '', project: input.project, token: held.token })
          .catch((err) => input.log(`daemon: schedule ${s.name} (${input.project}): lock renewal failed: ${errorText(err)}`));
      }, LockRenewEveryMs);
    }
    const env: Record<string, string> = {};
    for (const k of CheckEnvAllowlist) {
      const v = input.env[k];
      if (v !== undefined) env[k] = v;
    }
    env.PF_SCHEDULE = s.name;
    env.PF_SCHEDULE_PROJECT = input.project;
    env.PF_SCHEDULE_FIRE = rec.fire;
    for (const [k, v] of Object.entries(s.params)) env['PF_PARAM_' + k.toUpperCase()] = v;
    const ans = await runCheck(checkCommand(s), input.cwd, env, s.checkTimeoutMs);
    if (ans.code === null) return done(RunCheckError, `the check ran past its ${s.checkTimeoutMs / 1000}s and was killed`);
    if (ans.overflow) return done(RunCheckError, `the check wrote more than ${MaxCheckOutputBytes} bytes`);
    if (ans.code === 1) return done(RunSkipped, 'the check found nothing to do');
    if (ans.code !== 0) return done(RunCheckError, `the check exited ${ans.code}${ans.stderr.trim() !== '' ? ': ' + ans.stderr.trim().split('\n').pop() : ''}`);
    let check: unknown;
    try {
      check = JSON.parse(ans.stdout);
    } catch {
      check = undefined;
    }
    if (check === null || typeof check !== 'object' || Array.isArray(check)) return done(RunCheckError, 'the check exited 0 without one JSON object on stdout');
    const ctx = { check, params: s.params, project: input.project, schedule: s.name, fire: rec.fire };
    let key = '';
    let actions: Rendered[];
    try {
      if (s.idempotencyKey !== '') key = `schedule:${s.name}:${renderTemplate(s.idempotencyKey, ctx)}`;
      actions = renderActions(s, ctx, input.project, key);
    } catch (err) {
      return done(RunCheckError, `the check's answer does not fill the actions: ${errorText(err)}`);
    }
    if (key !== '') rec.key = key;
    const files = actions.filter((a) => a.verb === 'file').length;
    if (files > s.perRun) return done(RunLimitReached, `the run would file ${files} work items: per_run is ${s.perRun}`);
    if (files > 0 && s.open > 0) {
      const open = await openFiled(input.hub, input.project, s.name).catch(() => null);
      if (open === null) input.log(`daemon: schedule ${s.name} (${input.project}): this AIHub does not tell a work item's source, so the open bound (${s.open}) is not applied`);
      else if (open >= s.open) return done(RunLimitReached, `${open} work item(s) it filed are still open: open is ${s.open}`);
    }
    rec.filed = [];
    rec.replayed = [];
    let filed = '';
    try {
      for (const a of actions) {
        const fill = (t: string): string => t.split(FiledMarker).join(filed);
        switch (a.verb) {
          case 'file': {
            // TODO(#346): the station's machine-signed source stamp, schedule:<name> (provenance-ok: a marker the merge removes)
            const r = await input.hub.createWorkItemIdempotent({ ...a.req, goal: fill(a.req.goal ?? ''), ...(a.req.content ? { content: fill(a.req.content) } : {}) });
            filed = r.workItem.slug || r.workItem.id;
            (r.created ? rec.filed : rec.replayed).push(filed);
            crashAt('schedule.filed');
            break;
          }
          case 'submit':
            await input.submit(fill(a.wi));
            break;
          case 'comment':
            await input.hub.addComment(fill(a.wi), { body: fill(a.body) } as api.AddCommentRequest);
            break;
          case 'msg': {
            const to = fill(a.to);
            await input.hub.sendMessage(to.startsWith('cnv_') ? { conversation_id: to, text: fill(a.body) } : { to, text: fill(a.body) });
            break;
          }
        }
      }
    } catch (err) {
      return done(RunActionError, `an action failed: ${errorText(err)}`);
    }
    const what = [rec.filed.length > 0 ? `filed ${rec.filed.join(', ')}` : '', rec.replayed.length > 0 ? `already filed ${rec.replayed.join(', ')}` : ''].filter((x) => x !== '');
    return done(RunFired, what.length > 0 ? what.join('; ') : `${actions.length} action(s) done`);
  } finally {
    if (renew !== null) clearInterval(renew);
    if (lock !== null) {
      await input.hub.releaseLease(ScheduleLeaseKind, { key: s.name, request_id: lock.rid, work_item: '', project: input.project, token: lock.token })
        .catch((err) => input.log(`daemon: schedule ${s.name} (${input.project}): lock release failed (it lapses by itself): ${errorText(err)}`));
    }
  }
}
