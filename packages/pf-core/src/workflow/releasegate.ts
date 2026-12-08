// releasegate.ts — the release gate a release ticket passes in its prepare
// phase, and the version-ticket rules around it: which batch a
// release may take, whether the branch's known reds block it, whether the
// latest release rehearsal is green and covers the release commit, whether the
// rulings, run notes and manual checks are settled, and where a ticket
// filed after a milestone's cutoff goes. Pure functions over hub records:
// the station gathers them, decides nothing else, and writes the answer.
//
// The batch and known-red rules are shared with the release lane's
// resolver (workflows/_shared/scripts/release.py); both replay
// conformance/tables/release-gate.json, so the gate and the lane never
// disagree about one release object.

import { acceptanceCriteria } from './acceptance.ts';
import { trimSpace } from '../gostd/text.ts';
import * as wistatus from '../contract/wistatus.ts';

/** The shipped release lane: the one bundle a version ticket is bound to, at the maintainer's confirmation only. */
export const ReleaseBundle = 'release';
/** The attrs key of a version ticket: `{milestone, cutoff_at?, next?, frozen_at?}`. */
export const ReleaseAttr = 'release';
/** The attrs key the gate writes its last answer under. */
export const ReleaseGateAttr = 'release_gate';
/** The section of a version ticket's content the gate rewrites on each change. */
export const ReleaseGateHeading = '## 发版门禁';
/** A batch's record and a fix ticket's known red: data-format names, read whatever lane wrote them. */
export const BatchAttr = 'integration_batch';
export const KnownRedAttr = 'known_red';
export const LandingRecordAttr = 'integration';
/** A rehearsal's wrap record (the rehearse lane's `close`): read whatever lane wrote it. */
export const RehearsalAttr = 'rehearsal';

export const TerminalStatuses: readonly string[] = wistatus.TerminalStatuses;
export const DoneStatus = wistatus.StatusDone;

export const RefuseNoGreenBatch = 'PF-RELEASE-NO_GREEN_BATCH';
export const RefuseBatchRunning = 'PF-RELEASE-BATCH_RUNNING';
export const RefuseLatestNotGreen = 'PF-RELEASE-LATEST_NOT_GREEN';
export const RefuseKnownRed = 'PF-RELEASE-KNOWN_RED';
export const RefuseRehearsalNotGreen = 'PF-RELEASE-REHEARSAL_NOT_GREEN';
export const RefuseRehearsalStale = 'PF-RELEASE-REHEARSAL_STALE';

/** The hub fields the gate reads of a work item (list rows and details alike). */
export interface GateWorkItem {
  id: string;
  slug?: string;
  seq?: number;
  status: string;
  milestone?: string | null;
  bundle_name?: string | null;
  priority?: string;
  attrs?: Record<string, unknown> | null;
  /** Only details carry it; the gate reads it of the version ticket and of done milestone tickets. */
  content?: string;
}

/** A run note as the notes routes answer it (only the fields read here). */
export interface GateNote {
  id: string;
  work_item_id: string;
  title: string;
  state: string;
}

const rfc3339Re = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

/** An RFC 3339 stamp with a zone as epoch milliseconds; null for anything else (a stamp without a zone is no instant). */
export function stampOf(v: unknown): number | null {
  if (typeof v !== 'string' || !rfc3339Re.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function isTerminal(status: string): boolean {
  return TerminalStatuses.includes(status);
}

function label(it: GateWorkItem): string {
  return it.slug ? it.slug : it.id;
}

function objectAt(attrs: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null {
  const v = attrs?.[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function nonEmpty(v: unknown): v is string {
  return typeof v === 'string' && trimSpace(v) !== '';
}

// ---------------------------------------------------------------- the version ticket

export interface ReleasePlan {
  milestone: string;
  /** the mainline the release ships from (content, 主线分支; DefaultReleaseBranch when unset) */
  branch: string;
  /** after it, a ticket filed into the milestone goes to next (content, 加票截止) */
  cutoff_at?: string;
  /** the milestone after this one (content, 下一版) */
  next?: string;
  /** when the gate first found the milestone finished (attrs, written by the gate) */
  frozen_at?: string;
}

/** The mainline a version ticket ships from when its plan names none. */
export const DefaultReleaseBranch = 'main';
/** The section of a version ticket's content its people plan in. */
export const ReleasePlanHeading = '## 版本计划';

const planHeadingRe = /^##[\t ]+版本计划[\t ]*$/;
const planItemRe = /^ ?[-*+][\t ]+([^：:]+)[：:][\t ]*(.*)$/;
const planKeys: Record<string, 'branch' | 'cutoff_at' | 'next'> = { 主线分支: 'branch', 加票截止: 'cutoff_at', 下一版: 'next' };

/**
 * A version ticket's plan: the milestone and the freeze from its `release`
 * attrs, the branch, the cutoff and the next milestone from content's
 * `## 版本计划` section (a list of `键：值`); problems name each bad entry. A
 * ticket without the attrs key is no version ticket.
 */
export function releasePlanOf(attrs: Record<string, unknown> | null | undefined, content = ''): { plan: ReleasePlan | null; problems: string[] } {
  const raw = objectAt(attrs, ReleaseAttr);
  if (raw === null) return { plan: null, problems: attrs && ReleaseAttr in attrs ? [`${ReleaseAttr} is not an object`] : [] };
  const problems: string[] = [];
  if (!nonEmpty(raw.milestone)) problems.push(`${ReleaseAttr}.milestone is missing`);
  const plan: ReleasePlan = { milestone: nonEmpty(raw.milestone) ? raw.milestone : '', branch: DefaultReleaseBranch };
  if (raw.frozen_at !== undefined && raw.frozen_at !== null) {
    if (stampOf(raw.frozen_at) === null) problems.push(`${ReleaseAttr}.frozen_at is not an RFC 3339 time with a zone`);
    else plan.frozen_at = raw.frozen_at as string;
  }
  const seen = new Set<string>();
  let inSection = false;
  for (const line of content.split('\n')) {
    const t = trimSpace(line);
    if (!inSection) {
      inSection = planHeadingRe.test(t);
      continue;
    }
    if (t.startsWith('# ') || t.startsWith('## ')) break;
    const m = planItemRe.exec(line.replace(/[ \t\r]+$/, ''));
    if (m === null) continue;
    const name = trimSpace(m[1]!);
    const value = trimSpace(m[2]!);
    const key = planKeys[name];
    if (key === undefined) {
      problems.push(`${ReleasePlanHeading}：不认识「${name}」（只有 ${Object.keys(planKeys).join('、')}）`);
      continue;
    }
    if (seen.has(key)) {
      problems.push(`${ReleasePlanHeading}：「${name}」写了两次`);
      continue;
    }
    seen.add(key);
    if (value === '') continue;
    if (key === 'cutoff_at') {
      if (stampOf(value) === null) problems.push(`${ReleasePlanHeading}：加票截止「${value}」不是带时区的 RFC 3339 时间`);
      else plan.cutoff_at = value;
    } else if (key === 'next') {
      if (value === plan.milestone) problems.push(`${ReleasePlanHeading}：下一版写的是本版本自己的里程碑`);
      else plan.next = value;
    } else {
      plan.branch = value;
    }
  }
  return { plan, problems };
}

/**
 * content with the plan entries given set in its `## 版本计划` section (the section added before `## 已定`, or at
 * the end, when absent); an entry given as '' is emptied. Other lines of the section stay as they are.
 */
export function setPlanEntries(content: string, set: { branch?: string; cutoff_at?: string; next?: string }): string {
  const names: [keyof typeof set, string][] = [['branch', '主线分支'], ['cutoff_at', '加票截止'], ['next', '下一版']];
  const lines = content.split('\n');
  let i = lines.findIndex((l) => planHeadingRe.test(trimSpace(l)));
  if (i < 0) {
    const at = lines.findIndex((l) => /^##[\t ]+已定/.test(trimSpace(l)));
    const block = [ReleasePlanHeading, '', ...names.map(([, n]) => `- ${n}：`), ''];
    if (at < 0) {
      while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
      lines.push('', ...block);
    } else lines.splice(at, 0, ...block);
    i = lines.findIndex((l) => planHeadingRe.test(trimSpace(l)));
  }
  let end = i + 1;
  while (end < lines.length && !/^#{1,2} /.test(trimSpace(lines[end]!))) end++;
  for (const [key, name] of names) {
    const v = set[key];
    if (v === undefined) continue;
    const row = `- ${name}：${v}`;
    const j = lines.slice(i + 1, end).findIndex((l) => { const m = planItemRe.exec(l); return m !== null && trimSpace(m[1]!) === name; });
    if (j >= 0) lines[i + 1 + j] = row;
    else {
      let k = end;
      while (k > i + 1 && trimSpace(lines[k - 1]!) === '') k--;
      lines.splice(k, 0, row);
      end++;
    }
  }
  return lines.join('\n');
}

/** The draft of a milestone's version ticket: unbound (binding the release lane is the maintainer's confirmation). */
export function releaseTicketDraft(milestone: string): { goal: string; content: string; attrs: Record<string, unknown> } {
  return {
    goal: `发版 ${milestone}`,
    content:
      `## 范围\n\n里程碑 ${milestone} 的全部票。需要另外说明的范围写在这里。\n\n` +
      `${ReleasePlanHeading}\n\n- 主线分支：${DefaultReleaseBranch}\n- 加票截止：\n- 下一版：\n\n` +
      `## 已定\n\n每条标【已落地 #N】或【推迟 → 里程碑 | #N】；发版门禁逐条核对。\n`,
    attrs: { [ReleaseAttr]: { milestone } },
  };
}

/**
 * Where a ticket filed (or moved) into a milestone goes once that milestone's
 * cutoff has passed: its version's `next`, else no milestone. `plans` are the
 * open version tickets' plans; an explicit after-cutoff keeps the milestone.
 */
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

/** Whether a branch's mainline is frozen: an open version ticket whose gate once found its milestone finished. */
export function frozenSince(versionTickets: readonly GateWorkItem[]): string {
  let first = '';
  for (const it of versionTickets) {
    if (isTerminal(it.status)) continue;
    const at = releasePlanOf(it.attrs).plan?.frozen_at ?? '';
    if (at !== '' && (first === '' || (stampOf(at) ?? 0) < (stampOf(first) ?? 0))) first = at;
  }
  return first;
}

// ---------------------------------------------------------------- the release object

export interface BatchChoice {
  ok: boolean;
  code: string;
  reason: string;
  batch: string;
  result: string;
  main: Record<string, string>;
  closed_at: string;
}

/**
 * The branch's latest finished batch, judged: refused while a batch
 * of the branch is still unfinished, when none ever finished, or when the
 * latest is red with a new red. A red batch with `new_red: false` (only
 * already-known reds failed) passes here and leaves the verdict to the
 * known-red list. Batches without a branch predate
 * branch lines and count for none.
 */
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

/**
 * The branch's known reds against a release at `now`: a settled one (fixed, or
 * not fixed with a new fix ticket carrying the test on) is gone; an open one
 * blocks; a waived one passes only under a waiver with a reason, a signer and
 * an end not yet reached. Any other shape blocks: a red the gate cannot read is
 * no red it may let through.
 */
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

// ---------------------------------------------------------------- the rehearsal

export interface RehearsalChoice {
  /** false: the branch carries no rehearsal record, so the project does not rehearse and nothing is required */
  required: boolean;
  ok: boolean;
  code: string;
  reason: string;
  rehearsal: string;
  closed_at: string;
}

function short12(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * The branch's latest finished rehearsal against the release commits (a batch's main): it must be green, name at
 * least one repo of main, and list each such repo's pin among the commits it covers — the rehearsed head and the
 * first-parent commits before it back to the newest that changed a release path, so only changes outside the release
 * paths lie between a covered pin and the head. A record without that list (an older lane wrote it) covers nothing.
 */
export function rehearsalCoverage(items: readonly GateWorkItem[], branch: string, main: Readonly<Record<string, string>>): RehearsalChoice {
  const none = { rehearsal: '', closed_at: '' };
  let seen = false;
  let best: { at: number; seq: number; it: GateWorkItem; rec: Record<string, unknown> } | null = null;
  for (const it of items) {
    const rec = objectAt(it.attrs, RehearsalAttr);
    if (rec === null || rec.branch !== branch) continue;
    seen = true;
    if (it.status !== DoneStatus) continue;
    const at = stampOf(rec.closed_at);
    if (at === null) continue;
    const seq = typeof it.seq === 'number' ? it.seq : 0;
    if (best === null || at > best.at || (at === best.at && seq > best.seq)) best = { at, seq, it, rec };
  }
  if (!seen) return { required: false, ok: true, code: '', reason: `${branch} 上没有演练记录，不要求演练`, ...none };
  if (best === null) return { required: true, ok: false, code: RefuseRehearsalNotGreen, reason: `${branch} 上还没有结束的演练`, ...none };
  const id = label(best.it);
  const closed = best.rec.closed_at as string;
  const got = { rehearsal: best.it.id, closed_at: closed };
  const refuse = (code: string, reason: string): RehearsalChoice => ({ required: true, ok: false, code, reason, ...got });
  const result = typeof best.rec.result === 'string' ? best.rec.result : '';
  if (result !== 'green') return refuse(RefuseRehearsalNotGreen, `${branch} 最近一次演练 ${id}（${closed}）是 ${result || '未判定'}`);
  const repos = objectAt(best.rec, 'repos') ?? {};
  const names = Object.keys(main).filter((r) => r in repos).sort();
  if (names.length === 0) return refuse(RefuseRehearsalStale, `最近一次演练 ${id} 没有演练发版对象的仓库（${Object.keys(main).sort().join('、') || '无'}）`);
  for (const r of names) {
    const e = objectAt(repos, r);
    const head = typeof e?.commit === 'string' ? e.commit : '';
    if (e?.result !== 'green') return refuse(RefuseRehearsalNotGreen, `最近一次演练 ${id} 里 ${r} 是 ${typeof e?.result === 'string' ? e.result : '未判定'}`);
    if (!Array.isArray(e.covers)) return refuse(RefuseRehearsalStale, `最近一次演练 ${id} 的 ${r} 记录没有覆盖清单，等下一次演练`);
    if (!e.covers.includes(main[r])) {
      return refuse(RefuseRehearsalStale, `最近一次演练 ${id} 在 ${r}@${short12(head)}，没有覆盖发版提交 ${short12(main[r]!)}（它不在演练提交的主线历史上，或两者之间改了发布路径）`);
    }
  }
  return { required: true, ok: true, code: '', reason: '', ...got };
}

// ---------------------------------------------------------------- the batches' landings

interface BatchLanding {
  sha: string;
  tickets: string[];
  how: string;
  at: string;
}

/** The finished batches of branch with their landings; landings null when the record keeps none. */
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

/**
 * The milestone's done tickets that landed (they carry a landing record) but
 * that no finished batch of the branch took in: the release would not carry them.
 */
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

/**
 * The landings on branch after frozenAt that did not come through a lane (how
 * is not record). A landing's own time decides; a landing without one is
 * judged by its batch's close, the conservative side.
 */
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
      if (after && l.how !== 'record') out.push(`${label(b.it)} ${l.sha.slice(0, 8)}：封版后的落地没有经车道（${l.how || '无'}${l.tickets.length > 0 ? '，' + l.tickets.join(' ') : '，无票'}）`);
    }
  }
  return out;
}

// ---------------------------------------------------------------- rulings

const rulingsHeadingRe = /^##[\t\n\f\r ]+已定/;
const listItemRe = /^ ?(?:[-*+]|[0-9]+[.)])[\t\n\f\r ]+([^\n]*)$/;
const landedRe = /【已落地[\t ]*((?:[A-Za-z0-9._-]+)?#[0-9]+)】/;
const deferredRe = /【推迟[\t ]*(?:→|->)[\t ]*([^】]+)】/;
const releasedAsIsRe = /【照发】/;
const refRe = /^(?:[A-Za-z0-9._-]+)?#[0-9]+$/;

/** The top-level list items of content's first `## 已定` section. */
export function rulingsOf(content: string): string[] {
  const out: string[] = [];
  let inSection = false;
  let fenced = false;
  for (const line of content.split('\n')) {
    const t = trimSpace(line);
    if (t.startsWith('```') || t.startsWith('~~~')) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    if (!inSection) {
      inSection = rulingsHeadingRe.test(t);
      continue;
    }
    if (t.startsWith('# ') || t.startsWith('## ')) break;
    const m = listItemRe.exec(line.replace(/[ \t\r]+$/, ''));
    if (m !== null) out.push(trimSpace(m[1]!));
  }
  return out;
}

/**
 * Each ruling of the version ticket that is not reconciled: landed (the named
 * ticket is done), deferred (to another milestone or an existing ticket), or
 * the release's own as-is ruling. `statusOf` answers a ticket reference's
 * status, null when no such ticket exists.
 */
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

// ---------------------------------------------------------------- manual checks

const manualMarkRe = /\[人工核对/;
const manualNoteRe = /^人工核对[\t ]+AC([0-9]+)\b/;

/** Whether a run note is the conclusion record of a manual acceptance check. */
export function isManualCheckNote(title: string): boolean {
  return manualNoteRe.test(trimSpace(title));
}

/** The acceptance criteria of content marked for a manual check. */
export function manualChecksOf(content: string): string[] {
  return (acceptanceCriteria(content).items ?? []).filter((c) => manualMarkRe.test(c.text)).map((c) => c.id);
}

// ---------------------------------------------------------------- the gate

export interface GateInputs {
  /** The version ticket (details: content and attrs). */
  release: GateWorkItem;
  /** Every work item of the milestone; done ones with content. */
  milestoneItems: readonly GateWorkItem[];
  /** The work items carrying a batch record of the branch (any status). */
  batches: readonly GateWorkItem[];
  /** The work items carrying a known red on the branch. */
  knownReds: readonly GateWorkItem[];
  /** The work items carrying a rehearsal record of the branch (any status). */
  rehearsals: readonly GateWorkItem[];
  /** The milestone's unresolved notes; null when the notes route cannot answer. */
  unresolvedNotes: readonly GateNote[] | null;
  /** Every note of each done milestone ticket that has manual checks; null when unreadable. */
  notesOf: ((wi: string) => readonly GateNote[] | null) | null;
  /** A ticket reference's status (null: no such ticket). */
  statusOf: (ref: string) => string | null;
  /** The mainline the release ships from. */
  branch: string;
  now: number;
}

export interface GateItem {
  id: '1' | '2' | '3' | '4' | '5';
  ok: boolean;
  title: string;
  details: string[];
}

export interface GateResult {
  pass: boolean;
  items: GateItem[];
  /** The milestone tickets not yet terminal: the ones that hold the release back. */
  blockers: string[];
  batch: BatchChoice;
  /** Judged only when the batch is: the latest rehearsal against the batch's pins. */
  rehearsal: RehearsalChoice | null;
  /** The gate found the milestone finished: the moment freezing starts when not frozen yet. */
  milestoneFinished: boolean;
}

/**
 * The gate's items 1–5 (item 6, the maintainer's confirmation, is the hub's).
 * Every item is judged even after a failure, so one report names everything.
 */
export function evaluateReleaseGate(inp: GateInputs): GateResult {
  const { plan, problems } = releasePlanOf(inp.release.attrs, inp.release.content ?? '');
  const milestone = plan?.milestone ?? '';
  const items: GateItem[] = [];

  // 1 — the milestone's tickets are all terminal
  const d1: string[] = [...problems];
  if (plan === null) d1.push('这张票不是版本票（没有 release attrs）');
  if (milestone !== '' && inp.release.milestone !== milestone) d1.push(`票的里程碑是 ${inp.release.milestone ?? '(空)'}，release attrs 写的是 ${milestone}`);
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
  if (otherVersions.length > 0) d1.push(`同一里程碑还有别的版本票：${otherVersions.sort().join('、')}`);
  for (const it of inp.milestoneItems) if (blockers.includes(label(it))) d1.push(`${label(it)}：${it.status}`);
  const milestoneFinished = d1.length === 0;
  items.push({ id: '1', ok: d1.length === 0, title: '里程碑的票全部到终态', details: d1 });

  // 2 — the release object: the latest batch is green, the latest rehearsal covers it, the known reds are cleared or waived
  const d2: string[] = [];
  const batch = latestBatch(inp.batches, inp.branch);
  if (!batch.ok) d2.push(`${batch.code}：${batch.reason}`);
  const rehearsal = batch.ok ? rehearsalCoverage(inp.rehearsals, inp.branch, batch.main) : null;
  if (rehearsal !== null && !rehearsal.ok) d2.push(`${rehearsal.code}：${rehearsal.reason}`);
  const kr = knownRedVerdict(inp.knownReds, inp.branch, inp.now);
  for (const b of kr.blocking) d2.push(`${RefuseKnownRed}：${b.wi}（${b.why}）`);
  d2.push(...unbatchedLandings(inp.milestoneItems, inp.batches, inp.branch));
  if (plan?.frozen_at !== undefined) d2.push(...frozenLandings(inp.batches, inp.branch, stampOf(plan.frozen_at)!));
  items.push({ id: '2', ok: d2.length === 0, title: `${inp.branch} 最新一批是绿的，最近一次演练是绿的并覆盖它，已知红为空或豁免有效`, details: d2 });

  // 3 and 5 — the run notes
  const d3: string[] = [];
  const d5: string[] = [];
  if (inp.unresolvedNotes === null) {
    d3.push('运行记录查不到');
    d5.push('运行记录查不到');
  } else {
    for (const n of inp.unresolvedNotes) {
      if (isManualCheckNote(n.title)) d5.push(`${n.work_item_id}：「${n.title}」还没有结论`);
      else d3.push(`${n.work_item_id}：「${n.title}」（${n.state}）`);
    }
    const open = new Set(inp.unresolvedNotes.map((n) => n.id));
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
        const rec = notes.find((n) => {
          const m = manualNoteRe.exec(trimSpace(n.title));
          return m !== null && `AC${m[1]!.replace(/^0+(?=[0-9])/, '')}` === ac;
        });
        if (rec === undefined) d5.push(`${label(it)} ${ac}：没有人工核对记录`);
        else if (open.has(rec.id) && !d5.some((s) => s.includes(rec.title))) d5.push(`${label(it)} ${ac}：还没有结论`);
      }
    }
  }
  items.push({ id: '3', ok: d3.length === 0, title: '没有未处理的待确认条目', details: d3 });

  // 4 — the rulings
  const d4 = rulingsProblems(inp.release.content ?? '', milestone, inp.statusOf);
  items.push({ id: '4', ok: d4.length === 0, title: '已定全部对账', details: d4 });

  items.push({ id: '5', ok: d5.length === 0, title: '人工核对项全部有结论', details: d5 });

  return { pass: items.every((i) => i.ok), items, blockers, batch, rehearsal, milestoneFinished };
}

/** The `## 发版门禁` section body for a result checked at `at` (RFC 3339). */
export function renderGateSection(r: GateResult, at: string): string {
  const lines = [`检查于 ${at}。第 1–5 项全部通过后转「待人回答」，由维护者确认发版（第 6 项）。`, ''];
  for (const it of r.items) {
    lines.push(`- ${it.ok ? '通过' : '不通过'} ${it.id}. ${it.title}`);
    for (const d of it.details) lines.push(`  - ${d}`);
  }
  if (r.batch.ok) lines.push('', `发版对象：批次 ${r.batch.batch}（${r.batch.result}，${r.batch.closed_at}）。`);
  if (r.rehearsal?.ok) lines.push(r.rehearsal.required ? `演练：${r.rehearsal.rehearsal}（green，${r.rehearsal.closed_at}）覆盖发版提交。` : `演练：${r.rehearsal.reason}。`);
  return lines.join('\n');
}

/** content with its `## 发版门禁` section replaced by body (appended when absent). */
export function replaceGateSection(content: string, body: string): string {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (trimSpace(lines[i]!) !== ReleaseGateHeading) continue;
    let j = i + 1;
    while (j < lines.length && !/^#{1,2} /.test(trimSpace(lines[j]!))) j++;
    const out = [...lines.slice(0, i + 1), '', ...trimSpace(body).split('\n')];
    if (j < lines.length) out.push('', ...lines.slice(j));
    else out.push('');
    return out.join('\n');
  }
  let b = content.replace(/\n+$/, '');
  if (b !== '') b += '\n\n';
  return b + ReleaseGateHeading + '\n\n' + trimSpace(body) + '\n';
}
