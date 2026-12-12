import { trimSpace } from '../whitespace.ts';

/** The shipped release lane: the one bundle a version ticket is bound to, at the maintainer's confirmation only. */
export const ReleaseBundle = 'release';
/** The attrs key of a version ticket: `{milestone, cutoff_at?, next?, frozen_at?}`. */
export const ReleaseAttr = 'release';

const rfc3339Re = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]+)?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

/** An RFC 3339 stamp with a zone as epoch milliseconds; null for anything else (a stamp without a zone is no instant). */
export function stampOf(v: unknown): number | null {
  if (typeof v !== 'string' || !rfc3339Re.test(v)) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) ? null : t;
}

export function objectAt(attrs: Record<string, unknown> | null | undefined, key: string): Record<string, unknown> | null {
  const v = attrs?.[key];
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

export function nonEmpty(v: unknown): v is string {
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

export interface BatchChoice {
  ok: boolean;
  code: string;
  reason: string;
  batch: string;
  result: string;
  main: Record<string, string>;
  closed_at: string;
}

export interface RehearsalChoice {
  /** false: the branch carries no rehearsal record, so the project does not rehearse and nothing is required */
  required: boolean;
  ok: boolean;
  code: string;
  reason: string;
  rehearsal: string;
  closed_at: string;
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
