// analysis_redo.ts — the owner's explicit re-scheduling of a ticket's pre-submit analysis (polyforge#286 dev.29 E7;
// Go: internal/polyforge/daemon/analysis_redo.go, polyforge#233). `pf file analysis redo <id>` asks THIS station to
// run the same analysis prompt `pf file create` schedules. The old section is copied verbatim into the ticket's
// `## 历次分析` area and the active section gains the pending redo marker in ONE content CAS; a persisted redo
// request carries the round to dispatch (and across a restart). The narrow write path then replaces the section as
// for a create-time analysis, so the task's first write turns the pending request id into its own task id.
//
// Eligibility (owner rulings Q2=A, Q5=A): a queued or blocked execution ticket on a lane that requires acceptance,
// with no local execution job, no running analysis task and no pending analysis request. Every refusal leaves the
// ticket byte-identical. Across machines the round is registered at the AIHub (rounds.ts) before the request is
// persisted or the ticket touched: a ticket another machine is analyzing is refused naming that machine and round, and
// the marker's CAS carries the round as its fence.
//
// Locking: Go's drainGate covered the in-memory eligibility re-check and the registration only (never the hub reads,
// the queue write or the PATCH). On one event loop that is the synchronous run between two awaits: the eligibility
// check and beginRedoPrepare below run with no await between them, so the auto-pull wave's own check (redoBlocks,
// synchronous) either sees the registration or ran before it.
//
// W72: a redo that arrives while the station stops is registered, persisted and stamped as usual and answered queued
// (the walk spawns nothing then; the restarted station replays it). Once the face closed it is refused DAEMON-410.

import { randomBytes } from 'node:crypto';
import { ERROR_CODES, formatTime, go, type GoType, type api, wistatus } from '../../../contract/index.ts';
import { asPfError } from '@polyforge/kernel';
import { requiresAcceptance } from '@polyforge/pf-core/workflow';
import { AnalysisRedoPrefix, analysisRedoRequestID, dropPlanReviewSection, prepareAnalysisRedo } from '../index.ts';
import { analysisUnconfirmed } from '../../../contract/index.ts';
import * as gostd from '@polyforge/pf-core/gostd';
import { terminal } from '../../../session/src/task/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, answerErrorOf, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import { answerState, contentOf } from './analysis_queue.ts';
import { decodeBody } from '../../../pf-station/src/jobs/body.ts';
import type { AnalysisFace } from './face.ts';
import { ModeReplan, ModeUpdate, StatusDraft, preparedByAnalysis, suggestsLane } from './prep.ts';
import { newAnalysisRoundID } from './rounds.ts';

/** The statuses an analysis redo takes: an unclaimed execution ticket in preparation, or a parked one. */
const redoStatuses: readonly string[] = [...wistatus.PrepStatuses, wistatus.StatusParked];

/** Go api.DisplayName: the slug when there is one, else the id. */
export function displayName(slug: string, id: string): string {
  return slug !== '' ? slug : id;
}

/** Go newAnalysisRedoRequestID: one redo round's id (`redo_` + 16 hex: distinguishable from a task id in the marker). */
export function newAnalysisRedoRequestID(): string {
  return AnalysisRedoPrefix + randomBytes(8).toString('hex');
}

/** Go runningAnalysisTask: the id of a non-terminal analysis task this Cell holds for wi ("" = none). */
export async function runningAnalysisTask(face: AnalysisFace, wi: string): Promise<string> {
  let ts;
  try {
    ts = await face.boundTasks().list();
  } catch {
    return '';
  }
  for (const t of ts) if ((t.spec.analysis_of ?? '') === wi && !terminal(t.state)) return t.id;
  return '';
}

/**
 * Go redoEntryNeeds: one redo round still stands at dispatch — the ticket is an execution ticket in preparation or parked
 * whose analysis section still carries THIS round's pending request id, unconfirmed. A confirm, a claim, a new draft
 * over the marker or a terminal status abandons the round (owner ruling Q6=A).
 */
export function redoEntryNeeds(item: api.WorkItem, requestID: string): boolean {
  if (gostd.trimSpace(item.bundle_name ?? '') === '' && !suggestsLane(item)) return false;
  if (!redoStatuses.includes(item.status)) return false;
  const content = contentOf(item);
  const { id, found } = analysisRedoRequestID(content);
  return found && id === requestID && analysisUnconfirmed(content);
}

/**
 * Go analysisRedoRefusal: why item cannot start a redo round ([code, detail]; ["", ""] = eligible). It reads only
 * in-memory station state plus the snapshot the caller read (the running task comes from the caller's lookup).
 */
export function analysisRedoRefusal(face: AnalysisFace, item: api.WorkItem, runningTaskID: string): [string, string] {
  const name = displayName(item.slug, item.id);
  const conflict = ERROR_CODES.ErrDaemonConflict;
  const bundle = item.bundle_name ?? '';
  if (gostd.trimSpace(bundle) === '' && !suggestsLane(item)) {
    return [conflict, 'analysis redo: ' + name + ' is not an execution ticket (it carries no bundle, and its lane is not left to the analysis) — only an execution ticket in preparation or parked can have its analysis redone'];
  }
  if (!redoStatuses.includes(item.status)) {
    return [conflict, 'analysis redo: ' + name + ' is ' + item.status + ' — only a ticket in preparation (draft, needs_owner, ready) or parked can have its analysis redone; a running, paused, wrapping or terminal ticket is refused'];
  }
  if (!preparedByAnalysis(face, item)) {
    return [conflict, 'analysis redo: ' + name + "'s lane does not require a pre-submit analysis — there is nothing to redo"];
  }
  if (face.ports.jobHeld(item.id)) {
    return [conflict, 'analysis redo: ' + name + ' has a local execution job pending or running — wait for it to finish or cancel it, then redo'];
  }
  if (runningTaskID !== '') {
    return [conflict, 'analysis redo: ' + name + ' already has a running analysis task ' + runningTaskID + ' — wait for it, then confirm or redo again'];
  }
  if (face.queue.has(item.id)) {
    return [conflict, 'analysis redo: ' + name + ' already has a pending analysis request — wait for it to be dispatched or confirm the ticket'];
  }
  if (face.redoPreparing(item.id, '')) {
    return [conflict, 'analysis redo: ' + name + ' already has a redo request being prepared — wait for it'];
  }
  return ['', ''];
}

/**
 * Go analysisRedoBlocks: whether a local auto-pull must leave wi alone now — a redo request waits or is being
 * prepared, or the snapshot predates the redo's own CAS (a fresh snapshot's newer updated_at lets the ticket's own
 * unconfirmed marker decide).
 */
export function analysisRedoBlocks(face: AnalysisFace, wi: string, snapshotStamp: string): boolean {
  if (face.queue.has(wi)) return true;
  if (face.redoPreparingMap.has(wi)) return true;
  const stale = face.redoStale.get(wi);
  if (stale === undefined) return false;
  return snapshotStamp === '' || snapshotStamp === stale;
}

const RedoRequest: GoType<{ work_item_id?: string; project?: string; mode?: string }> = go.struct('', () => [
  go.field('work_item_id', go.string),
  go.field('project', go.string),
  go.field('mode', go.string),
]);

/** Go time.Now().UTC().Format(time.RFC3339): seconds, no fraction. */
function rfc3339(d: Date): string {
  return d.toISOString().replace(/\.\d+Z$/, 'Z');
}

/**
 * Go analysisRedoRoute: POST /analysis/redo {work_item_id, project}. The round is registered in memory, then at the
 * AIHub, then persisted, all BEFORE the ticket CAS: a refusal or a persist failure changes nothing, a CAS failure drops
 * the request and releases the round again.
 */
export async function analysisRedoRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const body = decodeBody(RedoRequest, req.body);
  const wi = body.work_item_id ?? '';
  if (gostd.trimSpace(wi) === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'analysis redo: work_item_id is required');
  const mode = body.mode ?? '';
  if (mode === ModeUpdate) return analysisUpdateRoute(face, wi);
  if (mode !== '' && mode !== ModeReplan) return answerError(ERROR_CODES.ErrDaemonBadInput, 'analysis redo: unknown mode ' + gostd.goQuote(mode) + ' (expected none, update or replan)');
  return startRedo(face, wi, mode);
}

/**
 * One redo round of wi: the old section archived, the marker stamped (a ready or waiting ticket back to draft in the
 * same write), the request persisted and dispatched. mode replan tells the task that a run went back to draft and
 * its branch is input to the new plan.
 */
export async function startRedo(face: AnalysisFace, wi: string, mode = ''): Promise<EngineResponse> {
  const item: api.WorkItem = await face.ports.hub.getWorkItem(wi);
  const running = await runningAnalysisTask(face, item.id);
  // Go's drainGate section: the re-check and the registration, no await between them
  const [code, detail] = analysisRedoRefusal(face, item, running);
  if (code !== '') return answerError(code, detail);
  const requestID = newAnalysisRedoRequestID();
  face.beginRedoPrepare(item.id, requestID);
  let kept = false;
  try {
    try {
      await face.rounds.register(item.id, requestID);
    } catch (err) {
      const ae = asPfError(err);
      return answerError(ae?.code ?? ERROR_CODES.ErrDaemonConflict, 'analysis redo: ' + displayName(item.slug, item.id) + ': ' + (ae?.detail ?? (err as Error).message));
    }
    const entry = { work_item_id: item.id, project: item.project, enqueued_at: formatTime(face.now()), retries: 0, redo_request_id: requestID, ...(mode !== '' ? { mode } : {}) };
    let added: boolean;
    try {
      added = await face.queue.addRedo(entry);
    } catch (err) {
      return answerError(ERROR_CODES.ErrDaemonInternal, 'analysis redo: persist the request before touching the ticket: ' + (err as Error).message);
    }
    if (!added) {
      return answerError(ERROR_CODES.ErrDaemonConflict, 'analysis redo: ' + displayName(item.slug, item.id) + ' already has a pending analysis request — wait for it to be dispatched');
    }
    let marked: string;
    try {
      marked = dropPlanReviewSection(prepareAnalysisRedo(contentOf(item), requestID, rfc3339(face.now())));
    } catch (err) {
      await face.queue.dropRequest(item.id, requestID);
      return answerError(ERROR_CODES.ErrDaemonConflict, 'analysis redo: ' + (err as Error).message);
    }
    try {
      // a ready or waiting ticket goes back to draft with the marker: the redone analysis is decided afresh
      const back = item.status === wistatus.StatusReady || item.status === wistatus.StatusNeedsOwner;
      await face.ports.hub.do('PATCH', '/api/v1/work-items/' + item.id, {
        content: marked,
        expected_updated_at: item.updated_at,
        lease_fence: face.rounds.fence(item.id),
        ...(back ? { transition: { from: item.status, to: wistatus.StatusDraft, note: 'analysis redo' } } : {}),
      });
    } catch (err) {
      await face.queue.dropRequest(item.id, requestID);
      return answerErrorOf(err);
    }
    face.recordRedoStamp(item.id, item.updated_at);
    kept = true;
  } finally {
    face.clearRedoPrepare(item.id, requestID);
    if (!kept) await face.rounds.release(item.id, requestID);
  }
  await face.dispatchNow();
  const tk = await runningAnalysisTask(face, item.id);
  if (tk !== '') return answerState({ state: 'scheduled', task_id: tk, request_id: requestID });
  if (face.queue.has(item.id)) return answerState({ state: 'queued', request_id: requestID });
  return answerState({ state: 'failed', request_id: requestID, detail: 'the redo request vanished before dispatch' });
}

/**
 * The update round after a person answered (POST /analysis/redo with mode update): the ticket is back in draft with
 * the answers in `## 已定`, its section still carries the analysis marker, and one task updates the draft in place —
 * nothing is archived. Refused like a redo when a job, a running task or a pending request holds the ticket.
 */
export async function analysisUpdateRoute(face: AnalysisFace, wi: string): Promise<EngineResponse> {
  const item: api.WorkItem = await face.ports.hub.getWorkItem(wi);
  const name = displayName(item.slug, item.id);
  const conflict = ERROR_CODES.ErrDaemonConflict;
  // an answered ticket is back in draft; the update round serves no other
  if (item.status !== StatusDraft) return answerError(conflict, 'analysis update: ' + name + ' is ' + item.status + ' — only a ticket back in draft after its answers is updated');
  if (!preparedByAnalysis(face, item)) {
    return answerError(conflict, 'analysis update: ' + name + ' is no execution ticket on a lane that requires an analysis');
  }
  if (!analysisUnconfirmed(contentOf(item))) return answerError(conflict, 'analysis update: ' + name + "'s analysis carries no analysis marker — redo it instead (pf file analysis redo)");
  if (face.ports.jobHeld(item.id)) return answerError(conflict, 'analysis update: ' + name + ' has a local execution job pending or running');
  const running = await runningAnalysisTask(face, item.id);
  if (running !== '') return answerError(conflict, 'analysis update: ' + name + ' already has a running analysis task ' + running);
  if (face.queue.has(item.id) || face.redoPreparing(item.id, '')) return answerError(conflict, 'analysis update: ' + name + ' already has a pending analysis request');
  const requestID = newAnalysisRoundID();
  try {
    await face.rounds.register(item.id, requestID);
  } catch (err) {
    const ae = asPfError(err);
    return answerError(ae?.code ?? conflict, 'analysis update: ' + name + ': ' + (ae?.detail ?? (err as Error).message));
  }
  try {
    await face.continueRound(item.id, item.project, ModeUpdate, 0);
  } catch (err) {
    await face.rounds.release(item.id, requestID);
    return answerErrorOf(err);
  }
  const tk = await runningAnalysisTask(face, item.id);
  if (tk !== '') return answerState({ state: 'scheduled', task_id: tk, request_id: requestID });
  if (face.queue.has(item.id)) return answerState({ state: 'queued', request_id: requestID });
  await face.rounds.release(item.id, requestID);
  return answerState({ state: 'failed', request_id: requestID, detail: 'the update request vanished before dispatch' });
}
