// memorypolicy.ts — the memory policy types and merge rule, and the
// [summarize] settings type (Go: internal/polyforge/workspace/memorypolicy.go
// and compose.go's SummarizeSettings). The declared entries are cli.toml's
// [memory_policy."<path>".<default|project>] family; a path without a block
// is the built-in default. Merge: a list `default` declares replaces the
// built-in one; a project's lists are appended (duplicates dropped); a
// declared empty list governs as empty.

/** The per-project key of the project default entry. */
export const DefaultKey = 'default';

/** One declared entry; null = the list is not declared. */
export interface PolicyEntry {
  record: string[] | null;
  skip: string[] | null;
}

/** The effective policy of one project. */
export interface MemoryPolicy {
  record: string[];
  skip: string[];
}

const builtinPolicy: { record: readonly string[]; skip: readonly string[] } = Object.freeze({
  record: Object.freeze([
    '踩坑和根因（现象→原因→解法）',
    '代码/git 里看不出来的环境与外部系统事实',
    '所有者的裁决和约定',
  ]),
  skip: Object.freeze([
    '过程流水、step 输出、完整 spec/plan（已在票和 capsule 里）',
    '代码/git 能直接看出来的东西',
    '临时状态',
    '密钥和凭据的值',
  ]),
});

/** The built-in policy (a fresh copy). */
export function defaultMemoryPolicy(): MemoryPolicy {
  return { record: [...builtinPolicy.record], skip: [...builtinPolicy.skip] };
}

/** One project's effective policy from one workspace's declared entries (null/empty = built-in). */
export function memoryPolicyFor(entries: ReadonlyMap<string, PolicyEntry> | null, project: string): MemoryPolicy {
  const p = defaultMemoryPolicy();
  const d = entries?.get(DefaultKey);
  if (d !== undefined) {
    if (d.record !== null) p.record = [...d.record];
    if (d.skip !== null) p.skip = [...d.skip];
  }
  const e = entries?.get(project);
  if (e !== undefined && project !== DefaultKey) {
    p.record = appendNew(p.record, e.record ?? []);
    p.skip = appendNew(p.skip, e.skip ?? []);
  }
  return p;
}

function appendNew(base: string[], more: readonly string[]): string[] {
  for (const s of more) if (!base.includes(s)) base.push(s);
  return base;
}

/** The summarize lane's narration language when [summarize] declares none (polyforge#243). */
export const DefaultSummarizeLanguage = '中文';
export const MinSummarizeIntervalSec = 10;
export const MaxSummarizeIntervalSec = 3600;
export const DefaultSummarizeIntervalSec = 60;

/**
 * cli.toml's [summarize] table: models mandatory in a declared table; an
 * empty language or a zero intervalSec is an absent optional key. dev.29
 * keeps reading (and validating) the table although the lane is cut
 * (cut-list D4: a file carrying it must still load).
 */
export interface SummarizeSettings {
  models: string[];
  language: string;
  intervalSec: number;
}

/** SummarizeSettings.Lane: null models when the table is absent, else the declared values with defaults. */
export function summarizeLane(s: SummarizeSettings | null): { models: string[] | null; language: string; intervalSec: number } {
  if (s === null) return { models: null, language: DefaultSummarizeLanguage, intervalSec: DefaultSummarizeIntervalSec };
  return {
    models: [...s.models],
    language: s.language === '' ? DefaultSummarizeLanguage : s.language,
    intervalSec: s.intervalSec === 0 ? DefaultSummarizeIntervalSec : s.intervalSec,
  };
}
