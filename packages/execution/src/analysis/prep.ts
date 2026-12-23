// prep.ts — the station's mechanical decision over a hand-written analysis: the ticket goes to needs_owner waiting
// for a person's confirmation. The decision reads only what the report and the ticket say; its one write carries the
// transition and the round's fence together, so a ticket never shows a decision its content does not back.
//
// Reach: no route of its own — the enqueue route runs it on the Cell's own client.

import { ERROR_CODES, wistatus, type api } from '../../../contract/index.ts';
import { asPfError, errorText } from '@polyforge/kernel';
import type { LaneHeader as Lane } from '@polyforge/contract';
import { analysisFactsOf } from '@polyforge/workitem';
import { TriggerApproval, TriggerPredecessor, TriggerReport, acceptanceProblems, confDeclared, laneFitProblems, TriggerConfirmLane, TriggerLaneConflict, analysisWaived, deadPredecessors } from '../index.ts';
import { type PrepReport, parsePrepReport, briefOf, SuggestLaneAttr, SuggestLaneValue, type WaitingEntry } from '../../../contract/index.ts';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoCloneDir } from '@polyforge/workspace';
import type { AnalysisFace } from './face.ts';
import { roundLost } from './rounds.ts';

export const { StatusDraft, StatusNeedsOwner } = wistatus;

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
  const raw = await face.ports.hub.getWorkItemRaw(wi);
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
  const raw = await face.ports.hub.getWorkItemRaw(wi, true);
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
  | { kind: 'needs_owner'; asks: string[] }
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
  if (wistatus.approvalNeeded(t.source, t.attrs) && !(await approvedByPerson(face, t.id))) asks.push(`[${TriggerApproval}] 这张票由 AI 发起，需要维护者同意立项`);
  asks.push(...laneAsks(face, t, r, waived));
  if (asks.length > 0) return { kind: 'needs_owner', asks };
  return { kind: 'needs_owner', asks: [] };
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

/** The comment that opens with the ticket's three-line brief (or its title), waits for a person, and lists the questions it has. */
export function needsOwnerComment(t: PrepTicket, asks: string[]): string {
  const b = briefOf(t.content);
  const head = b === null
    ? (t.goal !== '' ? t.goal : t.slug)
    : `**做什么：** ${b.what}\n**为什么：** ${b.why}\n**做完后：** ${b.after}`;
  return [
    head,
    '',
    '等你确认。',
    ...(asks.length > 0 ? ['', ...asks.map((a) => `- ${a}`)] : []),
    '',
    `要改就改正文：pf file edit ${t.slug} --content @<文件> --bundle <当前车道>（写入后会转「等你确认」）；按建议放行：pf file analysis confirm ${t.slug}。`,
  ].join('\n');
}

/** The attempts one decision write makes on a stale ticket (another writer moved it between the read and the write). */
const writeAttempts = 3;

/**
 * Applies a needs_owner outcome: one PATCH moving the ticket from draft with the round's fence. A stale ticket is
 * re-read and re-decided; a lost round, a ticket that left draft or any other refusal is logged and the ticket stays
 * as it is.
 */
export async function applyDecision(face: AnalysisFace, wi: string, decide: (t: PrepTicket) => Promise<PrepOutcome>): Promise<PrepOutcome> {
  const log = face.ports.log;
  for (let attempt = 0; attempt < writeAttempts; attempt++) {
    const t = await readPrepTicket(face, wi);
    if (t.status !== StatusDraft) return { kind: 'skipped', why: `the ticket is ${t.status}, not draft` };
    const out = await decide(t);
    if (out.kind !== 'needs_owner') return out;
    const fence = face.rounds.fence(wi);
    // the AIHub applies the transition and the fence check in one transaction
    const body: Record<string, unknown> = { expected_updated_at: t.updated_at, transition: { from: StatusDraft, to: StatusNeedsOwner } };
    if (fence !== null) body['lease_fence'] = fence;
    try {
      await face.ports.hub.patchWorkItem(t.id, body, { discard: true });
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
    try {
      await face.ports.hub.addComment(t.id, { body: needsOwnerComment(t, out.asks) }, { discard: true });
    } catch (err) {
      log(`daemon: prep decision of ${wi}: the question comment failed: ${errorText(err)}`);
    }
    return out;
  }
  log(`daemon: prep decision of ${wi}: the ticket kept changing under the decision — it stays draft (edit its body with \`pf file edit ${wi} --content @<文件> --bundle <当前车道>\` to decide again)`);
  return { kind: 'skipped', why: 'stale' };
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
