// analysis_write.ts — the narrow write path, the ONE write a task agent may make (polyforge#286 dev.29 E7; Go:
// internal/polyforge/daemon/analysis_write.go, polyforge#72 u8 — AC3/AC4). POST /task/analysis-write takes the
// running analysis task's CURRENT DRAFT and replaces its ticket's `## 分析` section with it (ruling 1/10: the task
// writes as it analyzes, a stop keeps what is written). The binding: the caller's task token names the task
// (claims.step = the task id, kind task — Go's PF_TASK_ID process-tree read is gone with the token), the task is
// running on THIS Cell, and its record names the ticket (spec.analysis_of) — the request never names a ticket, so a
// task cannot write another one or another section; a token whose claims.wi names another work item than the
// record's is refused too. A section someone else already wrote (no auto-analysis marker) is refused with the
// ticket untouched (AC4); the write carries the AIHub content CAS and retries a stale version, re-reading and
// re-replacing only its section, so an owner edit elsewhere survives. The unconfirmed marker (ruling 9) rides the
// head of every write; the write never moves the ticket's status — the station decides it once the task has ended
// (prep.ts), so nobody confirms a half-written analysis. Every write carries the
// ticket's analysis round as its fence (rounds.ts): a round that lapsed or another machine took over is refused here
// or at the AIHub, the ticket unchanged, and never retried.
//
// Reach: a task token only. The guard (E0) refuses a step token (step wording) before this handler; the handler
// refuses the user face and every task that is not a running analysis task of this Cell (DAEMON-403).

import * as gostd from '@polyforge/pf-core/gostd';
import { ERROR_CODES, go, type GoType, type api } from '../../../contract/index.ts';
import { PfError, asPfError } from '@polyforge/kernel';
import { planReviewMarker, replaceAnalysisSection, replacePlanReviewSection, sectionEndingLine } from '../index.ts';
import { analysisUnconfirmed, autoAnalysisMarker, hasAnalysis } from '../../../contract/index.ts';
import { ModePlanReview } from './prep.ts';
import { StateRunning, type Task } from '../../../session/src/task/index.ts';
import type { EngineResponse } from '../../../../apps/pf/src/kernel/index.ts';
import { answerError, type RouteRequest } from '../../../../apps/station/src/routes/index.ts';
import { answerState, contentOf } from './analysis_queue.ts';
import { decodeBody } from '../../../pf-station/src/jobs/body.ts';
import type { AnalysisFace } from './face.ts';
import { roundGoneError, roundLost } from './rounds.ts';

/** Go analysisWriteAttempts: the CAS retry bound (a third refusal is answered; the task retries on its next draft). */
export const analysisWriteAttempts = 3;

const WriteRequest: GoType<{ content?: string }> = go.struct('', () => [go.field('content', go.string)]);

/** Go taskAnalysisWriteRoute. */
export async function taskAnalysisWriteRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const id = req.identity;
  if (id.kind !== 'task') {
    return answerError(ERROR_CODES.ErrDaemonForbidden, 'POST /task/analysis-write serves task agents only — the caller is no task process of this daemon');
  }
  const taskID = id.claims.step;
  const refused = (): EngineResponse =>
    answerError(ERROR_CODES.ErrDaemonForbidden, 'task ' + taskID + ' is not a running analysis task of this daemon — analysis-write serves a running analysis task, and only its own ticket');
  let tk: Task;
  try {
    tk = await face.boundTasks().show(taskID);
  } catch {
    return refused();
  }
  const wi = tk.spec.analysis_of ?? '';
  if (tk.state !== StateRunning || wi === '') return refused();
  if (id.claims.wi !== '' && id.claims.wi !== wi) return refused();
  const content = decodeBody(WriteRequest, req.body).content ?? '';
  if (gostd.trimSpace(content) === '') {
    return answerError(ERROR_CODES.ErrDaemonBadInput, "analysis-write: the draft content is required (the CLI's --content takes text, @file or -)");
  }
  const { line, found } = sectionEndingLine(content);
  if (found) {
    return answerError(
      ERROR_CODES.ErrDaemonBadInput,
      'analysis-write: the draft line ' + gostd.goQuote(line) + ' would end the `## 分析` section — use ### or deeper headings, and no line (a code-block comment included) may start with "# " or "## "; the ticket is unchanged',
    );
  }
  if ((tk.spec.analysis_mode ?? '') === ModePlanReview) await writePlanReviewSection(face, tk.id, tk.spec.analysis_round ?? 1, wi, content);
  else await writeAnalysisSection(face, tk.id, wi, content);
  return answerState({ state: 'written' });
}

/**
 * Go writeAnalysisSection: replaces wi's analysis section with the task's stamped draft. The refusal that keeps
 * someone else's section is judged on every (re-)read; a CORE-409 (content stale) answer re-reads and re-replaces
 * only the section, so concurrent edits elsewhere survive.
 */
export async function writeAnalysisSection(face: AnalysisFace, taskID: string, wi: string, draft: string): Promise<void> {
  const marker = autoAnalysisMarker(taskID);
  const fence = face.rounds.fence(wi);
  if (fence === null) throw roundGoneError(wi);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < analysisWriteAttempts; attempt++) {
    const item: api.WorkItem = await face.ports.hub.getWorkItem(wi);
    const content = contentOf(item);
    if (hasAnalysis(content) && !analysisUnconfirmed(content)) {
      throw new PfError(
        ERROR_CODES.ErrDaemonConflict,
        'the analysis section of ' + wi + " was already written by someone else (it carries no auto-analysis marker): the task's write is refused and the ticket is unchanged",
      );
    }
    const { doc } = replaceAnalysisSection(content, marker + '\n\n' + draft);
    // the ticket's state moves once, when the round's task ends and the station decides it (prep.ts)
    const body: Record<string, unknown> = { content: doc, expected_updated_at: item.updated_at };
    try {
      await face.ports.hub.do('PATCH', '/api/v1/work-items/' + item.id, { ...body, lease_fence: fence });
      return;
    } catch (err) {
      lastErr = err;
      if (roundLost(err)) {
        face.rounds.forget(wi, fence.request_id);
        throw roundGoneError(wi);
      }
      if (asPfError(err)?.code !== ERROR_CODES.ErrCoreConflict) throw err;
      // stale: another writer moved the ticket between the read and the write — re-read, re-replace, try again
    }
  }
  throw lastErr;
}

/**
 * A plan review task's write: its draft becomes the ticket's `## 方案审查` section under the review's marker, fenced
 * by the same round as the analysis it reviews; a stale ticket is re-read and only that section replaced.
 */
export async function writePlanReviewSection(face: AnalysisFace, taskID: string, round: number, wi: string, draft: string): Promise<void> {
  const fence = face.rounds.fence(wi);
  if (fence === null) throw roundGoneError(wi);
  let lastErr: unknown = null;
  for (let attempt = 0; attempt < analysisWriteAttempts; attempt++) {
    const item: api.WorkItem = await face.ports.hub.getWorkItem(wi);
    const doc = replacePlanReviewSection(contentOf(item), planReviewMarker(taskID, round) + '\n\n' + draft);
    try {
      await face.ports.hub.do('PATCH', '/api/v1/work-items/' + item.id, { content: doc, expected_updated_at: item.updated_at, lease_fence: fence });
      return;
    } catch (err) {
      lastErr = err;
      if (roundLost(err)) {
        face.rounds.forget(wi, fence.request_id);
        throw roundGoneError(wi);
      }
      if (asPfError(err)?.code !== ERROR_CODES.ErrCoreConflict) throw err;
    }
  }
  throw lastErr;
}
