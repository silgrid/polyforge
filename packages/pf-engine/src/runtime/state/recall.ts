// recall.ts — the claim-time memory snapshot (polyforge#286 dev.29 D1a; Go:
// internal/polyforge/runtime/recall.go): at claim the daemon recalls the
// project's memories (goal and labels as the query) and writes the top-K
// hits into runtime-state/recalled-memories.json, which the driver renders
// into every step prompt. An ENRICHMENT, never a gate: an unreachable
// aihub, a refused search or a zero hit all degrade to an empty list plus
// a notice.

import { join } from 'node:path';
import { RecalledMemoriesJSON } from '@polyforge/pf-core/capsule';
import { go, marshalIndent, type GoType, type api } from '@polyforge/pf-core/contract';
import { gotext } from '@polyforge/pf-core/config';
import { writeAsync } from '@polyforge/pf-core/atomicfile';
import { RecalledMemory, type JobCore, type RuntimeCore } from './core.ts';
import { nowStamp } from './state.ts';
import { errorText } from '@polyforge/pf-core/errors';

/** the snapshot's default hit count (Config.recallTopK) */
export const defaultRecallTopK = 10;
/** the bound on a configured K */
export const maxRecallTopK = 50;

/** recalled-memories.json's shape; items is never null. */
export interface recalledSnapshot {
  work_item_id: string;
  query: string;
  top_k: number;
  items: RecalledMemory[];
  /** the degradation reason on an empty recall */
  notice?: string;
  created_at: string;
}
export const recalledSnapshot: GoType<recalledSnapshot> = go.struct('runtime.recalledSnapshot', () => [
  go.field('work_item_id', go.string),
  go.field('query', go.string),
  go.field('top_k', go.int),
  go.field('items', go.slice(RecalledMemory)),
  go.field('notice', go.string, 'omitempty'),
  go.field('created_at', go.string),
]);

/** recallQuery: the goal and the labels (never the content), space-joined and trimmed. */
export function recallQuery(goal: string, labels: readonly string[] | null): string {
  return gotext.trimSpace([goal, ...(labels ?? [])].join(' '));
}

/** Runtime.recallTopK: the effective K (configured, defaulted, bounded). */
export function recallTopK(r: RuntimeCore): number {
  let k = r.cfg.recallTopK ?? 0;
  if (k <= 0) k = defaultRecallTopK;
  if (k > maxRecallTopK) k = maxRecallTopK;
  return k;
}

/**
 * Runtime.writeRecalledMemories: the snapshot, best effort on every path —
 * no recall seam writes nothing; every other failure lands as an empty
 * list plus a notice, never a failed start.
 */
export async function writeRecalledMemories(r: RuntimeCore, j: JobCore, now?: () => Date): Promise<void> {
  const recall = r.cfg.memoryRecall;
  if (!recall) return;
  const snap: recalledSnapshot = { work_item_id: j.wi, query: '', top_k: recallTopK(r), items: [], created_at: nowStamp(now) };
  let item: api.WorkItem | null = j.item;
  if (!item) {
    try {
      item = await r.hub.getWorkItem(j.wi);
    } catch {
      item = null;
    }
  }
  if (item) snap.query = recallQuery(item.goal, item.labels);
  if (gotext.trimSpace(snap.query) === '') {
    snap.notice = 'no task definition to recall against';
  } else {
    const project = item ? item.project_id : '';
    try {
      const hits = await recall(snap.query, project, snap.top_k);
      for (const h of hits ?? []) snap.items.push({ id: h.id, type: h.type, title: h.title, excerpt: h.excerpt });
      if (snap.items.length === 0) snap.notice = 'no memories matched the claim query';
    } catch (err) {
      snap.notice = 'memory search failed: ' + errorText(err);
    }
  }
  try {
    await writeAsync(join(j.capsuleDir, RecalledMemoriesJSON), Buffer.from(marshalIndent(recalledSnapshot, snap, '', '  ')), 0o644);
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: recalled-memories snapshot write failed: ${(err as Error).message}\n`);
  }
}
