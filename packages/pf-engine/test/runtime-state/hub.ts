// hub.ts — the D1a tests' scripted aihub (polyforge#286 dev.29 D1a).

import type { api } from '@polyforge/pf-core/contract';
import type { Aihub } from '../../src/runtime/state/index.ts';

/** A hub answering the given work items; every other call rejects. */
export function fakeHub(items: Record<string, api.WorkItem> = {}): Aihub & { attrsWrites: Array<{ id: string; req: api.AttrsWriteRequest }> } {
  const attrsWrites: Array<{ id: string; req: api.AttrsWriteRequest }> = [];
  return {
    attrsWrites,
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
