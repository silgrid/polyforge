import { trimSpace } from '../whitespace.ts';
import { analysisText } from './analysis-section.ts';

/** ListItemRe: `^ ?(?:[-*+]|[0-9]+[.)])\s+(.*)$` — a top-level list item and its text. */
export const ListItemRe = /^ ?(?:[-*+]|[0-9]+[.)])[\t\n\f\r ]+([^\n]*)$/;

const itemHeadingRe = /^###[\t ]+([1-9])\.[\t ]*\S/;
const subHeadingRe = /^###[\t ]/;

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
