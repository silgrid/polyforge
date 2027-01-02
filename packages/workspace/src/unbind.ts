import { join } from 'node:path';
import { readSmallFile, writeFileAtomic } from '@polyforge/settings';
import type { ConfigFile, WorkspaceSection } from '@polyforge/settings';
import { object as record } from '@polyforge/contract';
import { PfRefusal, settled } from '@polyforge/contract/host';
import { failure as problem } from '@polyforge/kernel';
import { profileName, projectName } from './data-scope.ts';

export type PendingProjectUnbind = {
  profile: string;
  project: string;
  state: 'deleting' | 'unbind';
};

export type DeleteRemoteResult<T> = {
  committed: boolean;
  declined?: boolean;
  project?: string;
  value: T;
};

export type UnbindDeps = {
  file: ConfigFile;
  state: string;
  reload(profile: string): Promise<void>;
  invalidate(): void;
  permitted(profiles: string[], changed: Record<string, WorkspaceSection | undefined>): Promise<void>;
  deletedProjects?: (profile: string) => Promise<unknown>;
};

const pendingFileName = 'pending-project-unbinds.json';

function loadPending(path: string): PendingProjectUnbind[] {
  const raw = readSmallFile(path, 512 * 1024);
  if (raw.kind !== 'file') return [];
  try {
    const rows = JSON.parse(raw.bytes.toString());
    if (!Array.isArray(rows)) return [];
    return rows.filter((row): row is PendingProjectUnbind =>
      Boolean(row) &&
      typeof row.profile === 'string' && profileName.test(row.profile) &&
      typeof row.project === 'string' && projectName.test(row.project) &&
      (row.state === 'deleting' || row.state === 'unbind'));
  } catch {
    return [];
  }
}

function readWorkspaces(file: ConfigFile): Record<string, WorkspaceSection> {
  try {
    return file.routing().workspace;
  } catch {
    throw problem(503, '无法读取 config.toml 中的工作空间配置。');
  }
}

function nextAfterUnbind(file: ConfigFile, profile: string, project: string): Record<string, WorkspaceSection> | undefined {
  const all = readWorkspaces(file);
  const changed: Record<string, WorkspaceSection> = {};
  for (const [path, section] of Object.entries(all)) {
    if (section.project?.[project]?.hub !== profile) continue;
    const next = { ...section.project };
    delete next[project];
    changed[path] = { ...section, project: next };
  }
  return Object.keys(changed).length ? changed : undefined;
}

async function removeBindings(file: ConfigFile, profile: string, project: string): Promise<boolean> {
  const all = readWorkspaces(file);
  let changed = false;
  for (const [path, section] of Object.entries(all)) {
    if (section.project?.[project]?.hub !== profile) continue;
    const entry = file.read({ workspace: path });
    if (!entry.value || entry.value.project?.[project]?.hub !== profile) continue;
    const next = { ...entry.value.project };
    delete next[project];
    await file.update({ workspace: path }, { project: next }, entry);
    changed = true;
  }
  return changed;
}

export function createProjectUnbinder({ file, state, reload, invalidate, permitted, deletedProjects }: UnbindDeps) {
  const pendingPath = join(state, pendingFileName);
  let pending = loadPending(pendingPath);

  function save(next: PendingProjectUnbind[]) {
    writeFileAtomic(pendingPath, JSON.stringify(next));
    pending = next;
  }

  function upsert(entry: PendingProjectUnbind) {
    const rest = pending.filter(row => !(row.profile === entry.profile && row.project === entry.project && row.state === entry.state));
    save([...rest, entry]);
  }

  function removeEntry(profile: string, project: string, kind?: PendingProjectUnbind['state']) {
    const next = pending.filter(row =>
      !(row.profile === profile && row.project === project && (kind === undefined || row.state === kind)));
    if (next.length !== pending.length) save(next);
  }

  function replaceEntry(profile: string, fromProject: string, nextEntry: PendingProjectUnbind) {
    const rest = pending.filter(row =>
      !(row.profile === profile && (row.project === fromProject || (row.project === nextEntry.project && row.state === nextEntry.state))));
    save([...rest, nextEntry]);
  }

  async function finishUnbind(profile: string, project: string, forceReload: boolean) {
    let changed = false;
    try {
      changed = await removeBindings(file, profile, project);
    } catch {
      throw problem(503, '项目已在 AIHub 删除，但更新本机工作空间配置失败，稍后将自动重试。', {
        ok: false, outcome: 'unknown', deleted: true, unbound: false,
      });
    }
    if (changed || forceReload) {
      invalidate();
      try {
        await reload(profile);
      } catch {
        throw problem(503, '项目已在 AIHub 删除并取消本机工作空间绑定，但重载连接失败，稍后将自动重试。', {
          ok: false, outcome: 'unknown', deleted: true, unbound: true,
        });
      }
    }
    removeEntry(profile, project, 'unbind');
  }

  async function reconcileDeleting(entry: PendingProjectUnbind) {
    if (!deletedProjects) return;
    const listed = await settled(deletedProjects(entry.profile));
    if (listed instanceof PfRefusal) return;
    const items = record(listed)?.items;
    if (!Array.isArray(items)) return;
    const matched = items.map(record).find(item =>
      item && typeof item.deleted_at === 'string' && item.deleted_at.length > 0 &&
      (item.name === entry.project || item.id === entry.project));
    if (!matched) {
      removeEntry(entry.profile, entry.project, 'deleting');
      return;
    }
    const canonical = typeof matched.name === 'string' && projectName.test(matched.name) ? matched.name : entry.project;
    replaceEntry(entry.profile, entry.project, { profile: entry.profile, project: canonical, state: 'unbind' });
    await finishUnbind(entry.profile, canonical, false);
  }

  async function reconcile() {
    for (const entry of [...pending]) {
      try {
        if (entry.state === 'unbind') await finishUnbind(entry.profile, entry.project, true);
        else await reconcileDeleting(entry);
      } catch {}
    }
  }

  async function unbindProject(profile: string, project: string) {
    const hadPending = pending.some(row => row.profile === profile && row.project === project && row.state === 'unbind');
    const planned = nextAfterUnbind(file, profile, project);
    if (!planned && !hadPending) return;
    upsert({ profile, project, state: 'unbind' });
    await finishUnbind(profile, project, hadPending);
  }

  async function deleteProject<T>(profile: string, project: string, remote: () => Promise<DeleteRemoteResult<T>>): Promise<T> {
    const planned = nextAfterUnbind(file, profile, project);
    if (planned) await permitted([profile], planned);
    upsert({ profile, project, state: 'deleting' });
    const remoteResult = await remote();
    if (!remoteResult.committed) {
      if (remoteResult.declined) removeEntry(profile, project, 'deleting');
      return remoteResult.value;
    }
    const canonical = remoteResult.project && projectName.test(remoteResult.project) ? remoteResult.project : project;
    const hadPending = pending.some(row => row.profile === profile && row.project === canonical && row.state === 'unbind');
    replaceEntry(profile, project, { profile, project: canonical, state: 'unbind' });
    await finishUnbind(profile, canonical, hadPending);
    return remoteResult.value;
  }

  return {
    hasPending: () => pending.length > 0,
    reconcile,
    unbindProject,
    deleteProject,
  };
}
