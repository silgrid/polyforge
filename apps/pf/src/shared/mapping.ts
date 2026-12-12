// mapping.ts — the Host set's mapped directories (polyforge#286 dev.29 C4
// and C8, one copy since CDEDUP; Go: internal/polyforge/cli/
// config_yaml_edit.go dirProjects): `pf config set steps.…` judges an
// unmapped step project by it, `pf doctor`'s workspace yaml rows walk it.

import { resolvePath } from '@polyforge/hub';
import { type HostSet } from '../../../../packages/settings/src/index.ts';
import { type Plan } from '../../../../packages/workspace/src/index.ts';

/** Go dirProjects: per mapped workspace directory (symlinks resolved), every project some Cell of the set maps there — the Host file's and every valid named Cell's. */
export function dirProjects(set: HostSet): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (m: Plan | null) => {
    if (m === null) return;
    for (const ws of m.workspaces()) {
      const dir = resolvePath(ws);
      const list = out.get(dir) ?? [];
      for (const p of m.projectsOf(ws) ?? []) if (!list.includes(p)) list.push(p);
      out.set(dir, list);
    }
  };
  add(set.host.mapping);
  for (const c of set.hubs) if (c.invalid === '' && c.cfg !== null) add(c.cfg.mapping);
  return out;
}
