import { basename, join } from 'node:path';
import { offlinePf } from '@polyforge/contract/host';
import { configFile, type WorkspaceSection } from '@polyforge/settings';
import { withRegistry } from '../../src/assemble.ts';
import { createWorkspaces } from '../../src/faces/accounts.ts';

export async function registeredFolders(state: string, folders: (string | { path: string; name: string })[]) {
  const configPath = join(state, 'config.toml');
  const file = configFile(configPath);
  for (const row of folders) {
    const workspace = typeof row === 'string' ? row : row.path;
    const patch: WorkspaceSection = { name: typeof row === 'string' ? basename(row) : row.name };
    await file.update({ workspace }, patch, file.read({ workspace }));
  }
  return withRegistry({ ...offlinePf(), configPath });
}

export async function forgetFolder(state: string, root: string, path: string) {
  const pf = await registeredFolders(state, []);
  const service = createWorkspaces({ pf, root, state });
  await service.deregister({ kind: 'user' }, { body: { path }, verify() {} }, new AbortController().signal);
}
