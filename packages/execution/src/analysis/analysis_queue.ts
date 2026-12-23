// analysis_queue.ts — the preparation-analysis entry points: the hand-written decision, the failed answer for a
// ticket without an analysis, and redo's fixed refusal.

import { ERROR_CODES, encodeDocument, type api } from '@polyforge/contract/host';
import { PfError } from '@polyforge/kernel';
import { answerError, answerJSON, type EngineResponse, type RouteRequest } from '@polyforge/contract/host';
import { hasAnalysis, wistatus } from '../../../contract/index.ts';
import type { AnalysisFace } from './face.ts';
import { StatusDraft, applyDecision, decideTicket, preparedByAnalysis, writeReportedFacts } from './prep.ts';
import { newAnalysisRoundID } from './rounds.ts';
import { requestText, trimSpace } from '../request.ts';

const shuttingDownText = 'daemon is shutting down (DAEMON-410)';

/** A spawn the stopping station refuses (W72). */
export class ErrStopping extends PfError {
  constructor() {
    super(ERROR_CODES.ErrDaemonGone, shuttingDownText);
    this.name = 'ErrStopping';
  }
}

/** The answer of one analysis route: Go writeJSON(w, 200, map[string]any{…}) — a Go map, keys sorted. */
export function answerState(fields: Record<string, string>): EngineResponse {
  return answerJSON(200, encodeDocument(fields));
}

/** The ticket body ("" for none). */
export function contentOf(item: api.WorkItem): string {
  return item.content ?? '';
}

/** A draft whose analysis a person or a session wrote: decided as it is. */
function analyzedByHand(face: AnalysisFace, item: api.WorkItem): boolean {
  if (item.status !== StatusDraft) return false;
  return hasAnalysis(contentOf(item)) && preparedByAnalysis(face, item);
}

/** The decision over an analysis written by hand, under a round of its own; its facts are written first. */
async function decideHandWritten(face: AnalysisFace, item: api.WorkItem): Promise<EngineResponse> {
  const round = newAnalysisRoundID();
  try {
    await face.rounds.register(item.id, round);
  } catch (err) {
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  let out;
  face.deciding(item.id);
  try {
    await writeReportedFacts(face, item.id);
    out = await applyDecision(face, item.id, (t) => decideTicket(face, t));
  } catch (err) {
    face.decided(item.id);
    await face.rounds.release(item.id, round);
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  face.decided(item.id);
  await face.rounds.release(item.id, round);
  return answerState({ state: 'decided', outcome: out.kind, ...(out.kind === 'skipped' ? { detail: out.why } : {}) });
}

/**
 * POST /analysis/enqueue {work_item_id, project}: a ticket that needs no preparation answers not_needed; one whose
 * analysis a session wrote is decided; one that still needs an analysis answers failed with the reason.
 */
export async function analysisEnqueueRoute(face: AnalysisFace, req: RouteRequest): Promise<EngineResponse> {
  const body = requestText(req.body, ['work_item_id', 'project']);
  const wi = body.work_item_id ?? '';
  if (trimSpace(wi) === '') return answerError(ERROR_CODES.ErrDaemonBadInput, 'work_item_id is required');
  let item: api.WorkItem;
  try {
    item = await face.ports.hub.getWorkItem(wi);
  } catch (err) {
    return answerState({ state: 'failed', detail: (err as Error).message });
  }
  if (analyzedByHand(face, item)) return decideHandWritten(face, item);
  if (!preparedByAnalysis(face, item) || wistatus.isTerminal(item.status) || hasAnalysis(contentOf(item))) return answerState({ state: 'not_needed' });
  return answerState({ state: 'failed', detail: '没有 `## 分析`：主机不再派分析任务，请先在会话里写好分析，再运行 `pf file edit <票> --content @<文件> --bundle <当前车道>` 写入票，之后会转「等你确认」' });
}

/** POST /analysis/redo: preparation redo is retired; the refusal names the way on. */
export async function analysisRedoRoute(_face: AnalysisFace, _req: RouteRequest): Promise<EngineResponse> {
  return answerError(
    ERROR_CODES.ErrDaemonConflict,
    'analysis redo: 主机不再派分析任务，重新分析已停用；请在会话里写好 `## 分析` 后运行 `pf file edit <票> --content @<文件> --bundle <当前车道>` 写入票，之后会转「等你确认」',
  );
}

/** The answer of an analysis route the closed face stops taking (DAEMON-410). */
export function closedAnswer(path: string): EngineResponse {
  if (path === '/analysis/enqueue') return answerState({ state: 'failed', detail: shuttingDownText });
  return answerError(ERROR_CODES.ErrDaemonGone, shuttingDownText);
}
