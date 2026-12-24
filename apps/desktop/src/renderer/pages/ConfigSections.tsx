import { createContext, useContext, type ComponentProps, type ContextType, type ReactNode } from 'react';
import { Advanced, Empty, ScrollList, SettingsSection, toast } from '@polyforge/ui/kit/components';
import type { useWorkstationSettings } from '@polyforge/ui/settings/read';
import { HostEditor, HubEditor } from '@polyforge/ui/settings';
import { hostAdvancedChanged } from '@polyforge/ui/settings';

export const ConfigSections = createContext<{
  host?: ComponentProps<typeof HostEditor>;
  /** The host's settings are being read. */
  loading?: boolean;
  hubs?: Record<string, ComponentProps<typeof HubEditor>>;
}>({});

export function ConfigProvider({ settings, children }: {
  settings: ReturnType<typeof useWorkstationSettings>; children: ReactNode;
}) {
  const { config, canWriteCapacity, canWriteCells, editSection } = settings;
  const value: ContextType<typeof ConfigSections> = { loading: settings.settingsLoading };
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

/** 此主机's rarely changed host settings; section 'advanced'. A phone folds them unless `defaultOpen`. */
export function HostAdvanced({ folded, defaultOpen }: { folded: boolean; defaultOpen?: boolean }) {
  const { host, loading } = useContext(ConfigSections);
  if (!host) return folded || loading ? null : <Empty>主机没有报告高级设置。</Empty>;
  return folded ? <Advanced id="advanced" defaultOpen={defaultOpen} changed={hostAdvancedChanged(host.snapshot.value)}><HostEditor {...host} /></Advanced>
    : <SettingsSection id="advanced" title="高级" className="pf-set-untitled"><ScrollList tall><HostEditor {...host} /></ScrollList></SettingsSection>;
}

export function HubSection({ profile, writable }: { profile: string; writable: boolean }) {
  const hub = useContext(ConfigSections).hubs?.[profile];
  return hub && <HubEditor key={profile} {...hub} update={writable ? hub.update : undefined} />;
}
