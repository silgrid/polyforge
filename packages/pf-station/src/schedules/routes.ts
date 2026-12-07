// routes.ts — the Cell's schedule routes behind `pf ops schedules`: GET /ops/schedules (the catalog with each
// schedule's state and last run), POST /ops/schedules/enable|disable (this host's confirmation of a schedule's exact
// content, or a built-in one switched back on or off) and POST /ops/schedules/run (one run now, answered with its
// record).
//
// Reach: the user face only — the POST rows are refused to a step or task token by the guard (DAEMON-403) before
// these handlers, and the GET row refuses one here: an agent neither drives nor reads this host's schedules.

import { ERROR_CODES, go, marshal, type GoType } from '@polyforge/pf-core/contract';
import { confirmSchedule, disableSchedule, enableBuiltin } from '@polyforge/pf-core/workflow';
import { decodeBody } from '../jobs/body.ts';
import { answerError, answerErrorOf, answerJSON, type Route, type RouteHandler, type RouteRequest } from '../routes/index.ts';
import type { RunRecord } from './runner.ts';
import { SourceBuiltin, SourceInstalled, StateActive, type ScheduleEntry, type Scheduler } from './scheduler.ts';

/** The built-in schedule whose switch is `pf ops auto`, not enable/disable. */
export const PullReady = 'pull-ready';

export interface ScheduleRow {
  name: string;
  source: string;
  project: string;
  state: string;
  version: number;
  hash: string;
  trigger: string;
  lock: boolean;
  builtin: string;
  errors: string[];
  last: RunRecord | null;
}

const RunRecordT: GoType<RunRecord> = go.struct<RunRecord>('daemon.scheduleRun', () => [
  go.field('at', go.string), go.field('schedule', go.string), go.field('source', go.string), go.field('project', go.string),
  go.field('fire', go.string), go.field('result', go.string), go.field('detail', go.string), go.field('key', go.string, 'omitempty'),
  go.field('filed', go.slice(go.string), 'omitempty'), go.field('replayed', go.slice(go.string), 'omitempty'), go.field('ms', go.int),
]);

export const ScheduleRowT: GoType<ScheduleRow> = go.struct<ScheduleRow>('daemon.scheduleRow', () => [
  go.field('name', go.string), go.field('source', go.string), go.field('project', go.string), go.field('state', go.string),
  go.field('version', go.int, 'omitempty'), go.field('hash', go.string), go.field('trigger', go.string), go.field('lock', go.bool),
  go.field('builtin', go.string, 'omitempty'), go.field('errors', go.slice(go.string), 'omitempty'), go.field('last', go.ptr(RunRecordT)),
]);

export const ScheduleListT = go.struct<{ schedules: ScheduleRow[] }>('daemon.scheduleList', () => [go.field('schedules', go.slice(ScheduleRowT))]);
export const ScheduleRunAnswerT = go.struct<{ run: RunRecord | null; detail: string }>('daemon.scheduleRunAnswer', () => [
  go.field('run', go.ptr(RunRecordT)), go.field('detail', go.string),
]);

const NameBody: GoType<{ name?: string; project?: string }> = go.struct('', () => [go.field('name', go.string), go.field('project', go.string)]);

export function rowOf(e: ScheduleEntry, last: RunRecord | null): ScheduleRow {
  const s = e.schedule;
  return {
    name: e.name, source: e.source, project: e.project, state: e.state, version: e.version, hash: e.hash,
    trigger: s === null ? '' : s.cron !== '' ? `cron ${s.cron} (UTC)` : `every ${s.everyMs / 1000}s`,
    lock: s?.lock ?? false, builtin: s?.builtin ?? '', errors: e.errors.map((x) => `${x.code} ${x.path}: ${x.message}`), last,
  };
}

/** What the routes reach of the routed Cell. */
export interface ScheduleRoutesDeps {
  scheduler(cell: unknown): Scheduler;
  dataDir(cell: unknown): string;
}

function agentRefused(req: RouteRequest): string {
  return req.identity.kind === 'user' ? '' : `${req.method} ${req.path} refused: an agent neither reads nor drives this host's schedules; only a human session may`;
}

function pick(sch: Scheduler, name: string, project: string): ScheduleEntry[] {
  return sch.entries().filter((e) => e.name === name && (project === '' || e.project === project || e.project === ''));
}

function list(sch: Scheduler, entries: readonly ScheduleEntry[]): string {
  return marshal(ScheduleListT, { schedules: entries.map((e) => rowOf(e, sch.lastRun(e.key))) });
}

function listRoute(deps: ScheduleRoutesDeps): RouteHandler {
  return async (req) => {
    const why = agentRefused(req);
    if (why !== '') return answerError(ERROR_CODES.ErrDaemonForbidden, why);
    const sch = deps.scheduler(req.cell);
    await sch.refresh();
    return answerJSON(200, list(sch, sch.entries()));
  };
}

function switchRoute(deps: ScheduleRoutesDeps, on: boolean): RouteHandler {
  return async (req) => {
    try {
      const body = decodeBody(NameBody, req.body);
      const name = body.name ?? '';
      const sch = deps.scheduler(req.cell);
      await sch.refresh();
      const found = pick(sch, name, body.project ?? '');
      if (found.length === 0) return answerError(ERROR_CODES.ErrDaemonNotFound, `no schedule ${JSON.stringify(name)} on this host (pf ops schedules lists them)`);
      if (found[0]!.source === SourceBuiltin && name === PullReady) {
        return answerError(ERROR_CODES.ErrDaemonBadInput, `${PullReady} is switched with pf ops auto ${on ? 'on' : 'off'}`);
      }
      const dataDir = deps.dataDir(req.cell);
      const e = found[0]!;
      if (e.source === SourceBuiltin) {
        if (on) await enableBuiltin(dataDir, name);
        else await disableSchedule(dataDir, name, true);
      } else if (on) {
        if (e.schedule === null) return answerError(ERROR_CODES.ErrDaemonConflict, `${name} does not load (${e.errors.map((x) => x.code).join(', ')}): fix it, then confirm it`);
        const hashes = new Set(found.map((x) => x.hash));
        if (hashes.size > 1) return answerError(ERROR_CODES.ErrDaemonConflict, `${name} has more than one content on this host (a workspace's and an installed one): name the project`);
        await confirmSchedule(dataDir, { hash: e.hash, name, source: e.source === SourceInstalled ? `${name}@v${e.version}` : `workspace:${e.dir}` });
      } else {
        await disableSchedule(dataDir, name, false);
      }
      await sch.refresh();
      return answerJSON(200, list(sch, pick(sch, name, body.project ?? '')));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

function runRoute(deps: ScheduleRoutesDeps): RouteHandler {
  return async (req) => {
    try {
      const body = decodeBody(NameBody, req.body);
      const sch = deps.scheduler(req.cell);
      await sch.refresh();
      const found = pick(sch, body.name ?? '', body.project ?? '');
      if (found.length === 0) return answerError(ERROR_CODES.ErrDaemonNotFound, `no schedule ${JSON.stringify(body.name ?? '')} on this host (pf ops schedules lists them)`);
      if (found.length > 1) return answerError(ERROR_CODES.ErrDaemonBadInput, `${body.name} applies to several projects here (${found.map((e) => e.project).join(', ')}): name one with --project`);
      const e = found[0]!;
      if (e.state !== StateActive) return answerError(ERROR_CODES.ErrDaemonConflict, `${e.name} is ${e.state} on this host: ${e.state === 'unconfirmed' ? 'confirm it first (pf ops schedules enable)' : 'it does not run'}`);
      const rec = await sch.fire(e, new Date());
      if (rec === null && e.schedule?.builtin === '') return answerError(ERROR_CODES.ErrDaemonConflict, `${e.name} is running already`);
      return answerJSON(200, marshal(ScheduleRunAnswerT, { run: rec, detail: rec === null ? `the built-in handler ${e.schedule?.builtin} ran` : '' }));
    } catch (err) {
      return answerErrorOf(err);
    }
  };
}

export const SCHEDULE_ROUTES: readonly Route<ScheduleRoutesDeps>[] = Object.freeze([
  { scope: 'cell', method: 'GET', path: '/ops/schedules', handler: listRoute },
  { scope: 'cell', method: 'POST', path: '/ops/schedules/enable', handler: (d: ScheduleRoutesDeps) => switchRoute(d, true) },
  { scope: 'cell', method: 'POST', path: '/ops/schedules/disable', handler: (d: ScheduleRoutesDeps) => switchRoute(d, false) },
  { scope: 'cell', method: 'POST', path: '/ops/schedules/run', handler: runRoute },
]);
