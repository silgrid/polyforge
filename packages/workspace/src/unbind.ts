import { join } from 'node:path';
import { readSmallFile, writeFileAtomic } from '@polyforge/settings';
import type { ConfigFile, WorkspaceSection } from '@polyforge/settings';
import { object as record } from '@polyforge/contract';
import { PfRefusal, pfStatus, settled } from '@polyforge/contract/host';
import { failure as problem } from '@polyforge/kernel';
import { profileName, projectName } from './data-scope.ts';

export type PendingProjectUnbind = {
  profile: string;
  project: string;
  state: 'deleting' | 'unbind' | 'reload';
  target?: string;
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
  exclusive<T>(operation: () => Promise<T>): Promise<T>;
  reload(profile: string): Promise<void>;
  invalidate(): void;
  permitted(profiles: string[], changed: Record<string, WorkspaceSection | undefined>): Promise<void>;
  resolveProject?: (profile: string, project: string) => Promise<unknown>;
  deletedProjects?: (profile: string) => Promise<unknown>;
};

const pendingFileName = 'pending-project-unbinds.json';

function isPendingRow(row: unknown): row is PendingProjectUnbind {
  const doc = record(row);
  if (!doc) return false;
  const { profile, project, state, target } = doc;
  return typeof profile === 'string' && profileName.test(profile) &&
    typeof project === 'string' && projectName.test(project) &&
    (state === 'deleting' || state === 'unbind' || state === 'reload') &&
    (target === undefined || (typeof target === 'string' && projectName.test(target)));
}

function loadPending(path: string): PendingProjectUnbind[] {
  const raw = readSmallFile(path, 512 * 1024);
  if (raw.kind !== 'file') return [];
  try {
    const rows = JSON.parse(raw.bytes.toString());
    return Array.isArray(rows) ? rows.filter(isPendingRow) : [];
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

function hasProfileBindings(file: ConfigFile, profile: string): boolean {
  return Object.values(readWorkspaces(file)).some(section =>
    Object.values(section.project ?? {}).some(binding => binding.hub === profile));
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

function postCommitProblem(message: string, unbound: boolean) {
  return problem(503, message, { ok: false, outcome: 'unknown', deleted: true, unbound });
}

function matchesProject(row: PendingProjectUnbind, project: string): boolean {
  return row.project === project || row.target === project;
}

function matchesDeletedItem(item: Record<string, unknown> | undefined, entry: PendingProjectUnbind): boolean {
  if (!item || typeof item.deleted_at !== 'string' || !item.deleted_at.length) return false;
  return item.name === entry.project || item.id === entry.project ||
    (entry.target !== undefined && (item.name === entry.target || item.id === entry.target));
}

export function createProjectUnbinder(deps: UnbindDeps) {
  const { file, state, exclusive, reload, invalidate, permitted, resolveProject, deletedProjects } = deps;
  const pendingPath = join(state, pendingFileName);
  let pending = loadPending(pendingPath);

  function save(next: PendingProjectUnbind[]) {
    writeFileAtomic(pendingPath, JSON.stringify(next));
    pending = next;
  }

  function saveBestEffort(next: PendingProjectUnbind[]) {
    try { save(next); } catch {}
  }

  function savePostCommit(next: PendingProjectUnbind[], unbound: boolean, message: string, keepInMemory = false) {
    try {
      save(next);
    } catch {
      if (keepInMemory) pending = next;
      throw postCommitProblem(message, unbound);
    }
  }

  function upsert(entry: PendingProjectUnbind) {
    const rest = pending.filter(row => !(row.profile === entry.profile && row.project === entry.project && row.state === entry.state));
    save([...rest, entry]);
  }

  function clearReload(profile: string) {
    const next = pending.filter(row => !(row.profile === profile && row.state === 'reload'));
    if (next.length !== pending.length) {
      savePostCommit(next, true, '项目已在 AIHub 删除并完成本机解绑与重载，但清理本机记录失败，请稍后刷新核对。');
    }
  }

  async function finishReload(profile: string) {
    invalidate();
    try {
      await reload(profile);
    } catch {
      throw postCommitProblem('项目已在 AIHub 删除并取消本机工作空间绑定，但重载连接失败，稍后将自动重试。', true);
    }
    clearReload(profile);
  }

  async function finishUnbind(profile: string, project: string, forceReload: boolean) {
    let changed = false;
    try {
      changed = await removeBindings(file, profile, project);
    } catch {
      throw postCommitProblem('项目已在 AIHub 删除，但更新本机工作空间配置失败，稍后将自动重试。', false);
    }
    const hadReload = pending.some(row => row.profile === profile && row.state === 'reload');
    if (changed || forceReload || hadReload) {
      const rest = pending.filter(row => !(row.profile === profile && row.state === 'unbind' && matchesProject(row, project)));
      const next = hadReload ? rest : [...rest, { profile, project, state: 'reload' as const }];
      savePostCommit(next, true, '项目已在 AIHub 删除并取消本机工作空间绑定，但保存重载记录失败，稍后将自动重试。', true);
      await finishReload(profile);
      return;
    }
    const next = pending.filter(row => !(row.profile === profile && row.state === 'unbind' && matchesProject(row, project)));
    if (next.length !== pending.length) {
      savePostCommit(next, true, '项目已在 AIHub 删除，但清理本机记录失败，请稍后刷新核对。');
    }
  }

  async function resolvePreflightName(profile: string, project: string): Promise<string> {
    if (!hasProfileBindings(file, profile) || nextAfterUnbind(file, profile, project) || !resolveProject) return project;
    const got = await settled(resolveProject(profile, project));
    if (got instanceof PfRefusal) {
      if (got.code === 'CORE-404') return project;
      throw problem(pfStatus(got), '无法确认项目与本机工作空间的绑定关系，请稍后重试。', {
        ok: false, outcome: 'refused', ...(got.code ? { code: got.code } : {}),
      });
    }
    const name = record(got)?.name;
    if (typeof name === 'string' && projectName.test(name)) return name;
    throw problem(502, '无法识别此 AIHub 返回的项目信息，请稍后重试。', { ok: false, outcome: 'refused' });
  }

  async function reconcileDeleting(entry: PendingProjectUnbind, cache: Map<string, Promise<unknown>>) {
    if (!deletedProjects) return;
    let listed = cache.get(entry.profile);
    if (!listed) {
      listed = settled(deletedProjects(entry.profile));
      cache.set(entry.profile, listed);
    }
    const result = await listed;
    if (result instanceof PfRefusal) return;
    const items = record(result)?.items;
    if (!Array.isArray(items)) return;
    const matched = items.map(record).find(item => matchesDeletedItem(item, entry));
    if (!matched) return;
    const canonical = typeof matched.name === 'string' && projectName.test(matched.name) ? matched.name : entry.project;
    const rest = pending.filter(row => !(row.profile === entry.profile && row.state !== 'reload' && (
      matchesProject(row, entry.project) ||
      (entry.target !== undefined && matchesProject(row, entry.target)) ||
      row.project === canonical
    )));
    savePostCommit([...rest, { profile: entry.profile, project: canonical, state: 'unbind' }], false,
      '项目已在 AIHub 删除，但保存待解绑记录失败，稍后将自动重试。');
    await finishUnbind(entry.profile, canonical, false);
  }

  async function reconcile() {
    const cache = new Map<string, Promise<unknown>>();
    const reloaded = new Set<string>();
    for (const entry of [...pending]) {
      try {
        if (entry.state === 'unbind') {
          await finishUnbind(entry.profile, entry.project, true);
        } else if (entry.state === 'reload') {
          if (reloaded.has(entry.profile)) continue;
          await finishReload(entry.profile);
          reloaded.add(entry.profile);
        } else {
          await reconcileDeleting(entry, cache);
        }
      } catch {}
    }
  }

  async function unbindProject(profile: string, project: string) {
    const hadUnbind = pending.some(row => row.profile === profile && row.project === project && row.state === 'unbind');
    const hadReload = pending.some(row => row.profile === profile && row.state === 'reload');
    const planned = nextAfterUnbind(file, profile, project);
    if (!planned && !hadUnbind && !hadReload) return;
    if (planned || hadUnbind) {
      upsert({ profile, project, state: 'unbind' });
      await finishUnbind(profile, project, hadUnbind);
    } else {
      await finishReload(profile);
    }
  }

  async function afterBind(profile: string, newlyBound: string[]) {
    if (newlyBound.length) {
      const bound = new Set(newlyBound);
      const next = pending.filter(row => !(row.profile === profile && row.state !== 'reload' && bound.has(row.project)));
      if (next.length !== pending.length) saveBestEffort(next);
    }
    await reload(profile);
    const next = pending.filter(row => !(row.profile === profile && row.state === 'reload'));
    if (next.length !== pending.length) saveBestEffort(next);
  }

  function onRestored(profile: string, project: string, id?: string) {
    const next = pending.filter(row => !(row.profile === profile && row.state !== 'reload' &&
      (matchesProject(row, project) || (id !== undefined && matchesProject(row, id)))));
    if (next.length !== pending.length) saveBestEffort(next);
  }

  async function runDelete<T>(
    profile: string,
    project: string,
    remote: () => Promise<DeleteRemoteResult<T>>,
    beforeRemote?: () => void,
  ): Promise<T> {
    const preflightName = await resolvePreflightName(profile, project);
    const planned = nextAfterUnbind(file, profile, preflightName);
    if (planned) await permitted([profile], planned);
    beforeRemote?.();
    const existingDeleting = pending.find(row => row.profile === profile && row.state === 'deleting' &&
      (matchesProject(row, preflightName) || matchesProject(row, project)));
    const hadUnbind = pending.some(row => row.profile === profile && row.state === 'unbind' &&
      (matchesProject(row, preflightName) || matchesProject(row, project)));
    const target = preflightName !== project ? project : undefined;
    const createdDeleting = !existingDeleting && !hadUnbind;
    if (createdDeleting) {
      upsert({ profile, project: preflightName, state: 'deleting', ...(target ? { target } : {}) });
    } else if (existingDeleting && target && !existingDeleting.target) {
      save(pending.map(row => row === existingDeleting ? { ...row, target } : row));
    }
    const remoteResult = await remote();
    if (!remoteResult.committed) {
      if (remoteResult.declined && createdDeleting) {
        const next = pending.filter(row => !(row.profile === profile && row.state === 'deleting' &&
          (matchesProject(row, preflightName) || matchesProject(row, project))));
        if (next.length !== pending.length) saveBestEffort(next);
      }
      return remoteResult.value;
    }
    const canonical = remoteResult.project && projectName.test(remoteResult.project) ? remoteResult.project : preflightName;
    const rest = pending.filter(row => !(row.profile === profile && row.state !== 'reload' && (
      matchesProject(row, preflightName) || matchesProject(row, project) || matchesProject(row, canonical)
    )));
    savePostCommit([...rest, { profile, project: canonical, state: 'unbind' }], false,
      '项目已在 AIHub 删除，但保存待解绑记录失败，稍后将自动重试。');
    await finishUnbind(profile, canonical, false);
    return remoteResult.value;
  }

  const deleteProject = Object.assign(
    <T>(profile: string, project: string, remote: () => Promise<DeleteRemoteResult<T>>, beforeRemote?: () => void) =>
      exclusive(() => runDelete(profile, project, remote, beforeRemote)),
    { restored: onRestored },
  );

  return {
    hasPending: () => pending.length > 0,
    reconcile,
    unbindProject: (profile: string, project: string) => exclusive(() => unbindProject(profile, project)),
    afterBind,
    deleteProject,
  };
}
