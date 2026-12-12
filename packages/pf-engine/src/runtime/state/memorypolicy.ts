// memorypolicy.ts — the claimed project's effective memory policy, written
// into the capsule at claim for the driver's wrap prompt (polyforge#286
// dev.29 D1a; Go: internal/polyforge/runtime/memorypolicy.go). The source
// is the daemon's live cli.toml snapshot — the project's workspace path's
// [memory_policy] block, else the built-in default.

import { join } from 'node:path';
import { MemoryPolicyJSON } from '../../../../execution/src/capsule/index.ts';
import { go, marshal, type GoType } from '../../../../contract/index.ts';
import { memoryPolicyFor, type MemoryPolicy as Policy, type PolicyEntry } from '@polyforge/pf-core/config';
import { writeAsync } from '@polyforge/kernel';
import type { JobCore, RuntimeCore } from './core.ts';
import { plan } from './info.ts';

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
