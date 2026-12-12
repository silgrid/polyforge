// analysisfacts.ts — the two facts an analysis report states about its work item, as AIHub keeps them: item 1's
// 组件 line (the components touched, "<repo>:<component>") and its 底层 line (whether the change is foundational).
// A report that does not state both plainly yields no facts: scheduling trusts them, so a guess is worse than none.

import { trimSpace } from '../../../pf-core/src/gostd/text.ts';
import { analysisText } from '../../../pf-core/src/workflow/analysis.ts';
import { parsePrepReport, reportItemLines } from '../../../pf-core/src/workflow/prep.ts';

/** What the report states; the shape of the AIHub analysis-facts write. */
export interface ReportedFacts {
  components: string[];
  foundational: boolean;
}

export type AnalysisFactsReading = { ok: true; facts: ReportedFacts } | { ok: false; why: string };

const componentsLineRe = /^组件[:：][\t ]*([0-9]+)[\t ]*个[\t ]*(?:[（(](.*)[）)])?/;
const foundationalLineRe = /^底层[:：][\t ]*(\S)/;
// Must agree with AIHub's check of one entry (internal/aihub/core/analysisfacts.go): AIHub refuses the whole write
// over one bad name, so a bad name is caught here and logged instead.
const componentRe = /^[^\s:\p{C}]{1,128}:[^\s:\p{C}]{1,128}$/u;

/** AnalysisFactsOf: content's report read for its components and foundational facts, or why it states none. */
export function analysisFactsOf(content: string): AnalysisFactsReading {
  const { text, found } = analysisText(content);
  if (!found || trimSpace(text) === '') return { ok: false, why: 'no `## 分析` section' };
  const repos = [...new Set(parsePrepReport(content).paths.map((p) => p.repo))];
  let listed: string[] | null = null;
  const verdicts = new Set<string>();
  for (const raw of reportItemLines(content, 1)) {
    const t = trimSpace(raw);
    const c = componentsLineRe.exec(t);
    if (c !== null) {
      const names = (c[2] ?? '').split(/[、,，]/).map((v) => trimSpace(v).replace(/^`|`$/g, '')).filter((v) => v !== '');
      if (names.length === 0 && Number(c[1]) > 0) return { ok: false, why: `item 1's 组件 line counts ${c[1]} but names none` };
      listed = [...(listed ?? []), ...names];
    }
    const f = foundationalLineRe.exec(t);
    if (f !== null) verdicts.add(f[1]!);
  }
  if (listed === null) return { ok: false, why: "item 1 has no 组件 line" };
  if (verdicts.size === 0) return { ok: false, why: "item 1 has no 底层 line" };
  if (verdicts.size > 1 || !(verdicts.has('是') || verdicts.has('否'))) return { ok: false, why: "item 1's 底层 line is not one 是 or 否" };
  const out = new Set<string>();
  for (const name of listed) {
    let full = name;
    if (!name.includes(':')) {
      if (repos.length !== 1) return { ok: false, why: `component ${name} names no repository and the expected paths name ${repos.length} repositories` };
      full = repos[0] + ':' + name;
    }
    if (!componentRe.test(full)) return { ok: false, why: `component ${full} is not <repo>:<component>` };
    out.add(full);
  }
  return { ok: true, facts: { components: [...out].sort(), foundational: verdicts.has('是') } };
}
