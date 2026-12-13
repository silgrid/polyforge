import { createHash } from 'node:crypto';
import { trimSpace } from '../../../pf-core/src/gostd/text.ts';
import { acceptanceCriteria, acceptanceSection } from '@polyforge/contract/host';
import { analysisText, sectionSpan, type PrepReport, type WaitingEntry } from '../../../contract/index.ts';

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

/** A dependency edge's blocker that can no longer finish (failed or canceled): the downstream needs a person. */
export function deadPredecessors(waiting: readonly WaitingEntry[] | null | undefined): WaitingEntry[] {
  return (waiting ?? []).filter((w) => (w.via ?? '') === '' && (w.status === 'failed' || w.status === 'canceled'));
}
