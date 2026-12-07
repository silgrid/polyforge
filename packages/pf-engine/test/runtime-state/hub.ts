// hub.ts — the D1a tests' scripted aihub (polyforge#286 dev.29 D1a).

import type { api } from '@polyforge/pf-core/contract';
import type { runtime as seams } from '@polyforge/pf-engine/seams';

/** A hub answering the given work items and recording attrs writes; every other call rejects. */
export function fakeHub(items: Record<string, api.WorkItem> = {}): seams.Aihub & { attrsWrites: Array<{ id: string; req: api.AttrsWriteRequest }> } {
  const attrsWrites: Array<{ id: string; req: api.AttrsWriteRequest }> = [];
  const refuse = async (): Promise<never> => {
    throw new Error('fake hub: unexpected call');
  };
  return {
    attrsWrites,
    sessionClaim: refuse,
    sessionAttach: refuse,
    sessionVerify: refuse,
    sessionEnd: refuse,
    listChildren: refuse,
    workItemNotes: refuse,
    markNote: refuse,
    writeRunSummary: refuse,
    async getWorkItem(id: string): Promise<api.WorkItem> {
      const it = items[id];
      if (!it) throw new Error(`fake hub: no work item ${id}`);
      return it;
    },
    async writeAttrs(id: string, req: api.AttrsWriteRequest): Promise<api.WorkItem> {
      attrsWrites.push({ id, req });
      return items[id] ?? ({ id } as api.WorkItem);
    },
  };
}
