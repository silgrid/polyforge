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

/** What the page and the confirm verb still read of a report. */
export interface PrepReport {
  asks: PrepAsk[];
  /** item 9's suggested lane ('' = none) */
  lane: string;
}

const itemHeadingRe = /^###[\t ]+([1-9])\.[\t ]*\S/;
const subHeadingRe = /^###[\t ]/;
const askRe = /^\[([^\]]+)\][\t ]*(\S.*)$/;
const laneRe = /^建议车道[:：][\t ]*([a-z][a-z0-9-]{0,39})[\t ]*$/;

/** Splits an analysis section into its `###` subsections (item number, 0 = none, and body lines). */
function subsections(text: string): { item: number; lines: string[] }[] {
  const out: { item: number; lines: string[] }[] = [];
  let fenced = false;
  for (const raw of text.split('\n')) {
    const t = trimSpace(raw);
    if (t.startsWith('```') || t.startsWith('~~~')) fenced = !fenced;
    if (!fenced && subHeadingRe.test(t)) {
      out.push({ item: Number(itemHeadingRe.exec(t)?.[1] ?? 0), lines: [] });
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

/** ParsePrepReport: the questions (item 8) and the suggested lane (item 9) of content's analysis section. */
export function parsePrepReport(content: string): PrepReport {
  const r: PrepReport = { asks: [], lane: '' };
  for (const l of reportItemLines(content, 9)) if (r.lane === '') r.lane = laneRe.exec(trimSpace(l))?.[1] ?? '';
  for (const it of listItems(reportItemLines(content, 8))) {
    const m = askRe.exec(it);
    const trigger = trimSpace(m?.[1] ?? '');
    if (m !== null && PrepTriggers.includes(trigger)) r.asks.push({ trigger, text: trimSpace(m[2]!) });
  }
  return r;
}

/** The attrs key and value a work item filed for the analysis to suggest its lane carries. */
export const SuggestLaneAttr = 'prep_lane';
export const SuggestLaneValue = 'suggest';

/** The first section under heading; a line inside a code block is no heading. */
export function sectionSpan(lines: string[], heading: string): { start: number; end: number } | null {
  let fenced = false;
  for (let i = 0; i < lines.length; i++) {
    const t = trimSpace(lines[i]!);
    if (/^(```|~~~)/.test(t)) fenced = !fenced;
    if (fenced || t !== heading) continue;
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
