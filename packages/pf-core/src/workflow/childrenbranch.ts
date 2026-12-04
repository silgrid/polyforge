// childrenbranch.ts — the `children_branch` template (port of
// internal/common/workflow/childrenbranch.go, polyforge#286 dev.29 B1): a
// lane's declaration of the branch its work items' sub-tickets work on.

import { goQuote } from '../yaml/goquote.ts';

/** ChildrenSeqPlaceholder substitutes the parent's seq (a template must carry it). */
export const ChildrenSeqPlaceholder = '{seq}';
/** ChildrenProjectPlaceholder substitutes the parent's project name (optional). */
export const ChildrenProjectPlaceholder = '{project}';

/** childrenPlaceholder matches one {…} token of a template (`\{[^{}]*\}`). */
const childrenPlaceholder = /\{[^{}]*\}/g;

/**
 * ChildrenBranchTarget: the branch the template names for a parent of
 * project and seq (strings.NewReplacer: one left-to-right pass, the
 * earlier of the two placeholders winning at a position).
 */
export function childrenBranchTarget(template: string, seq: number | bigint, project: string): string {
  const seqText = BigInt(seq).toString();
  let out = '';
  let i = 0;
  while (i < template.length) {
    if (template.startsWith(ChildrenProjectPlaceholder, i)) {
      out += project;
      i += ChildrenProjectPlaceholder.length;
    } else if (template.startsWith(ChildrenSeqPlaceholder, i)) {
      out += seqText;
      i += ChildrenSeqPlaceholder.length;
    } else {
      out += template[i];
      i++;
    }
  }
  return out;
}

/**
 * childrenBranchDefect: the children_branch defect of value ("" when it is
 * a template of a legal branch name).
 */
export function childrenBranchDefect(value: string): string {
  for (const ph of value.match(childrenPlaceholder) ?? []) {
    if (ph !== ChildrenSeqPlaceholder && ph !== ChildrenProjectPlaceholder) {
      return `${ph} is not a placeholder of the template (only {seq} and {project})`;
    }
  }
  if (!value.includes(ChildrenSeqPlaceholder)) return 'the template carries no {seq} (the parent\'s seq) to substitute';
  const name = childrenBranchTarget(value, 1, 'proj');
  if (!validBranchName(name)) return `the substituted ${goQuote(name)} is not a legal git branch ref name`;
  return '';
}

/**
 * ValidBranchName: whether name is a branch name git takes, by
 * git-check-ref-format(1) --branch's rules.
 */
export function validBranchName(name: string): boolean {
  if (name === '' || name === 'HEAD' || name.startsWith('-') || name.endsWith('.') || name.endsWith('/') ||
    name.includes('..') || name.includes('@{')) return false;
  for (const ch of name) {
    const cp = ch.codePointAt(0)!;
    if (cp <= 0x20 || cp === 0x7f) return false;
    if ('~^:?*[\\'.includes(ch)) return false;
  }
  for (const comp of name.split('/')) {
    if (comp === '' || comp.startsWith('.') || comp.endsWith('.lock')) return false;
  }
  return true;
}
