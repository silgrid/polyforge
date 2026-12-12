// relations.ts — item 4's machine-read dependency line: `依赖：after #N[, after #M]` (or `依赖：无`), the work items
// this one must wait for. The station turns each into a blocks edge when the ticket is confirmed ready.

import { trimSpace } from '../gostd/text.ts';
import { reportItemLines } from '../../../execution/src/workflow/prep.ts';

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
