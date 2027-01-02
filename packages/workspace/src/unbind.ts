import type { ConfigFile } from '@polyforge/settings';
import { failure as problem } from '@polyforge/kernel';

export type UnbindDeps = {
  file: ConfigFile;
  reload(profile: string): Promise<void>;
  invalidate(): void;
};

export async function unbindProject(profile: string, project: string, { file, reload, invalidate }: UnbindDeps): Promise<void> {
  let all: ReturnType<ConfigFile['routing']>['workspace'];
  try {
    all = file.routing().workspace;
  } catch {
    throw problem(503, '无法读取 config.toml 中的工作空间配置。');
  }
  let changed = false;
  try {
    for (const [path, section] of Object.entries(all)) {
      if (section.project?.[project]?.hub !== profile) continue;
      const entry = file.read({ workspace: path });
      if (!entry.value || entry.value.project?.[project]?.hub !== profile) continue;
      const next = { ...entry.value.project };
      delete next[project];
      await file.update({ workspace: path }, { project: next }, entry);
      changed = true;
    }
  } finally {
    if (changed) {
      invalidate();
      await reload(profile);
    }
  }
}
