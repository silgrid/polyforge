import { acceptanceCriteria } from './acceptance.ts';
import { sectionSpan } from './analysis-section.ts';
import { ListItemRe } from './prep-report.ts';
import { trimSpace } from '../whitespace.ts';
import { nonEmpty, objectAt, releasePlanOf, stampOf, type BatchChoice, type GateItem, type GateResult, type ReleasePlan } from './version-ticket.ts';
import { LandingRecordAttr } from './landing-record.ts';
import * as wistatus from './wistatus.ts';

export const BatchAttr = 'integration_batch';
export const KnownRedAttr = 'known_red';

export const TerminalStatuses: readonly string[] = wistatus.TerminalStatuses;
const WaitingStatuses: readonly string[] = [wistatus.StatusNeedsOwner, wistatus.StatusParked];
export const DoneStatus = wistatus.StatusDone;

export const RefuseNoGreenBatch = 'PF-RELEASE-NO_GREEN_BATCH';
export const RefuseBatchRunning = 'PF-RELEASE-BATCH_RUNNING';
export const RefuseLatestNotGreen = 'PF-RELEASE-LATEST_NOT_GREEN';
export const RefuseKnownRed = 'PF-RELEASE-KNOWN_RED';

export interface GateWorkItem {
  id: string;
  slug?: string;
  seq?: number;
  status: string;
  milestone?: string | null;
  bundle_name?: string | null;
  priority?: string;
  attrs?: Record<string, unknown> | null;
  content?: string;
}

export interface GateNote {
  id: string;
  work_item_id: string;
  title: string;
  state: string;
}

export function isTerminal(status: string): boolean {
  return TerminalStatuses.includes(status);
}

function label(it: GateWorkItem): string {
  return it.slug ? it.slug : it.id;
}

export function cutoffDecision(
  milestone: string, plans: readonly ReleasePlan[], now: number, afterCutoff: boolean,
): { milestone: string | null; redirected: boolean; cutoff_at: string } {
  if (milestone === '' || afterCutoff) return { milestone, redirected: false, cutoff_at: '' };
  for (const p of plans) {
    if (p.milestone !== milestone || p.cutoff_at === undefined) continue;
    const at = stampOf(p.cutoff_at);
    if (at === null || at > now) continue;
    return { milestone: p.next ?? null, redirected: true, cutoff_at: p.cutoff_at };
  }
  return { milestone, redirected: false, cutoff_at: '' };
}

export function latestBatch(items: readonly GateWorkItem[], branch: string): BatchChoice {
  const none = { batch: '', result: '', main: {}, closed_at: '' };
  const running: string[] = [];
  let best: { at: number; seq: number; it: GateWorkItem; rec: Record<string, unknown> } | null = null;
  for (const it of items) {
    const rec = objectAt(it.attrs, BatchAttr);
    if (rec === null || rec.branch !== branch) continue;
    if (!isTerminal(it.status)) {
      running.push(label(it));
      continue;
    }
    if (it.status !== DoneStatus || rec.result === 'empty') continue;
    const at = stampOf(rec.closed_at);
    if (at === null) {
      return { ok: false, code: RefuseNoGreenBatch, reason: `batch ${label(it)} carries no readable closed_at`, ...none };
    }
    const seq = typeof it.seq === 'number' ? it.seq : 0;
    if (best === null || at > best.at || (at === best.at && seq > best.seq)) best = { at, seq, it, rec };
  }
  if (running.length > 0) {
    return { ok: false, code: RefuseBatchRunning, reason: `batch ${running.sort().join(', ')} on ${branch} is not finished`, ...none };
  }
  if (best === null) {
    return { ok: false, code: RefuseNoGreenBatch, reason: `no batch on ${branch} has finished`, ...none };
  }
  const result = typeof best.rec.result === 'string' ? best.rec.result : '';
  const main: Record<string, string> = {};
  const rawMain = objectAt(best.rec, 'main');
  for (const [k, v] of Object.entries(rawMain ?? {})) if (typeof v === 'string') main[k] = v;
  const closed = best.rec.closed_at as string;
  const id = label(best.it);
  if (!(result === 'green' || (result === 'red' && best.rec.new_red === false))) {
    return { ok: false, code: RefuseLatestNotGreen, reason: `the latest batch on ${branch}, ${id} (closed ${closed}), is ${result || 'unjudged'}`, batch: best.it.id, result, main, closed_at: closed };
  }
  if (Object.keys(main).length === 0) {
    return { ok: false, code: RefuseLatestNotGreen, reason: `the latest batch on ${branch}, ${id}, pins no commit`, batch: best.it.id, result, main, closed_at: closed };
  }
  return { ok: true, code: '', reason: '', batch: best.it.id, result, main, closed_at: closed };
}

export interface KnownRedEntry {
  wi: string;
  state: string;
  why: string;
}

export function knownRedVerdict(items: readonly GateWorkItem[], branch: string, now: number): { ok: boolean; blocking: KnownRedEntry[]; waived: KnownRedEntry[] } {
  const blocking: KnownRedEntry[] = [];
  const waived: KnownRedEntry[] = [];
  for (const it of items) {
    const kr = objectAt(it.attrs, KnownRedAttr);
    if (kr === null || kr.branch !== branch) continue;
    const state = typeof kr.state === 'string' ? kr.state : '';
    if (state === 'fixed' || state === 'not_fixed') continue;
    const id = label(it);
    if (state === 'open') {
      blocking.push({ wi: id, state, why: 'not fixed and not waived' });
      continue;
    }
    if (state !== 'waived') {
      blocking.push({ wi: id, state, why: `state ${state || '(none)'} is none of open, waived, fixed, not_fixed` });
      continue;
    }
    const w = objectAt(kr, 'waived');
    if (w === null) {
      blocking.push({ wi: id, state, why: 'waived without a waiver' });
      continue;
    }
    const until = stampOf(w.until);
    if (!nonEmpty(w.reason) || !nonEmpty(w.by) || until === null) {
      blocking.push({ wi: id, state, why: 'the waiver lacks a reason, a signer or a readable end' });
      continue;
    }
    if (until <= now) {
      blocking.push({ wi: id, state, why: `the waiver ended at ${w.until as string}` });
      continue;
    }
    waived.push({ wi: id, state, why: `waived until ${w.until as string}: ${trimSpace(w.reason)}` });
  }
  const byWi = (a: KnownRedEntry, b: KnownRedEntry) => (a.wi < b.wi ? -1 : a.wi > b.wi ? 1 : 0);
  return { ok: blocking.length === 0, blocking: blocking.sort(byWi), waived: waived.sort(byWi) };
}

interface BatchLanding {
  sha: string;
  tickets: string[];
  how: string;
  at: string;
}

function finishedBatches(items: readonly GateWorkItem[], branch: string): { it: GateWorkItem; closedAt: number | null; landings: BatchLanding[] | null }[] {
  const out: { it: GateWorkItem; closedAt: number | null; landings: BatchLanding[] | null }[] = [];
  for (const it of items) {
    const rec = objectAt(it.attrs, BatchAttr);
    if (rec === null || rec.branch !== branch || it.status !== DoneStatus) continue;
    let landings: BatchLanding[] | null = null;
    if (Array.isArray(rec.landings)) {
      landings = [];
      for (const raw of rec.landings) {
        if (raw === null || typeof raw !== 'object') continue;
        const l = raw as Record<string, unknown>;
        const tickets = new Set<string>();
        if (typeof l.ticket === 'string' && l.ticket !== '') tickets.add(l.ticket);
        if (Array.isArray(l.tickets)) for (const t of l.tickets) if (typeof t === 'string' && t !== '') tickets.add(t);
        landings.push({ sha: typeof l.sha === 'string' ? l.sha : '', tickets: [...tickets], how: typeof l.how === 'string' ? l.how : '', at: typeof l.at === 'string' ? l.at : '' });
      }
    }
    out.push({ it, closedAt: stampOf(rec.closed_at), landings });
  }
  return out;
}

export function unbatchedLandings(milestoneItems: readonly GateWorkItem[], batches: readonly GateWorkItem[], branch: string): string[] {
  const fin = finishedBatches(batches, branch);
  const taken = new Set<string>();
  let unknown = 0;
  for (const b of fin) {
    if (b.landings === null) unknown++;
    else for (const l of b.landings) for (const t of l.tickets) taken.add(t);
  }
  const out: string[] = [];
  for (const it of milestoneItems) {
    if (it.status !== DoneStatus || objectAt(it.attrs, LandingRecordAttr) === null) continue;
    const name = it.slug ?? '';
    if (name !== '' && taken.has(name)) continue;
    out.push(unknown > 0
      ? `${label(it)}：落地是否进了批次判不了（${unknown} 个批次的记录没有落地清单）`
      : `${label(it)}：落地了，但 ${branch} 上还没有一批包含它`);
  }
  return out.sort();
}

export function frozenLandings(batches: readonly GateWorkItem[], branch: string, frozenAt: number): string[] {
  const out: string[] = [];
  for (const b of finishedBatches(batches, branch)) {
    if (b.landings === null) {
      if (b.closedAt === null || b.closedAt > frozenAt) out.push(`${label(b.it)}：封版后的批次没有落地清单，判不了`);
      continue;
    }
    for (const l of b.landings) {
      let after: boolean;
      if (l.at === '') after = b.closedAt === null || b.closedAt > frozenAt;
      else {
        const at = stampOf(l.at);
        if (at === null) {
          out.push(`${label(b.it)} ${l.sha.slice(0, 8)}：落地时间 ${l.at} 读不出来`);
          continue;
        }
        after = at > frozenAt;
      }
      if (after && l.how !== 'record') out.push(`${label(b.it)} ${l.sha.slice(0, 8)}：封版后的落地没有经车道（${l.how || '无'}${l.tickets.length > 0 ? '，' + l.tickets.join(' ') : '，无工单'}）`);
    }
  }
  return out;
}

const rulingsHeadingRe = /^##[\t\n\f\r ]+已定/;
const landedRe = /【已落地[\t ]*((?:[A-Za-z0-9._-]+)?#[0-9]+)】/;
const deferredRe = /【推迟[\t ]*(?:→|->)[\t ]*([^】]+)】/;
const releasedAsIsRe = /【照发】/;
const refRe = /^(?:[A-Za-z0-9._-]+)?#[0-9]+$/;

export function rulingsOf(content: string): string[] {
  const out: string[] = [];
  const lines = content.split('\n');
  const span = sectionSpan(lines, rulingsHeadingRe);
  let fenced = false;
  for (const line of span ? lines.slice(span.start + 1, span.end) : []) {
    if (/^(```|~~~)/.test(trimSpace(line))) fenced = !fenced;
    if (fenced) continue;
    const m = ListItemRe.exec(line.replace(/[ \t\r]+$/, ''));
    if (m !== null) out.push(trimSpace(m[1]!));
  }
  return out;
}

export function rulingsProblems(content: string, milestone: string, statusOf: (ref: string) => string | null): string[] {
  const problems: string[] = [];
  for (const r of rulingsOf(content)) {
    const short = r.length > 80 ? r.slice(0, 80) + '…' : r;
    const landed = landedRe.exec(r);
    if (landed !== null) {
      const st = statusOf(landed[1]!);
      if (st !== DoneStatus) problems.push(`「${short}」：${landed[1]} ${st === null ? '不存在' : `还是 ${st}`}`);
      continue;
    }
    const deferred = deferredRe.exec(r);
    if (deferred !== null) {
      const to = trimSpace(deferred[1]!);
      if (refRe.test(to)) {
        if (statusOf(to) === null) problems.push(`「${short}」：推迟到的 ${to} 不存在`);
      } else if (to === milestone) {
        problems.push(`「${short}」：推迟到的是本版本自己的里程碑`);
      }
      continue;
    }
    if (releasedAsIsRe.test(r)) continue;
    problems.push(`「${short}」：没有标【已落地 #N】或【推迟 → …】`);
  }
  return problems;
}

const manualMarkRe = /\[人工核对/;
const manualNoteRe = /^人工核对[\t ]+AC([0-9]+)\b/;

export function manualChecksOf(content: string): string[] {
  return (acceptanceCriteria(content).items ?? []).filter((c) => manualMarkRe.test(c.text)).map((c) => c.id);
}

export interface GateInputs {
  release: GateWorkItem;
  milestoneItems: readonly GateWorkItem[];
  batches: readonly GateWorkItem[];
  knownReds: readonly GateWorkItem[];
  notesOf: ((wi: string) => readonly GateNote[] | null) | null;
  statusOf: (ref: string) => string | null;
  branch: string;
  now: number;
}

export function evaluateReleaseGate(inp: GateInputs): GateResult {
  const { plan, problems } = releasePlanOf(inp.release.attrs, inp.release.content ?? '');
  const milestone = plan?.milestone ?? '';
  const items: GateItem[] = [];

  const d1: string[] = [...problems];
  if (plan === null) d1.push('这张工单不是版本工单（没有 release attrs）');
  if (milestone !== '' && inp.release.milestone !== milestone) d1.push(`工单的里程碑是 ${inp.release.milestone ?? '(空)'}，release attrs 写的是 ${milestone}`);
  const blockers: string[] = [];
  const otherVersions: string[] = [];
  for (const it of inp.milestoneItems) {
    if (it.id === inp.release.id) continue;
    if (releasePlanOf(it.attrs).plan !== null && !isTerminal(it.status)) {
      otherVersions.push(label(it));
      continue;
    }
    if (!isTerminal(it.status)) blockers.push(label(it));
  }
  blockers.sort();
  if (otherVersions.length > 0) d1.push(`同一里程碑还有别的版本工单：${otherVersions.sort().join('、')}`);
  for (const it of inp.milestoneItems) if (blockers.includes(label(it))) d1.push(`${label(it)}：${it.status}`);
  const milestoneFinished = d1.length === 0;
  items.push({ id: '1', ok: d1.length === 0, title: '里程碑的工单全部到终态', details: d1 });

  const d2: string[] = [];
  const batch = latestBatch(inp.batches, inp.branch);
  if (!batch.ok) d2.push(`${batch.code}：${batch.reason}`);
  const kr = knownRedVerdict(inp.knownReds, inp.branch, inp.now);
  for (const b of kr.blocking) d2.push(`${RefuseKnownRed}：${b.wi}（${b.why}）`);
  d2.push(...unbatchedLandings(inp.milestoneItems, inp.batches, inp.branch));
  if (plan?.frozen_at !== undefined) d2.push(...frozenLandings(inp.batches, inp.branch, stampOf(plan.frozen_at)!));
  items.push({ id: '2', ok: d2.length === 0, title: `${inp.branch} 最新一批是绿的，已知红为空或豁免有效`, details: d2 });

  const d3: string[] = [];
  for (const it of inp.milestoneItems) {
    if (it.id !== inp.release.id && WaitingStatuses.includes(it.status)) d3.push(`${label(it)}：${it.status}`);
  }
  d3.sort();
  items.push({ id: '3', ok: d3.length === 0, title: '没有等你确认或出错搁置的工单', details: d3 });

  const d5: string[] = [];
  for (const it of inp.milestoneItems) {
    if (it.id === inp.release.id || it.status !== DoneStatus) continue;
    const acs = manualChecksOf(it.content ?? '');
    if (acs.length === 0) continue;
    const notes = inp.notesOf === null ? null : inp.notesOf(it.id);
    if (notes === null) {
      d5.push(`${label(it)}：运行记录查不到`);
      continue;
    }
    for (const ac of acs) {
      const rec = notes.some((n) => {
        const m = manualNoteRe.exec(trimSpace(n.title));
        return m !== null && `AC${m[1]!.replace(/^0+(?=[0-9])/, '')}` === ac;
      });
      if (!rec) d5.push(`${label(it)} ${ac}：没有人工核对记录`);
    }
  }

  const d4 = rulingsProblems(inp.release.content ?? '', milestone, inp.statusOf);
  items.push({ id: '4', ok: d4.length === 0, title: '已定全部对账', details: d4 });

  items.push({ id: '5', ok: d5.length === 0, title: '每个人工核对项都有记录', details: d5 });

  return { pass: items.every((i) => i.ok), items, blockers, batch, milestoneFinished };
}
