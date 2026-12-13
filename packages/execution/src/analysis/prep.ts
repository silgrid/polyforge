// prep.ts — the station's mechanical decision once an analysis round's task has finished: the ticket goes to
// needs_owner with its question list, to an independent plan review, or to ready. The decision reads only what the
// report and the ticket say; its one write carries the content, the transition and the
// round's fence together, so a ticket never shows a decision its content does not back.
//
// Reach: no route of its own — the task manager's terminal hook runs it on the Cell's own client.

import { ERROR_CODES, wistatus, type api } from '../../../contract/index.ts';
import { asPfError, errorText } from '@polyforge/kernel';
import type { LaneHeader as Lane } from '@polyforge/contract';
import { afterDependenciesOf } from '@polyforge/contract/host';
import { analysisFactsOf } from '@polyforge/workitem';
import { TriggerApproval, TriggerConfirmPlan, TriggerPlanReview, TriggerPredecessor, TriggerReport, acceptanceProblems, confDeclared, laneFitProblems, TriggerConfirmLane, TriggerLaneConflict, analysisWaived, confirmPlanAsked, deadPredecessors, planRequired, planReviewOf } from '../index.ts';
import { type PrepReport, analysisText, confirmAnalysisSection, parsePrepReport, SuggestLaneAttr, SuggestLaneValue, type WaitingEntry } from '../../../contract/index.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoCloneDir } from '@polyforge/workspace';
import { reportTail, type TaskRecord as Task } from '@polyforge/session/service';
import type { AnalysisFace } from './face.ts';
import { roundLost } from './rounds.ts';

export const { StatusDraft, StatusNeedsOwner, StatusReady } = wistatus;

/** The analysis modes a task's spec names. */
export const ModeUpdate = 'update';
export const ModeReplan = 'replan';
export const ModePlanReview = 'plan_review';

/** Whether the work item was filed for the analysis to suggest its lane (no lane yet; attrs prep_lane suggest). */
export function suggestsLane(item: Pick<api.WorkItem, 'bundle_name' | 'attrs'>): boolean {
  return (item.bundle_name ?? '').trim() === '' && (item.attrs as Record<string, unknown> | null | undefined)?.[SuggestLaneAttr] === SuggestLaneValue;
}

/**
 * Whether a work item is prepared through an analysis: one on a lane that requires acceptance, or one filed for the
 * analysis to suggest its lane.
 */
export function preparedByAnalysis(face: AnalysisFace, item: api.WorkItem): boolean {
  const bundle = (item.bundle_name ?? '').trim();
  if (bundle === '') return suggestsLane(item);
  return face.ports.laneOf(item.project, bundle, item.lane_pin ?? null)?.acceptance !== 'none';
}

/** A plan review that has not passed by this round sends the ticket to a person. */
export const PlanReviewRounds = 2;

/** The ticket as the decision reads it: the fields the typed work item does not carry included. */
export interface PrepTicket {
  id: string;
  slug: string;
  project: string;
  status: string;
  goal: string;
  content: string;
  updated_at: string;
  bundle_name: string;
  source: string;
  waiting_for: WaitingEntry[];
  attrs: Record<string, unknown> | null;
}

/** Reads wi as the decision needs it (a raw read: the typed work item drops waiting_for and source). */
export async function readPrepTicket(face: AnalysisFace, wi: string): Promise<PrepTicket> {
  const raw = await face.ports.hub.doRaw('GET', '/api/v1/work-items/' + encodeURIComponent(wi));
  const v = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as Record<string, unknown>;
  const s = (k: string): string => (typeof v[k] === 'string' ? (v[k] as string) : '');
  return {
    id: s('id'),
    slug: s('slug') || s('id'),
    project: s('project'),
    status: s('status'),
    goal: s('goal'),
    content: s('content'),
    updated_at: s('updated_at'),
    bundle_name: s('bundle_name'),
    source: s('source') || 'human',
    waiting_for: Array.isArray(v['waiting_for']) ? (v['waiting_for'] as WaitingEntry[]) : [],
    attrs: v['attrs'] !== null && typeof v['attrs'] === 'object' ? (v['attrs'] as Record<string, unknown>) : null,
  };
}

/** Whether a maintainer approved this AI-started ticket: a transition out of needs_owner the AIHub recorded as approved. */
export async function approvedByPerson(face: AnalysisFace, wi: string): Promise<boolean> {
  const raw = await face.ports.hub.doRaw('GET', '/api/v1/work-items/' + encodeURIComponent(wi) + '?include=events');
  const v = JSON.parse(raw === null ? '{}' : raw.toString('utf8')) as { attrs?: { events?: { type?: string; payload?: unknown }[] } };
  for (const e of v.attrs?.events ?? []) {
    if (e.type !== 'status_changed') continue;
    // the AIHub records a maintainer's approval as the event's approved flag
    const p = (e.payload ?? {}) as { from?: string; approved?: boolean };
    if (p.from === StatusNeedsOwner && p.approved === true) return true;
  }
  return false;
}

/** What the decision came to. */
export type PrepOutcome =
  | { kind: 'ready' }
  | { kind: 'needs_owner'; asks: string[] }
  | { kind: 'plan_review'; round: number }
  | { kind: 'update' }
  | { kind: 'retry' }
  | { kind: 'skipped'; why: string };

/** DecideTicket: the outcome for t's ticket as it stands — pure but for the approval read. */
export async function decideTicket(face: AnalysisFace, t: PrepTicket): Promise<PrepOutcome> {
  // a person's waiver stands for the report: only the station's own readings can still ask
  const waived = analysisWaived(t.content);
  const r = parsePrepReport(waived ? '' : t.content);
  const asks: string[] = [];
  if (!waived) {
    for (const p of r.problems) asks.push(`[${TriggerReport}] ${p}`);
    for (const a of r.asks) asks.push(`[${a.trigger}] ${a.text}`);
    if (r.problems.length === 0) for (const p of acceptanceProblems(t.content, r)) asks.push(`[验收写不清] ${p}`);
  }
  for (const w of deadPredecessors(t.waiting_for)) asks.push(`[${TriggerPredecessor}] 前置票 ${w.slug} 是 ${w.status}，不会再完成：解除依赖继续、一起取消，还是改方案？`);
  if (confirmPlanAsked(t.content)) asks.push(`[${TriggerConfirmPlan}] 票里写了 confirm_plan: true：请过目分析和方案后放行`);
  if (wistatus.approvalNeeded(t.source, t.attrs) && !(await approvedByPerson(face, t.id))) asks.push(`[${TriggerApproval}] 这张票由 AI 发起，需要维护者同意立项`);
  asks.push(...laneAsks(face, t, r, waived));
  if (asks.length > 0) return { kind: 'needs_owner', asks };
  if (!waived && planRequired(r)) {
    const rev = planReviewOf(t.content);
    if (rev.verdict === 'pass') return { kind: 'ready' };
    if (r.plan === '') return { kind: 'needs_owner', asks: [`[${TriggerReport}] 规模达到方案门槛（文件 ${r.files ?? 0} 个、组件 ${r.components ?? 0} 个），报告里没有 \`### 方案\``] };
    return { kind: 'plan_review', round: rev.round + 1 };
  }
  return { kind: 'ready' };
}

/**
 * The lane questions: a bound lane the expected change does not fit, and for a work item filed for the analysis to
 * suggest its lane, the suggestion (always confirmed by a person) and whether it fits.
 */
export function laneAsks(face: AnalysisFace, t: PrepTicket, r: PrepReport, waived: boolean): string[] {
  const suggest = suggestsLane({ bundle_name: t.bundle_name, attrs: t.attrs });
  if (waived) return suggest ? [`[${TriggerConfirmLane}] 分析已豁免，没有建议车道：请选一条车道`] : [];
  if (r.problems.length > 0) return [];
  let lanes: Lane[];
  try {
    lanes = face.ports.lanesOf?.(t.project) ?? [];
  } catch {
    lanes = [];
  }
  const fits = (lane?: Lane | null) => lane?.fits ? { confPaths: lane.fits.conf_paths, paths: null, maxFiles: 0 } : null;
  const named = new Map(lanes.map((l) => [l.lane, l]));
  const conf = (repo: string, key: string): string[] | null => confPathsOf(face, t.project, repo, key);
  const out: string[] = [];
  if (lanes.length > 0 && !named.has(r.lane)) out.push(`[${TriggerReport}] 第 9 项建议的车道 ${r.lane} 不在本项目可用的车道里（${[...named.keys()].join('、')}）`);
  if (!suggest) {
    const bound = t.bundle_name !== '' ? face.ports.laneOf(t.project, t.bundle_name, null) : null;
    const probs = laneFitProblems(fits(bound), r, conf);
    if (probs.length > 0) out.push(`[${TriggerLaneConflict}] 绑定的车道 ${t.bundle_name} 不适用：${probs.join('；')}；建议改绑 ${r.lane}`);
    return out;
  }
  const probs = laneFitProblems(fits(named.get(r.lane)), r, conf);
  if (probs.length > 0) out.push(`[${TriggerLaneConflict}] 建议的车道 ${r.lane} 不适用：${probs.join('；')}`);
  out.push(`[${TriggerConfirmLane}] 建议车道 ${r.lane}${r.laneReason !== '' ? '：' + r.laneReason : ''}`);
  return out;
}

/**
 * The paths a repository of project declares under a verify-scope conf key: its clone's .polyforge/verify-scope.conf
 * in the project's workspace ([] when the conf declares none or is absent; null when the clone is not here).
 */
export function confPathsOf(face: AnalysisFace, project: string, repo: string, key: string): string[] | null {
  let dir: string;
  try {
    dir = repoCloneDir(face.ports.workspaceFor(project), repo);
  } catch {
    return null;
  }
  if (!existsSync(dir)) return null;
  try {
    return confDeclared(readFileSync(join(dir, '.polyforge', 'verify-scope.conf'), 'utf8'), key);
  } catch {
    return [];
  }
}

/** After a plan review task: pass → the ticket's decision again; otherwise another analysis round or a person. */
export function afterReview(t: PrepTicket): PrepOutcome {
  const rev = planReviewOf(t.content);
  if (rev.verdict === 'pass') return { kind: 'ready' };
  if (rev.verdict === '') return { kind: 'needs_owner', asks: [`[${TriggerReport}] 方案审查没有写出结论`] };
  if (rev.round >= PlanReviewRounds) return { kind: 'needs_owner', asks: [`[${TriggerPlanReview}] 第 ${rev.round} 轮方案审查仍是「${rev.verdict === 'revise' ? '改后通过' : '退回'}」，见 \`## 方案审查\``] };
  return { kind: 'update' };
}

/** The comment that lists the questions a needs_owner ticket waits on, and its two ways on. */
export function needsOwnerComment(t: PrepTicket, asks: string[]): string {
  return [
    `准备期判定：${t.slug} 需要人回答（${asks.length} 条）：`,
    ...asks.map((a) => `- ${a}`),
    '',
    `按建议放行：pf file analysis confirm ${t.slug}；回答后重新分析：pf file analysis answer ${t.slug} --content <回答>。`,
  ].join('\n');
}

/** The attempts one decision write makes on a stale ticket (another writer moved it between the read and the write). */
const writeAttempts = 3;

/**
 * Applies a ready or needs_owner outcome: one PATCH with the content (the marker stripped on ready), the transition
 * from draft and the round's fence. A stale ticket is re-read and re-decided; a lost round, a ticket that left draft
 * or any other refusal is logged and the ticket stays as it is.
 */
export async function applyDecision(face: AnalysisFace, wi: string, decide: (t: PrepTicket) => Promise<PrepOutcome>): Promise<PrepOutcome> {
  const log = face.ports.log;
  for (let attempt = 0; attempt < writeAttempts; attempt++) {
    const t = await readPrepTicket(face, wi);
    if (t.status !== StatusDraft) return { kind: 'skipped', why: `the ticket is ${t.status}, not draft` };
    const out = await decide(t);
    if (out.kind !== 'ready' && out.kind !== 'needs_owner') return out;
    // the edges first: a ticket made ready is claimable at once, and only its blocks edges hold the claim back
    if (out.kind === 'ready') await writeAfterEdges(face, t);
    const fence = face.rounds.fence(wi);
    const to = out.kind === 'ready' ? StatusReady : StatusNeedsOwner;
    const content = out.kind === 'ready' ? confirmAnalysisSection(t.content).content : t.content;
    // the AIHub applies content and transition in one transaction
    const body: Record<string, unknown> = { content, expected_updated_at: t.updated_at, transition: { from: StatusDraft, to } };
    if (fence !== null) body['lease_fence'] = fence;
    try {
      await face.ports.hub.do('PATCH', '/api/v1/work-items/' + t.id, body);
    } catch (err) {
      if (roundLost(err)) {
        if (fence !== null) face.rounds.forget(wi, fence.request_id);
        log(`daemon: prep decision of ${wi}: the analysis round was lost — the ticket stays ${t.status}`);
        return { kind: 'skipped', why: 'round lost' };
      }
      if (asPfError(err)?.code === ERROR_CODES.ErrCoreConflict) continue;
      log(`daemon: prep decision of ${wi}: ${errorText(err)} — the ticket stays ${t.status}`);
      return { kind: 'skipped', why: errorText(err) };
    }
    if (out.kind === 'needs_owner') {
      try {
        await face.ports.hub.do('POST', '/api/v1/work-items/' + t.id + '/comments', { body: needsOwnerComment(t, out.asks) });
      } catch (err) {
        log(`daemon: prep decision of ${wi}: the question comment failed: ${errorText(err)}`);
      }
    }
    return out;
  }
  log(`daemon: prep decision of ${wi}: the ticket kept changing under the decision — it stays draft (redo its analysis to decide again)`);
  return { kind: 'skipped', why: 'stale' };
}

/**
 * The blocks edges item 4's 依赖 line names (`after #N`: #N blocks this ticket). An edge already there is no change at
 * the AIHub; a refused edge (an unknown or ended work item, a cycle) is logged and the decision goes on.
 */
export async function writeAfterEdges(face: AnalysisFace, t: Pick<PrepTicket, 'id' | 'slug' | 'project' | 'content'>): Promise<void> {
  for (const blocking of afterDependenciesOf(t.content, t.project)) {
    try {
      await face.ports.hub.do('POST', '/api/v1/work-items/' + encodeURIComponent(t.id) + '/dependencies', { blocking_wi_id: blocking, kind: 'blocks' });
    } catch (err) {
      face.ports.log(`daemon: prep decision of ${t.slug}: the edge ${blocking} blocks ${t.slug} was refused: ${errorText(err)}`);
    }
  }
}

/**
 * Whether wi is still in draft and its task wrote nothing into the analysis section: no line but the unconfirmed
 * marker. Any draft, however incomplete, is the task's answer and is decided as it stands (a ticket that left draft
 * has no decision left to retry for).
 */
async function endedWithoutReport(face: AnalysisFace, wi: string): Promise<boolean> {
  let t: PrepTicket;
  try {
    t = await readPrepTicket(face, wi);
  } catch {
    return false;
  }
  if (t.status !== StatusDraft) return false;
  const { text, found } = analysisText(confirmAnalysisSection(t.content).content);
  return !found || text.trim() === '';
}

/**
 * Writes what the report states about the ticket — its components and whether it is foundational — under the round
 * this station holds. A report that does not state both, or a refused write, is logged and leaves the facts as they
 * were; the decision goes on either way.
 */
export async function writeReportedFacts(face: AnalysisFace, wi: string): Promise<void> {
  const log = face.ports.log;
  const hub = face.ports.roundHub;
  if (hub === null) return;
  let content: string;
  try {
    content = (await readPrepTicket(face, wi)).content;
  } catch (err) {
    log(`daemon: analysis facts of ${wi}: the ticket read failed: ${errorText(err)} — not written`);
    return;
  }
  if (analysisWaived(content)) return;
  const r = analysisFactsOf(content);
  if (!r.ok) {
    log(`daemon: analysis facts of ${wi}: not written — ${r.why}`);
    return;
  }
  try {
    await hub.writeAnalysisFacts(wi, r.facts);
  } catch (err) {
    log(`daemon: analysis facts of ${wi}: the write failed: ${errorText(err)}`);
  }
}

/**
 * OnAnalysisCompleted: the decision after a completed analysis task (any mode). A plan review or another analysis
 * round is spawned under the same round, or queued when the task lane is full.
 */
export async function onAnalysisCompleted(face: AnalysisFace, task: Task): Promise<PrepOutcome> {
  const wi = task.spec.analysis_of ?? '';
  const mode = task.spec.analysis_mode ?? '';
  if (!face.rounds.has(wi)) {
    face.ports.log(`daemon: prep decision of ${wi}: this station no longer holds its analysis round — no decision`);
    return { kind: 'skipped', why: 'no round' };
  }
  let emptyTwice = false;
  if (mode !== ModePlanReview) {
    const empty = await endedWithoutReport(face, wi);
    const key = wi + ' ' + face.rounds.requestID(wi);
    if (empty && !face.emptyRetried.has(key)) {
      // a model that ends with a narration instead of the report usually writes it on a second try
      face.emptyRetried.add(key);
      face.ports.log(`daemon: analysis ${task.id} of ${wi} ended without writing the report — retried once`);
      try {
        await face.continueRound(wi, task.spec.project, mode, task.spec.analysis_round ?? 0);
        return { kind: 'retry' };
      } catch (err) {
        face.ports.log(`daemon: prep of ${wi}: the retry could not be scheduled: ${errorText(err)}`);
      }
    }
    emptyTwice = empty;
    face.emptyRetried.delete(key);
    // before the decision: a ticket made ready is claimable at once, and the claim reads the facts
    await writeReportedFacts(face, wi);
  }
  const emptyAsk = `[${TriggerReport}] 分析任务连续两次结束都没写出报告（已自动重试一次），最后一次的结尾是「${reportTail(task.report ?? '')}」`;
  const decide = mode === ModePlanReview
    ? async (t: PrepTicket): Promise<PrepOutcome> => {
      const after = afterReview(t);
      return after.kind === 'ready' ? decideTicket(face, t) : after;
    }
    : async (t: PrepTicket): Promise<PrepOutcome> => {
      const out = await decideTicket(face, t);
      if (!emptyTwice || out.kind !== 'needs_owner') return out;
      return { kind: 'needs_owner', asks: [emptyAsk, ...out.asks.filter((a) => !a.startsWith(`[${TriggerReport}]`))] };
    };
  const out = await applyDecision(face, wi, decide);
  if (out.kind === 'plan_review' || out.kind === 'update') {
    const nextMode = out.kind === 'plan_review' ? ModePlanReview : ModeUpdate;
    const round = out.kind === 'plan_review' ? out.round : 0;
    await face.continueRound(wi, task.spec.project, nextMode, round).catch((err: unknown) => {
      face.ports.log(`daemon: prep of ${wi}: the ${nextMode} task could not be scheduled: ${errorText(err)}`);
    });
  }
  return out;
}
