// change-scope.ts — item 1 (改动范围) of a ticket's `## 分析`: the expected paths, the estimate, and the two facts
// AIHub schedules by (the components touched, whether the change is foundational). A scope with problems is never
// acted on: scheduling trusts the facts, so a guess is worse than none.

import { trimSpace } from '../whitespace.ts';
import { reportItemLines } from './prep-report.ts';

export interface ChangeScope {
  /** the 涉及路径 lines: each expected path with its repository */
  paths: { repo: string; path: string }[];
  /** new plus modified files over every 估算 line */
  files: number;
  /** "<repo>:<component>", sorted, each once */
  components: string[];
  foundational: boolean;
  /** why it cannot be read, one per line that is missing or malformed (empty = it can) */
  problems: string[];
}

const estimateRe = /^估算：\S.*? 新增 ([0-9]+) 个文件、修改 ([0-9]+) 个文件、单元 ([0-9]+) 个$/;
const componentsRe = /^组件[:：][\t ]*([0-9]+)[\t ]*个[\t ]*(?:[（(](.*)[）)])?/;
const foundationalRe = /^底层[:：][\t ]*(\S)/;
const pathsRe = /^涉及路径[:：][\t ]*(.*)$/;
// Must agree with AIHub's check of one entry (internal/aihub/core/analysisfacts.go): it refuses the whole write over
// one bad name.
const componentRe = /^[^\s:\p{C}]{1,128}:[^\s:\p{C}]{1,128}$/u;

const names = (list: string): string[] => list.split(/[,，、]/).map(v => trimSpace(v).replace(/^`|`$/g, '')).filter(v => v !== '');

/** ChangeScopeOf: content's change scope, with everything wrong with it. */
export function changeScopeOf(content: string): ChangeScope {
  const scope: ChangeScope = { paths: [], files: 0, components: [], foundational: false, problems: [] };
  const { problems } = scope;
  const lines = reportItemLines(content, 1).map(trimSpace);
  if (lines.every(l => l === '')) {
    problems.push('`## 分析` 里没有「### 1. 改动范围」');
    return scope;
  }
  let estimated = false;
  let listed: string[] | null = null;
  const verdicts = new Set<string>();
  for (const line of lines) {
    const estimate = estimateRe.exec(line);
    if (estimate !== null) {
      estimated = true;
      scope.files += Number(estimate[1]) + Number(estimate[2]);
    }
    for (const v of names(pathsRe.exec(line)?.[1] ?? '')) {
      const at = v.indexOf(':');
      if (at <= 0 || at === v.length - 1) problems.push(`改动范围的涉及路径「${v}」不是 <仓库>:<路径>`);
      else scope.paths.push({ repo: v.slice(0, at), path: v.slice(at + 1) });
    }
    const component = componentsRe.exec(line);
    if (component !== null) {
      const named = names(component[2] ?? '');
      if (named.length === 0 && Number(component[1]) > 0) problems.push(`改动范围的「组件：」写了 ${component[1]} 个，没有写名字`);
      listed = [...(listed ?? []), ...named];
    }
    const foundational = foundationalRe.exec(line);
    if (foundational !== null) verdicts.add(foundational[1]!);
  }
  if (!estimated) problems.push('改动范围缺「估算：<仓库> 新增 N 个文件、修改 N 个文件、单元 N 个」一行');
  if (scope.paths.length === 0) problems.push('改动范围缺「涉及路径：<仓库>:<路径>」一行');
  if (listed === null) problems.push('改动范围缺「组件：N 个（<仓库>:<组件>）」一行');
  if (verdicts.size !== 1 || !(verdicts.has('是') || verdicts.has('否'))) problems.push('改动范围缺「底层：是／否」一行，或写得不一致');
  scope.foundational = verdicts.has('是');
  const repos = [...new Set(scope.paths.map(p => p.repo))];
  const components = new Set<string>();
  for (const name of listed ?? []) {
    const full = name.includes(':') || repos.length !== 1 ? name : repos[0] + ':' + name;
    if (componentRe.test(full)) components.add(full);
    else if (repos.length > 0 || name.includes(':')) problems.push(`组件「${name}」不是 <仓库>:<组件>（涉及路径只有一个仓库时才能省略仓库）`);
  }
  scope.components = [...components].sort();
  return scope;
}
