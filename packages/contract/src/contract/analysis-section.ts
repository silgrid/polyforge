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

/** Only the first analysis section counts. */
export function analysisText(doc: string): { text: string; found: boolean } {
  let b = '';
  let found = false;
  for (const line of doc.split('\n')) {
    const t = trimSpace(line);
    if (!found) {
      found = isAnalysisHeading(t);
      continue;
    }
    if (endsSection(t)) break;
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

/** AutoAnalysisMarker: `<!-- pf:auto-analysis <task id> unconfirmed -->`. */
export function autoAnalysisMarker(taskID: string): string {
  return '<!-- pf:auto-analysis ' + taskID + ' unconfirmed -->';
}

/** `^<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->` */
const autoAnalysisMarkerRe = /^<!--[\t\n\f\r ]*pf:auto-analysis[\t\n\f\r ]+[^\t\n\f\r ]+[\t\n\f\r ]+unconfirmed[\t\n\f\r ]*-->/;

/** AnalysisUnconfirmed: whether the analysis section still carries an unconfirmed marker. */
export function analysisUnconfirmed(content: string): boolean {
  const { text, found } = analysisText(content);
  if (!found) return false;
  return text.split('\n').some((line) => autoAnalysisMarkerRe.test(trimSpace(line)));
}

/** ConfirmAnalysisSection: content with every unconfirmed marker line removed from its analysis section. */
export function confirmAnalysisSection(content: string): { content: string; changed: boolean } {
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!isAnalysisHeading(trimSpace(lines[i]!))) continue;
    let j = i + 1;
    while (j < lines.length && !endsSection(trimSpace(lines[j]!))) j++;
    const out = lines.slice(0, i + 1);
    let changed = false;
    for (const l of lines.slice(i + 1, j)) {
      if (autoAnalysisMarkerRe.test(trimSpace(l))) {
        changed = true;
        continue;
      }
      out.push(l);
    }
    out.push(...lines.slice(j));
    if (!changed) return { content, changed: false };
    return { content: out.join('\n'), changed: true };
  }
  return { content, changed: false };
}
