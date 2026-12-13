import { join } from 'node:path';
import { errorText, writeAsync } from '@polyforge/kernel';
import type { ProjectSettings } from '@polyforge/workspace';
import { memoryPolicyFor } from '../config/memorypolicy.ts';

export type RecalledMemory = { id: string; type: string; title: string; excerpt: string };
type Injection = {
  dir: string;
  item: { id: string; project_id: string; goal: string; labels: readonly string[] | null };
  recall(query: string, project: string, limit: number): Promise<readonly RecalledMemory[]>;
  topK?: number;
  policy?: ProjectSettings['memory_policy'];
};

// A failed search or snapshot write must not block a claim.
export async function stepInjection({ dir, item, recall, topK, policy }: Injection): Promise<string> {
  const effectivePolicy = memoryPolicyFor(policy);
  const query = [item.goal, ...(item.labels ?? [])].join(' ').trim();
  const limit = topK && topK > 0 ? Math.min(topK, 50) : 10;
  let items: RecalledMemory[] = [];
  let notice: string | undefined;
  if (!query) notice = 'no task definition to recall against';
  else {
    try {
      const hits = await recall(query, item.project_id, limit);
      items = hits.map(({ id, type, title, excerpt }) => ({ id, type, title, excerpt }));
      if (!items.length) notice = 'no memories matched the claim query';
    } catch (err) { notice = `memory search failed: ${errorText(err)}`; }
  }
  const paths: string[] = [];
  async function snapshot(name: string, value: unknown) {
    try {
      const path = `runtime-state/${name}.json`;
      await writeAsync(join(dir, path), Buffer.from(JSON.stringify(value)), 0o644);
      paths.push(path);
    } catch (err) { process.stderr.write(`${item.id}: ${name} write failed: ${errorText(err)}\n`); }
  }
  await snapshot('recalled-memories', { work_item_id: item.id, query, top_k: limit, items, notice, created_at: new Date().toISOString() });
  await snapshot('memory-policy', effectivePolicy);
  return paths.length ? `Memory: ${paths.join(', ')}` : '';
}
