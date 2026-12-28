import { trimRightASCII } from '@polyforge/kernel';
import { trimSpace } from '../whitespace.ts';

// A case-insensitive heading also accepts the long s (U+017F).
const analysisHeadingRe = /^##[\t\n\f\r ]+(?:[aA][nN][aA][lL][yY][sSſ][iI][sSſ]\b|分析)/;

/** The first section under heading, up to the next heading of level one or two; a line inside a code block is no heading. */
export function sectionSpan(lines: string[], heading: RegExp): { start: number; end: number } | null {
  let fenced = false;
  let start = -1;
  for (let i = 0; i < lines.length; i++) {
    const t = trimSpace(lines[i]!);
    if (/^(```|~~~)/.test(t)) fenced = !fenced;
    if (fenced) continue;
    if (start >= 0 && /^#{1,2} /.test(t)) return { start, end: i };
    if (start < 0 && heading.test(t)) start = i;
  }
  return start < 0 ? null : { start, end: lines.length };
}

export function isAnalysisHeading(line: string): boolean {
  return analysisHeadingRe.test(trimSpace(line));
}

/** Only the first analysis section counts; an unpaired code block mark above it does not hide it. */
export function analysisText(doc: string): { text: string; found: boolean } {
  const lines = doc.split('\n');
  const at = lines.findIndex(isAnalysisHeading);
  if (at < 0) return { text: '', found: false };
  const section = lines.slice(at);
  const { end } = sectionSpan(section, analysisHeadingRe)!;
  return { text: trimSpace(section.slice(1, end).map((line) => trimRightASCII(line, ' \t\r')).join('\n')), found: true };
}

export function hasAnalysis(content: string): boolean {
  const { text, found } = analysisText(content);
  return found && text !== '';
}
