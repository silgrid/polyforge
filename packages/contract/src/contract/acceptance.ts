// acceptance.ts — the one definition of a work item's acceptance section
// and whether a lane requires one (port of
// internal/common/workflow/acceptance.go): its
// heading, its criteria (with the step each names as its carrier, the
// `<criterion> — carried by <step id>` form) and its text.
//
// The Go regexps are RE2: `\s` is [\t\n\f\r ], `\b` an ASCII word boundary
// (a JS regexp without the u flag), `(?i)` folds case — spelled out here as
// character classes (none of these words holds a letter with a non-ASCII
// fold partner, k or s).

import { ListItemRe } from './prep-report.ts';
import { trimRightASCII } from '@polyforge/kernel';
import { trimSpace } from '../whitespace.ts';


/** `(?i)^##\s+(?:acceptance\b|验收)` */
const acceptanceHeadingRe = /^##[\t\n\f\r ]+(?:[aA][cC][cC][eE][pP][tT][aA][nN][cC][eE]\b|验收)/;
/** `^\[[ xX]\]\s*` */
const checkboxRe = /^\[[ xX]\][\t\n\f\r ]*/;
/** "^[*_`]*(?i:AC)([0-9]+)\b" */
const acTokenRe = /^[*_`]*[aA][cC]([0-9]+)\b/;
/** "(?i:\bcarried\s+by)\s+`?([a-z][a-z0-9-]{0,39})\b`?" */
const carrierRe = /\b[cC][aA][rR][rR][iI][eE][dD][\t\n\f\r ]+[bB][yY][\t\n\f\r ]+`?([a-z][a-z0-9-]{0,39})\b`?/;

/** IsAcceptanceHeading: whether line (trimmed) opens an acceptance section. */
export function isAcceptanceHeading(line: string): boolean {
  return acceptanceHeadingRe.test(trimSpace(line));
}

/** AcceptanceCriterion: one criterion — its id, its text (checkbox stripped) and its carrier step ("" = none). */
export interface AcceptanceCriterion {
  id: string;
  text: string;
  carrier: string;
}

/**
 * AcceptanceItems: the criterion ids of the list items under the first
 * acceptance heading of doc, or (whole) of every top-level list item; ids
 * null when there are none.
 */
export function acceptanceItems(doc: string, whole: boolean): { ids: string[] | null; found: boolean } {
  const { items, found } = acceptanceList(doc, whole);
  return { ids: items === null ? null : items.map((it) => it.id), found };
}

/** AcceptanceCriteria: the criteria of doc's first acceptance section with their carriers. */
export function acceptanceCriteria(doc: string): { items: AcceptanceCriterion[] | null; found: boolean } {
  const { items, found } = acceptanceList(doc, false);
  for (const it of items ?? []) {
    const m = carrierRe.exec(it.text);
    if (m !== null) it.carrier = m[1]!;
  }
  return { items, found };
}

/** acceptanceList: the one walk of an acceptance list (each item's id and text). */
function acceptanceList(doc: string, whole: boolean): { items: AcceptanceCriterion[] | null; found: boolean } {
  let items: AcceptanceCriterion[] | null = null;
  let inSection = whole;
  let found = whole;
  let fenced = false;
  let cont = false;
  let k = 0;
  for (const line of doc.split('\n')) {
    const trimmed = trimSpace(line);
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      fenced = !fenced;
      cont = false;
      continue;
    }
    if (fenced) continue;
    if (!whole) {
      if (isAcceptanceHeading(trimmed) && !found) {
        inSection = true;
        found = true;
        continue;
      }
      if (inSection && (trimmed.startsWith('# ') || trimmed.startsWith('## '))) inSection = false;
    }
    if (!inSection) continue;
    const m = ListItemRe.exec(trimRightASCII(line, ' \t\r'));
    if (m === null) {
      if (trimmed === '') {
        // a blank line keeps the item open
      } else if (items !== null && items.length > 0 && cont && (line[0] === ' ' || line[0] === '\t')) {
        items[items.length - 1]!.text += ' ' + trimmed;
      } else {
        cont = false;
      }
      continue;
    }
    cont = true;
    k++;
    const text = trimSpace(m[1]!).replace(checkboxRe, '');
    let id = `AC${k}`;
    const t = acTokenRe.exec(text);
    if (t !== null) {
      id = 'AC' + t[1]!.replace(/^0+/, '');
      if (id === 'AC') id = 'AC0';
    }
    (items ??= []).push({ id, text, carrier: '' });
  }
  return { items, found };
}

/** AcceptanceSection: the text of doc's first acceptance section (found false when none). */
export function acceptanceSection(doc: string): { text: string; found: boolean } {
  let b = '';
  let found = false;
  for (const line of doc.split('\n')) {
    const t = trimSpace(line);
    if (!found) {
      found = isAcceptanceHeading(t);
      continue;
    }
    if (t.startsWith('# ') || t.startsWith('## ')) break;
    b += trimRightASCII(line, ' \t\r') + '\n';
  }
  if (!found) return { text: '', found: false };
  return { text: trimSpace(b), found: true };
}

/** HasAcceptance: whether content's acceptance section lists at least one criterion. */
export function hasAcceptance(content: string): boolean {
  return (acceptanceItems(content, false).ids?.length ?? 0) > 0;
}

/** Whether one criterion names a command and its expected result, or is marked for a person to check. */
export function checkableCriterion(line: string): boolean {
  if (/人工核对/.test(line)) return true;
  return /\bproof[:：]|证明[:：]/i.test(line) && /\bexpect[:：]|期望[:：]|预期[:：]/i.test(line);
}

/** AcceptanceProblems: the criteria that are not checkable, one problem each; no criterion at all is one problem. */
export function acceptanceProblems(content: string): string[] {
  const { items } = acceptanceCriteria(content);
  if (items === null) return ['票里没有验收条件'];
  return items.filter((it) => !checkableCriterion(it.text)).map((it) => `${it.id} 没有写命令和预期（proof: …; expect: …），也没有标「人工核对」`);
}
