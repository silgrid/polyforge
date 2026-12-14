import { createContext, useContext, type ComponentProps, type ContextType, type ReactNode } from 'react';
import { toast } from '@polyforge/ui/kit/components';
import type { SettingsViewProps } from '@polyforge/ui/kit/state';
import type { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { HostEditor, HubEditor } from '@polyforge/ui/settings';
import { WorkspaceEditor } from '@polyforge/ui/workspace';

export const ConfigSections = createContext<{
  host?: ComponentProps<typeof HostEditor>;
  hubs?: Record<string, ComponentProps<typeof HubEditor>>;
  workspaces?: Record<string, ComponentProps<typeof WorkspaceEditor>>;
}>({});

export function ConfigProvider({ settings, index, reload, children }: {
  settings: ReturnType<typeof useWorkstationSettings>; index: SettingsViewProps['workspaces']; reload: () => void; children: ReactNode;
}) {
  const { config, canWriteCapacity, canWriteCells, editSection } = settings;
  const value: ContextType<typeof ConfigSections> = {};
  const save = editSection && (async (input: Parameters<typeof editSection>[0]) => {
    try { await editSection(input); }
    catch (error) {
      // Refreshing a conflict remounts the editor, including its inline error.
      toast(error instanceof Error ? error.message : '配置未保存', { tone: 'error' });
      throw error;
    } finally {
      if (input.kind === 'project') reload();
    }
  });
  if (config) {
    value.host = { snapshot: config.host, extraOnly: true, update: canWriteCapacity && save ?
      (patch, version) => save({ kind: 'host', patch, ...version }) : undefined };
    value.hubs = {};
    for (const [id, snapshot] of Object.entries(config.hub)) {
      value.hubs[id] = { snapshot, heartbeatOnly: true, update: canWriteCells && save ?
        (patch, version) => save({ kind: 'hub', id, patch, ...version }) : undefined };
    }
    value.workspaces = {};
    for (const [path, snapshot] of Object.entries(config.workspace)) {
      value.workspaces[path] = { snapshot, updateProject: canWriteCells && save && !index?.unavailable ?
        (name, patch, version) => save({ kind: 'project', path, name, patch, ...version }) : undefined };
    }
  }
  return <ConfigSections.Provider value={value}>{children}</ConfigSections.Provider>;
}

export function HostSection() {
  const { host } = useContext(ConfigSections);
  return host && <HostEditor {...host} />;
}

export function HubSection({ profile, writable }: { profile: string; writable: boolean }) {
  const hub = useContext(ConfigSections).hubs?.[profile];
  return hub && <HubEditor key={profile} {...hub} update={writable ? hub.update : undefined} />;
}

export function WorkspaceSection({ path }: { path: string }) {
  const workspace = useContext(ConfigSections).workspaces?.[path];
  return workspace && <WorkspaceEditor key={path} {...workspace} />;
}
