import { createContext, useContext, type ComponentProps, type ContextType, type ReactNode } from 'react';
import { Advanced, toast } from '@polyforge/ui/kit/components';
import type { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { HostEditor, HubEditor } from '@polyforge/ui/settings';
import { hostAdvancedChanged } from '@polyforge/ui/settings';

export const ConfigSections = createContext<{
  host?: ComponentProps<typeof HostEditor>;
  hubs?: Record<string, ComponentProps<typeof HubEditor>>;
}>({});

export function ConfigProvider({ settings, children }: {
  settings: ReturnType<typeof useWorkstationSettings>; children: ReactNode;
}) {
  const { config, canWriteCapacity, canWriteCells, editSection } = settings;
  const value: ContextType<typeof ConfigSections> = {};
  const save = editSection && (async (input: Parameters<typeof editSection>[0]) => {
    try { await editSection(input); }
    catch (error) {
      // Refreshing a conflict remounts the editor, including its inline error.
      toast(error instanceof Error ? error.message : '配置未保存', { tone: 'error' });
      throw error;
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
  }
  return <ConfigSections.Provider value={value}>{children}</ConfigSections.Provider>;
}

export function HostSection() {
  const { host } = useContext(ConfigSections);
  return host && <HostEditor {...host} />;
}

/** 此主机's rarely changed host settings, folded; opened at capacity (a health fix) opens it. */
export function HostAdvanced({ defaultOpen }: { defaultOpen?: boolean }) {
  const { host } = useContext(ConfigSections);
  return host && <Advanced defaultOpen={defaultOpen} changed={hostAdvancedChanged(host.snapshot.value)}><HostEditor {...host} /></Advanced>;
}

export function HubSection({ profile, writable }: { profile: string; writable: boolean }) {
  const hub = useContext(ConfigSections).hubs?.[profile];
  return hub && <HubEditor key={profile} {...hub} update={writable ? hub.update : undefined} />;
}
