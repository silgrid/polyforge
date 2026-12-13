// Freeze the live policy at claim for the wrap prompt.

import { join } from 'node:path';
import { MemoryPolicyJSON } from '../../../../execution/src/capsule/index.ts';
import { go, marshal, type GoType } from '../../../../contract/index.ts';
import { type MemoryPolicy as Policy, type PolicyEntry } from '@polyforge/contract/host';
import { memoryPolicyFor } from '../../config/memorypolicy.ts';
import { writeAsync } from '@polyforge/kernel';
import type { JobCore, RuntimeCore } from '../../../../pf-engine/src/runtime/state/core.ts';
import { plan } from '../../../../pf-engine/src/runtime/state/info.ts';

/** workspace.MemoryPolicy's JSON shape (workspace/memorypolicy.go:18). */
export const MemoryPolicy: GoType<Policy> = go.struct('workspace.MemoryPolicy', () => [
  go.field('record', go.slice(go.string)),
  go.field('skip', go.slice(go.string)),
]);

/** Runtime.writeMemoryPolicy: best effort — a failed write is one stderr line. */
export async function writeMemoryPolicy(r: RuntimeCore, j: JobCore): Promise<void> {
  let entries: Map<string, PolicyEntry> | null = null;
  try {
    const ws = plan(r).workspaceFor(j.project);
    entries = r.cfg.live ? r.cfg.live.memoryPolicyOf(ws) : null;
  } catch {
    entries = null;
  }
  const blob = marshal(MemoryPolicy, memoryPolicyFor(entries, j.project));
  try {
    await writeAsync(join(j.capsuleDir, MemoryPolicyJSON), Buffer.from(blob), 0o644);
  } catch (err) {
    process.stderr.write(`runtime: ${j.wi}: memory policy write failed: ${(err as Error).message}\n`);
  }
}
