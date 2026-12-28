import { trimRightASCII } from '@polyforge/kernel';
import { trimSpace } from '../whitespace.ts';

const analysisHeadingRe = /^##[\t\n\f\r ]+(?:[aA][nN][aA][lL][yY][sSſ][iI][sSſ]\b|分析)/;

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
