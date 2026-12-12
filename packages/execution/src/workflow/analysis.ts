// analysis.ts — the one definition of a work item's pre-submit analysis
// section (port of internal/common/workflow/analysis.go, polyforge#286
// dev.29 B1; polyforge#27, #72, #233): its heading and presence, the
// unconfirmed auto-analysis marker, the narrow write path's edits and the
// redo archive. Like hasAcceptance, hasAnalysis never judges what the
// section says. RE2 classes are spelled out as in acceptance.ts; the `s`
// of "analysis" folds to ſ (U+017F) as Go's (?i) folds it.

import type { ContentFacts } from '../../../contract/index.ts';
import { hasAcceptance } from './acceptance.ts';
import { trimRightASCII, trimSpace } from '../../../pf-core/src/gostd/text.ts';

/** `(?i)^##\s+(?:analysis\b|分析)` */
const analysisHeadingRe = /^##[\t\n\f\r ]+(?:[aA][nN][aA][lL][yY][sSſ][iI][sSſ]\b|分析)/;

/** endsSection: whether the trimmed line t ends the section (a heading of level one or two). */
function endsSection(t: string): boolean {
  return t.startsWith('# ') || t.startsWith('## ');
}

/** SectionEndingLine: the first line of draft that would end the analysis section once written into it. */
export function sectionEndingLine(draft: string): { line: string; found: boolean } {
  for (const l of draft.split('\n')) {
    const t = trimSpace(l);
    if (endsSection(t)) return { line: t, found: true };
  }
  return { line: '', found: false };
}

function isAnalysisHeading(line: string): boolean {
  return analysisHeadingRe.test(trimSpace(line));
}

/** analysisSection: the text of doc's first analysis section. */
function analysisSection(doc: string): { text: string; found: boolean } {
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

/** AnalysisText: the trimmed text of content's first analysis section (found false when none). */
export function analysisText(content: string): { text: string; found: boolean } {
  return analysisSection(content);
}

/** HasAnalysis: whether content's analysis section carries text. */
export function hasAnalysis(content: string): boolean {
  const { text, found } = analysisSection(content);
  return found && text !== '';
}

/** AutoAnalysisMarker: `<!-- pf:auto-analysis <task id> unconfirmed -->`. */
export function autoAnalysisMarker(taskID: string): string {
  return '<!-- pf:auto-analysis ' + taskID + ' unconfirmed -->';
}

/** `^<!--\s*pf:auto-analysis\s+\S+\s+unconfirmed\s*-->` */
const autoAnalysisMarkerRe = /^<!--[\t\n\f\r ]*pf:auto-analysis[\t\n\f\r ]+[^\t\n\f\r ]+[\t\n\f\r ]+unconfirmed[\t\n\f\r ]*-->/;
/** the same, capturing the token */
const autoAnalysisMarkerTokenRe = /^<!--[\t\n\f\r ]*pf:auto-analysis[\t\n\f\r ]+([^\t\n\f\r ]+)[\t\n\f\r ]+unconfirmed[\t\n\f\r ]*-->/;

/** AnalysisUnconfirmed: whether the analysis section still carries an unconfirmed marker. */
export function analysisUnconfirmed(content: string): boolean {
  const { text, found } = analysisSection(content);
  if (!found) return false;
  return text.split('\n').some((line) => autoAnalysisMarkerRe.test(trimSpace(line)));
}

/** ContentFactsOf: the three content checks in the work-item summary's wire shape. */
export function contentFactsOf(content: string): ContentFacts {
  return { acceptance: hasAcceptance(content), analysis: hasAnalysis(content), analysis_unconfirmed: analysisUnconfirmed(content) };
}

/**
 * ReplaceAnalysisSection: doc with its first analysis section's text
 * replaced by body (found: the section existed; a doc without one gains a
 * `## 分析` section at the end).
 */
export function replaceAnalysisSection(doc: string, body: string): { doc: string; found: boolean } {
  body = trimSpace(body);
  const lines = doc.split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!isAnalysisHeading(trimSpace(lines[i]!))) continue;
    let j = i + 1;
    while (j < lines.length && !endsSection(trimSpace(lines[j]!))) j++;
    const out = lines.slice(0, i + 1);
    if (body !== '') out.push('', ...body.split('\n'));
    if (j < lines.length) out.push('', ...lines.slice(j));
    return { doc: out.join('\n'), found: true };
  }
  let b = doc.replace(/\n+$/, '');
  if (b !== '') b += '\n';
  return { doc: b + '\n## 分析\n\n' + body + '\n', found: false };
}

/** `^#{1,6}\s*([1-7])[.、]\s*\S` and `^([1-7])[.、]\s*\S` */
const analysisItemHeadingRe = /^#{1,6}[\t\n\f\r ]*([1-7])[.、][\t\n\f\r ]*[^\t\n\f\r ]/;
const analysisItemPlainRe = /^([1-7])[.、][\t\n\f\r ]*[^\t\n\f\r ]/;

/** AnalysisItemCount: the highest top-level item number (1–7) the analysis section carries. */
export function analysisItemCount(content: string): number {
  const { text, found } = analysisSection(content);
  if (!found) return 0;
  let best = 0;
  for (const line of text.split('\n')) {
    for (const re of [analysisItemHeadingRe, analysisItemPlainRe]) {
      const m = re.exec(line);
      if (m !== null) {
        const n = Number(m[1]);
        if (n > best) best = n;
        break;
      }
    }
  }
  return best;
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

/** AnalysisArchiveHeading: the section a redo appends after the active analysis. */
export const AnalysisArchiveHeading = '## 历次分析';

/** AnalysisRedoPrefix prefixes a pending redo's request id in the marker. */
export const AnalysisRedoPrefix = 'redo_';

interface Span {
  start: number;
  end: number;
}

function analysisArchiveSpan(lines: string[]): Span | null {
  for (let i = 0; i < lines.length; i++) {
    if (trimSpace(lines[i]!) !== AnalysisArchiveHeading) continue;
    let inDetails = false;
    let j = i + 1;
    for (; j < lines.length; j++) {
      const t = trimSpace(lines[j]!);
      if (t.startsWith('<details')) {
        inDetails = true;
        continue;
      }
      if (t.startsWith('</details')) {
        inDetails = false;
        continue;
      }
      if (!inDetails && endsSection(t)) break;
    }
    return { start: i, end: j };
  }
  return null;
}

/** A refused analysis edit: `.message` is Go's error text. */
export class AnalysisError extends Error {}

function activeAnalysisSpan(lines: string[], archive: Span | null): Span | null {
  const found: Span[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (archive !== null && i >= archive.start && i < archive.end) continue;
    if (!isAnalysisHeading(lines[i]!)) continue;
    let j = i + 1;
    while (j < lines.length && !endsSection(trimSpace(lines[j]!))) j++;
    found.push({ start: i, end: j });
  }
  if (found.length === 0) return null;
  if (found.length > 1) throw new AnalysisError('the ticket carries more than one active analysis section — its old text has no clear boundary; tidy the ticket before redoing its analysis');
  const a = found[0]!;
  if (archive !== null && archive.start < a.start) throw new AnalysisError('the ticket\'s analysis archive precedes its active analysis section — tidy the ticket before redoing its analysis');
  return a;
}

function longestBacktickRun(s: string): number {
  let best = 0;
  let run = 0;
  for (const ch of s) {
    if (ch === '`') {
      run++;
      if (run > best) best = run;
    } else {
      run = 0;
    }
  }
  return best;
}

function archiveEntry(requestID: string, stamp: string, raw: string): string {
  const fence = '`'.repeat(Math.max(4, longestBacktickRun(raw) + 1));
  const body = raw.endsWith('\n') ? raw : raw + '\n';
  return '<!-- pf:analysis-archive ' + requestID + ' begin -->\n' +
    '<details>\n<summary>旧分析 · ' + stamp + ' · ' + requestID + '</summary>\n\n' +
    fence + 'markdown\n' + body + fence + '\n</details>\n' +
    '<!-- pf:analysis-archive ' + requestID + ' end -->';
}

function needsBlankBefore(lines: string[], next: string): boolean {
  if (lines.length === 0 || trimSpace(next) === '') return false;
  return trimSpace(lines[lines.length - 1]!) !== '';
}

/**
 * PrepareAnalysisRedo archives content's active analysis section verbatim
 * into AnalysisArchiveHeading and prefixes the active section with a
 * pending redo marker (a repeated request id changes nothing). Throws an
 * AnalysisError when the ticket's sections have no clear boundary.
 */
export function prepareAnalysisRedo(content: string, requestID: string, stamp: string): string {
  if (trimSpace(requestID) === '') throw new AnalysisError('analysis redo: the request id is required');
  const begin = '<!-- pf:analysis-archive ' + requestID + ' begin -->';
  if (content.includes(begin)) return content;
  const lines = content.split('\n');
  const archive = analysisArchiveSpan(lines);
  const active = activeAnalysisSpan(lines, archive);
  const marker = autoAnalysisMarker(requestID);
  if (active === null) {
    let b = content.replace(/\n+$/, '');
    if (b !== '') b += '\n';
    return b + '\n## 分析\n\n' + marker + '\n';
  }
  const raw = lines.slice(active.start, active.end).join('\n');
  const entry = archiveEntry(requestID, stamp, raw);
  const out = lines.slice(0, active.start + 1);
  out.push(marker);
  const body: string[] = [];
  for (const line of lines.slice(active.start + 1, active.end)) {
    if (autoAnalysisMarkerTokenRe.test(trimSpace(line))) continue;
    body.push(line);
  }
  if (body.length > 0) out.push('', ...body);
  if (archive !== null) {
    out.push(...lines.slice(active.end, archive.start));
    out.push(...lines.slice(archive.start, archive.end));
    if (needsBlankBefore(out, entry)) out.push('');
    out.push(...entry.split('\n'));
    const rest = lines.slice(archive.end);
    if (needsBlankBefore(out, rest[0] ?? '')) out.push('');
    out.push(...rest);
  } else {
    if (needsBlankBefore(out, AnalysisArchiveHeading)) out.push('');
    out.push(AnalysisArchiveHeading, '');
    out.push(...entry.split('\n'));
    const rest = lines.slice(active.end);
    if (needsBlankBefore(out, rest[0] ?? '')) out.push('');
    out.push(...rest);
  }
  return out.join('\n');
}

/** AnalysisRedoRequestID: the pending redo request id the section's marker carries. */
export function analysisRedoRequestID(content: string): { id: string; found: boolean } {
  const { text, found } = analysisSection(content);
  if (!found) return { id: '', found: false };
  for (const line of text.split('\n')) {
    const m = autoAnalysisMarkerTokenRe.exec(trimSpace(line));
    if (m !== null && m[1]!.startsWith(AnalysisRedoPrefix)) return { id: m[1]!, found: true };
  }
  return { id: '', found: false };
}
