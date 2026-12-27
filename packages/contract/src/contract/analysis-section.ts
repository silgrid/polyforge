import { trimRightASCII } from '@polyforge/kernel';
import { trimSpace } from '../whitespace.ts';

// Go's case-insensitive heading also accepts the long s (U+017F).
const analysisHeadingRe = /^##[\t\n\f\r ]+(?:[aA][nN][aA][lL][yY][sSſ][iI][sSſ]\b|分析)/;

/** endsSection: whether the trimmed line t ends the section (a heading of level one or two). */
export function endsSection(t: string): boolean {
  return t.startsWith('# ') || t.startsWith('## ');
}

export function isAnalysisHeading(line: string): boolean {
  return analysisHeadingRe.test(trimSpace(line));
}

/** Only the first analysis section counts; a heading inside a code block of it does not end it. */
export function analysisText(doc: string): { text: string; found: boolean } {
  let b = '';
  let found = false;
  let fenced = false;
  for (const line of doc.split('\n')) {
    const t = trimSpace(line);
    if (!found) {
      found = isAnalysisHeading(t);
      continue;
    }
    if (t.startsWith('```') || t.startsWith('~~~')) fenced = !fenced;
    if (!fenced && endsSection(t)) break;
    b += trimRightASCII(line, ' \t\r') + '\n';
  }
  if (!found) return { text: '', found: false };
  return { text: trimSpace(b), found: true };
}

/** HasAnalysis: whether content's analysis section carries text. */
export function hasAnalysis(content: string): boolean {
  const { text, found } = analysisText(content);
  return found && text !== '';
}
