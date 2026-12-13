// memorypolicy.ts — the memory policy types and merge rule (Go:
// internal/polyforge/workspace/memorypolicy.go). The declared entries are cli.toml's
// [memory_policy."<path>".<default|project>] family; a path without a block
// is the built-in default. Merge: a list `default` declares replaces the
// built-in one; a project's lists are appended (duplicates dropped); a
// declared empty list governs as empty.

import { DefaultKey } from '@polyforge/kernel';

import { defaultMemoryPolicy, type MemoryPolicy, type PolicyEntry } from '@polyforge/contract/host';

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
