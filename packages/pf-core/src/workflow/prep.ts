// prep.ts — the mechanical half of a work item's preparation: reading the analysis report's fixed items, the size
// that calls for a reviewed plan, whether each acceptance criterion is checkable, the plan review's verdict, the
// goal-and-acceptance fingerprint a running work item is compared against, and the dependency cascade. Every
// judgment here is a parse of what the report or the ticket says; nothing asks a model.

import { createHash } from 'node:crypto';
import { trimSpace } from '../gostd/text.ts';
import { acceptanceCriteria, acceptanceSection, ListItemRe } from './acceptance.ts';
import { analysisText } from './analysis.ts';

/** The triggers an analysis may cite for a question it puts to a person (one per question). */
export const PrepTriggers: readonly string[] = Object.freeze(['与已有裁定冲突', '改变产品行为', '删除数据或对外写入', '凭据或权限', '验收写不清']);

/** The reasons the station adds to the question list on its own reading of the ticket. */
export const TriggerPredecessor = '前置票取消或失败';
export const TriggerApproval = '立项同意';
export const TriggerConfirmPlan = '要求过目方案';
export const TriggerPlanReview = '方案审查未通过';
export const TriggerReport = '分析报告不完整';
export const TriggerLaneConflict = '车道条件冲突';
export const TriggerConfirmLane = '确认车道';

/** A plan and its independent review are required above this many files (new plus modified, all repositories)… */
export const PlanFilesOver = 20;
/** …or from this many components on. */
export const PlanComponentsAtLeast = 3;

/** One question the report puts to a person. */
export interface PrepAsk {
  trigger: string;
  text: string;
}

/** What a report says, as far as the station acts on it. */
export interface PrepReport {
  /** the numbered items present (1–9) */
  items: number[];
  /** new plus modified files over every estimate line; null when the report has none */
  files: number | null;
  components: number | null;
  asks: PrepAsk[];
  /** item 2's acceptance lines by criterion id */
  acceptance: Map<string, string>;
  /** the `### 方案` subsection ('' = none) */
  plan: string;
  /** item 1's 涉及路径 lines: each expected path with its repository */
  paths: { repo: string; path: string }[];
  /** item 9's suggested lane ('' = none) */
  lane: string;
  /** item 9's reason for it */
  laneReason: string;
  /** why the report cannot be acted on mechanically (empty = it can) */
  problems: string[];
}

const itemHeadingRe = /^###[\t ]+([1-9])\.[\t ]*\S/;
const subHeadingRe = /^###[\t ]+(.*)$/;
const estimateRe = /^估算：\S.*? 新增 ([0-9]+) 个文件、修改 ([0-9]+) 个文件、单元 ([0-9]+) 个$/;
const componentsRe = /^组件：([0-9]+) 个/;
const askRe = /^\[([^\]]+)\][\t ]*(\S.*)$/;
const pathsRe = /^涉及路径[:：][\t ]*(.*)$/;
const laneRe = /^建议车道[:：][\t ]*([a-z][a-z0-9-]{0,39})[\t ]*$/;
const acIdRe = /^[*_`]*[aA][cC]([0-9]+)\b/;

/** The report items the station needs before it can act (the others are for the people and the build). */
const requiredItems = [1, 2, 7, 8, 9];

/** Splits an analysis section into its `###` subsections (title → body lines). */
function subsections(text: string): { title: string; item: number; lines: string[] }[] {
  const out: { title: string; item: number; lines: string[] }[] = [];
  let fenced = false;
  for (const raw of text.split('\n')) {
    const t = trimSpace(raw);
    if (t.startsWith('```') || t.startsWith('~~~')) fenced = !fenced;
    const h = fenced ? null : subHeadingRe.exec(t);
    if (h !== null && !t.startsWith('####')) {
      const m = itemHeadingRe.exec(t);
      out.push({ title: trimSpace(h[1]!), item: m === null ? 0 : Number(m[1]), lines: [] });
      continue;
    }
    if (out.length > 0) out[out.length - 1]!.lines.push(raw);
  }
  return out;
}

/** ReportItemLines: the body lines of item n of content's analysis report ([] when the section or the item is absent). */
export function reportItemLines(content: string, n: number): string[] {
  const { text, found } = analysisText(content);
  if (!found) return [];
  return subsections(text).filter((s) => s.item === n).flatMap((s) => s.lines);
}

/** The list items of lines (each item's text, continuation lines not joined). */
function listItems(lines: string[]): string[] {
  const out: string[] = [];
  for (const l of lines) {
    const m = ListItemRe.exec(l.replace(/\s+$/, ''));
    if (m !== null) out.push(trimSpace(m[1]!));
  }
  return out;
}

/** ParsePrepReport: content's analysis section read as the fixed report. */
export function parsePrepReport(content: string): PrepReport {
  const r: PrepReport = { items: [], files: null, components: null, asks: [], acceptance: new Map(), plan: '', paths: [], lane: '', laneReason: '', problems: [] };
  const { text, found } = analysisText(content);
  if (!found || text === '') {
    r.problems.push('没有 `## 分析` 一节');
    return r;
  }
  const subs = subsections(text);
  for (const s of subs) {
    if (s.item > 0 && !r.items.includes(s.item)) r.items.push(s.item);
    if (s.item === 0 && s.title === '方案') r.plan = trimSpace(s.lines.join('\n'));
  }
  r.items.sort((a, b) => a - b);
  for (const n of requiredItems) if (!r.items.includes(n)) r.problems.push(`缺第 ${n} 项`);
  const body = (n: number): string[] => subs.filter((s) => s.item === n).flatMap((s) => s.lines);
  for (const l of body(1)) {
    const t = trimSpace(l);
    const e = estimateRe.exec(t);
    if (e !== null) r.files = (r.files ?? 0) + Number(e[1]) + Number(e[2]);
    const c = componentsRe.exec(t);
    if (c !== null) r.components = Math.max(r.components ?? 0, Number(c[1]));
    const pm = pathsRe.exec(t);
    if (pm !== null) {
      for (const one of pm[1]!.split(/[,，、]/)) {
        const v = trimSpace(one).replace(/^`|`$/g, '');
        if (v === '') continue;
        const at = v.indexOf(':');
        if (at <= 0 || at === v.length - 1) r.problems.push(`第 1 项的涉及路径「${v}」不是 <仓库>:<路径>`);
        else r.paths.push({ repo: v.slice(0, at), path: v.slice(at + 1) });
      }
    }
  }
  if (r.items.includes(1)) {
    if (r.files === null) r.problems.push('第 1 项缺估算行');
    if (r.components === null) r.problems.push('第 1 项缺「组件：N 个」一行');
    if (r.paths.length === 0) r.problems.push('第 1 项缺「涉及路径：」一行');
  }
  if (r.items.includes(9)) {
    const lines = body(9).map((l) => trimSpace(l)).filter((l) => l !== '');
    for (const l of lines) {
      const m = laneRe.exec(l);
      if (m !== null && r.lane === '') r.lane = m[1]!;
    }
    if (r.lane === '') r.problems.push('第 9 项缺「建议车道：<车道名>」一行');
    else r.laneReason = trimSpace(lines.filter((l) => !laneRe.test(l)).join(' '));
  }
  for (const it of listItems(body(2))) {
    const m = acIdRe.exec(it);
    if (m !== null) r.acceptance.set('AC' + (m[1]!.replace(/^0+/, '') || '0'), it);
  }
  for (const it of listItems(body(8))) {
    const m = askRe.exec(it);
    if (m === null) {
      r.problems.push(`第 8 项的问题没有标注触发：${it}`);
      continue;
    }
    const trigger = trimSpace(m[1]!);
    if (!PrepTriggers.includes(trigger)) {
      r.problems.push(`第 8 项的触发「${trigger}」不在清单里`);
      continue;
    }
    r.asks.push({ trigger, text: trimSpace(m[2]!) });
  }
  return r;
}

/** AnalysisWaived: whether the analysis section is a person's dated waiver (「免分析（<date>，<who>）」) rather than a report. */
export function analysisWaived(content: string): boolean {
  const { text, found } = analysisText(content);
  return found && /^免分析[（(]/.test(text);
}

/** A lane's `fits` as the check reads it (pf-core workflow LaneFits). */
export interface FitsSpec {
  confPaths: string;
  paths: string[] | null;
  maxFiles: number | bigint;
}

/** A glob over repository-relative paths: ** crosses directories, * and ? do not. */
function globRe(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*' && glob[i + 1] === '*') {
      re += '.*';
      i++;
      if (glob[i + 1] === '/') i++;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$');
}

/** Whether path lies inside a declared path (the path itself, or anything under it). */
function under(path: string, declared: string): boolean {
  const d = declared.replace(/\/+$/, '');
  return path === d || path.startsWith(d + '/');
}

/**
 * LaneFitProblems: why the expected change does not fit a lane's fits ([] = it fits). confPaths answers a repository's
 * paths declared under the conf key (null = the repository is not here to read: it is not judged).
 */
export function laneFitProblems(fits: FitsSpec | null, r: Pick<PrepReport, 'paths' | 'files'>, confPaths: (repo: string, key: string) => string[] | null): string[] {
  if (fits === null) return [];
  const out: string[] = [];
  const most = Number(fits.maxFiles);
  if (most > 0 && (r.files ?? 0) > most) out.push(`改动 ${r.files ?? 0} 个文件，超过车道的上限 ${most}`);
  for (const p of r.paths) {
    if (fits.paths !== null && fits.paths.length > 0 && !fits.paths.some((g) => globRe(g).test(p.path))) {
      out.push(`${p.repo}:${p.path} 不在车道声明的路径（${fits.paths.join('、')}）里`);
      continue;
    }
    if (fits.confPaths !== '') {
      const declared = confPaths(p.repo, fits.confPaths);
      if (declared === null) continue;
      if (!declared.some((d) => under(p.path, d))) out.push(`${p.repo}:${p.path} 不在仓库 ${p.repo} 用 ${fits.confPaths} 声明的路径里`);
    }
  }
  return out;
}

/** ConfDeclared: the values a verify-scope conf text declares under key (one per line; comments and blanks skipped). */
export function confDeclared(conf: string, key: string): string[] {
  const out: string[] = [];
  for (const line of conf.split('\n')) {
    const t = trimSpace(line);
    if (t === '' || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq <= 0 || trimSpace(t.slice(0, eq)) !== key) continue;
    const v = trimSpace(t.slice(eq + 1));
    if (v !== '') out.push(v);
  }
  return out;
}

/** The attrs key and value a work item filed for the analysis to suggest its lane carries. */
export const SuggestLaneAttr = 'prep_lane';
export const SuggestLaneValue = 'suggest';

/** PlanRequired: whether the report's size calls for a plan and its independent review. */
export function planRequired(r: PrepReport): boolean {
  return (r.files ?? 0) > PlanFilesOver || (r.components ?? 0) >= PlanComponentsAtLeast;
}

/** Whether one acceptance line names a command and an observable result, or is marked for a person to check. */
export function checkableCriterion(line: string): boolean {
  if (/人工核对/.test(line)) return true;
  const proof = /\bproof[:：]|证明[:：]/i.test(line);
  const expect = /\bexpect[:：]|期望[:：]|预期[:：]/i.test(line);
  return proof && expect;
}

/** Whether a criterion says it changes behaviour, so its check must be able to fail before the change. */
export function canFailMarked(line: string): boolean {
  return /\[能失败\]/.test(line);
}

/** The capabilities a criterion says its check needs (`[需要能力: X]`). */
export function neededCapabilities(line: string): string[] {
  const out: string[] = [];
  for (const m of line.matchAll(/\[需要能力[:：][\t ]*([^\]]+)\]/g)) out.push(trimSpace(m[1]!));
  return out;
}

/**
 * AcceptanceProblems: the ticket's criteria that are not checkable — neither the criterion itself nor the report's
 * item 2 line for it names a command and an observable result (or marks it for a person). A ticket without a
 * criterion is one problem.
 */
export function acceptanceProblems(content: string, r: PrepReport): string[] {
  const { items } = acceptanceCriteria(content);
  if (items === null || items.length === 0) return ['票里没有验收条件'];
  const out: string[] = [];
  for (const it of items) {
    if (checkableCriterion(it.text)) continue;
    const line = r.acceptance.get(it.id);
    if (line !== undefined && checkableCriterion(line)) continue;
    out.push(`${it.id} 没有写成「动作 + 精确命令 + 可观察结果」（也没有标「需要人工核对」）`);
  }
  return out;
}

/** Whether the ticket asks to see the plan before it is ready (`confirm_plan: true`). */
export function confirmPlanAsked(content: string): boolean {
  return /^[\t ]*[-*]?[\t ]*`?confirm_plan:[\t ]*true`?[\t ]*$/m.test(content);
}

/** Every replan block's reason opens with it: the runtime closes such a blocked workflow to draft, not parked. */
export const ReplanReasonPrefix = 'replan: ';

/** Whether a blocked workflow's reason is a replan. */
export function isReplanBlock(reason: string | null | undefined): boolean {
  return (reason ?? '').startsWith(ReplanReasonPrefix);
}

/** SpecFingerprint: what a running work item is compared against — its goal and its acceptance section, blank-insensitive. */
export function specFingerprint(goal: string, content: string): string {
  const norm = (s: string): string => s.split('\n').map((l) => trimSpace(l)).filter((l) => l !== '').join('\n');
  const acc = acceptanceSection(content).text;
  return createHash('sha256').update(norm(goal) + '\n\u0000\n' + norm(acc)).digest('hex');
}

/** The section the independent plan review writes. */
export const PlanReviewHeading = '## 方案审查';

/** The marker heading every plan review write: the task and the review round. */
export function planReviewMarker(taskID: string, round: number): string {
  return `<!-- pf:plan-review ${taskID} round ${round} -->`;
}

const planReviewMarkerRe = /^<!--[\t ]*pf:plan-review[\t ]+\S+[\t ]+round[\t ]+([0-9]+)[\t ]*-->/;
const verdictRe = /^结论[:：][\t ]*(通过|改后通过|退回)/;

/** The plan review a ticket carries: its round (0 = none) and verdict ('' = none yet). */
export interface PlanReview {
  round: number;
  verdict: '' | 'pass' | 'revise' | 'reject';
  text: string;
}

function sectionSpan(lines: string[], heading: string): { start: number; end: number } | null {
  for (let i = 0; i < lines.length; i++) {
    if (trimSpace(lines[i]!) !== heading) continue;
    let j = i + 1;
    while (j < lines.length && !/^#{1,2} /.test(trimSpace(lines[j]!))) j++;
    return { start: i, end: j };
  }
  return null;
}

/** PlanReviewOf: the plan review section of content. */
export function planReviewOf(content: string): PlanReview {
  const lines = content.split('\n');
  const span = sectionSpan(lines, PlanReviewHeading);
  if (span === null) return { round: 0, verdict: '', text: '' };
  let round = 0;
  let verdict: PlanReview['verdict'] = '';
  const body = lines.slice(span.start + 1, span.end);
  for (const l of body) {
    const t = trimSpace(l);
    const m = planReviewMarkerRe.exec(t);
    if (m !== null) round = Number(m[1]);
    const v = verdictRe.exec(t);
    if (v !== null && verdict === '') verdict = v[1] === '通过' ? 'pass' : v[1] === '改后通过' ? 'revise' : 'reject';
  }
  return { round, verdict, text: trimSpace(body.join('\n')) };
}

/** ReplacePlanReviewSection: content with its plan review section's body replaced (appended at the end when absent). */
export function replacePlanReviewSection(content: string, body: string): string {
  const lines = content.split('\n');
  const span = sectionSpan(lines, PlanReviewHeading);
  const b = trimSpace(body);
  if (span === null) {
    let head = content.replace(/\n+$/, '');
    if (head !== '') head += '\n';
    return head + '\n' + PlanReviewHeading + '\n\n' + b + '\n';
  }
  const out = lines.slice(0, span.start + 1);
  out.push('', ...b.split('\n'));
  if (span.end < lines.length) out.push('', ...lines.slice(span.end));
  return out.join('\n');
}

/** DropPlanReviewSection: content without its plan review section (a redone analysis is reviewed afresh). */
export function dropPlanReviewSection(content: string): string {
  const lines = content.split('\n');
  const span = sectionSpan(lines, PlanReviewHeading);
  if (span === null) return content;
  const out = [...lines.slice(0, span.start), ...lines.slice(span.end)];
  return out.join('\n').replace(/\n{3,}/g, '\n\n');
}

/** The section a person's answers and the accepted recommendations go to. */
export const DecidedHeading = '## 已定';

/** AppendDecided: content with lines appended to its first `## 已定` section (created before `## 分析` when absent). */
export function appendDecided(content: string, add: string): string {
  const a = trimSpace(add);
  if (a === '') return content;
  const lines = content.split('\n');
  const span = sectionSpan(lines, DecidedHeading);
  if (span !== null) {
    let end = span.end;
    while (end > span.start + 1 && trimSpace(lines[end - 1]!) === '') end--;
    const out = [...lines.slice(0, end), ...a.split('\n')];
    if (span.end < lines.length) out.push('', ...lines.slice(span.end));
    return out.join('\n');
  }
  const at = lines.findIndex((l) => /^##[\t ]+(分析|[aA]nalysis)/.test(trimSpace(l)));
  const block = [DecidedHeading, '', ...a.split('\n'), ''];
  if (at < 0) {
    let head = content.replace(/\n+$/, '');
    if (head !== '') head += '\n';
    return head + '\n' + block.join('\n');
  }
  return [...lines.slice(0, at), ...block, ...lines.slice(at)].join('\n');
}

/** RecommendationsAsDecided: the asks of a report as decided lines, each taking its recommendation. */
export function recommendationsAsDecided(r: PrepReport, stamp: string, who: string): string {
  if (r.asks.length === 0) return '';
  return r.asks.map((a) => `- 按建议（${stamp}，${who}）：${a.text}`).join('\n');
}

/** One `waiting_for` entry as the AIHub lists it. */
export interface WaitingEntry {
  slug: string;
  status: string;
  via?: string;
}

/** A dependency edge's blocker that can no longer finish (failed or canceled): the downstream needs a person. */
export function deadPredecessors(waiting: readonly WaitingEntry[] | null | undefined): WaitingEntry[] {
  return (waiting ?? []).filter((w) => (w.via ?? '') === '' && (w.status === 'failed' || w.status === 'canceled'));
}

/** The derived 「前置被搁置」 flag: the dependency edges whose blocker is parked. */
export function parkedPredecessors(waiting: readonly WaitingEntry[] | null | undefined): WaitingEntry[] {
  return (waiting ?? []).filter((w) => (w.via ?? '') === '' && w.status === 'parked');
}

/** One cascade move: a ready work item whose blocker failed or was canceled goes to needs_owner. */
export interface CascadeMove {
  id: string;
  slug: string;
  updatedAt: string;
  blockers: WaitingEntry[];
}

/** CascadeMoves: the ready rows of a list whose dependency blocker can no longer finish. */
export function cascadeMoves(rows: readonly { id: string; slug: string; status: string; updated_at?: string; waiting_for?: WaitingEntry[] | null }[]): CascadeMove[] {
  const out: CascadeMove[] = [];
  for (const r of rows) {
    if (r.status !== 'ready') continue;
    const dead = deadPredecessors(r.waiting_for);
    if (dead.length > 0) out.push({ id: r.id, slug: r.slug, updatedAt: r.updated_at ?? '', blockers: dead });
  }
  return out;
}

/** The comment a cascade move leaves: what happened and the three ways on. */
export function cascadeComment(m: CascadeMove): string {
  const what = m.blockers.map((b) => `${b.slug}（${b.status === 'failed' ? '失败' : '已取消'}）`).join('、');
  return `前置票 ${what} 不会再完成，本票转为待人回答。三个出口：解除依赖继续（pf file dep rm <前置> ${m.slug}，再 pf file analysis confirm ${m.slug}）；一起取消（pf cancel ${m.slug}）；改方案（pf file analysis answer ${m.slug} --content …）。`;
}
