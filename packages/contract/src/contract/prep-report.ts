import { trimSpace } from '../whitespace.ts';
import { analysisText } from './analysis-section.ts';

/** ListItemRe: `^ ?(?:[-*+]|[0-9]+[.)])\s+(.*)$` — a top-level list item and its text. */
export const ListItemRe = /^ ?(?:[-*+]|[0-9]+[.)])[\t\n\f\r ]+([^\n]*)$/;

/** The triggers an analysis may cite for a question it puts to a person (one per question). */
export const PrepTriggers: readonly string[] = Object.freeze(['与已有裁定冲突', '改变产品行为', '删除数据或对外写入', '凭据或权限', '验收写不清']);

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

/** The attrs key and value a work item filed for the analysis to suggest its lane carries. */
export const SuggestLaneAttr = 'prep_lane';
export const SuggestLaneValue = 'suggest';

export function sectionSpan(lines: string[], heading: string): { start: number; end: number } | null {
  for (let i = 0; i < lines.length; i++) {
    if (trimSpace(lines[i]!) !== heading) continue;
    let j = i + 1;
    while (j < lines.length && !/^#{1,2} /.test(trimSpace(lines[j]!))) j++;
    return { start: i, end: j };
  }
  return null;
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

/** The derived 「前置被搁置」 flag: the dependency edges whose blocker is parked. */
export function parkedPredecessors(waiting: readonly WaitingEntry[] | null | undefined): WaitingEntry[] {
  return (waiting ?? []).filter((w) => (w.via ?? '') === '' && w.status === 'parked');
}


const dependencyLineRe = /^(?:[-*][\t ]+)?`?依赖[:：][\t ]*(.*?)`?$/;
const afterRe = /^after[\t ]+([^\s#]*)#([0-9]+)$/;

/** AfterDependenciesOf: the slugs (`<project>#<seq>`) item 4's 依赖 lines name after, in order, each once. */
export function afterDependenciesOf(content: string, project: string): string[] {
  const out: string[] = [];
  for (const raw of reportItemLines(content, 4)) {
    const m = dependencyLineRe.exec(trimSpace(raw));
    if (m === null) continue;
    for (const part of m[1]!.split(/[,，、;；]/)) {
      const a = afterRe.exec(trimSpace(part));
      // only this project's work items: an edge across projects is not the analysis's to write
      if (a === null || (a[1] !== '' && a[1] !== project)) continue;
      const slug = project + '#' + a[2];
      if (!out.includes(slug)) out.push(slug);
    }
  }
  return out;
}
