import { createContext, useContext, type ComponentProps } from 'react';
import { HostEditor, HubEditor, WorkspaceEditor } from '@polyforge/ui/settings';

export const ConfigSections = createContext<{
  host?: ComponentProps<typeof HostEditor>;
  hubs?: Record<string, ComponentProps<typeof HubEditor>>;
  workspaces?: Record<string, ComponentProps<typeof WorkspaceEditor>>;
}>({});

export function HostSection() {
  const { host } = useContext(ConfigSections);
  return host && <HostEditor {...host} />;
}

export function HubSection({ profile }: { profile: string }) {
  const hub = useContext(ConfigSections).hubs?.[profile];
  return hub && <HubEditor key={profile} {...hub} />;
}

export function WorkspaceSection({ path }: { path: string }) {
  const workspace = useContext(ConfigSections).workspaces?.[path];
  return workspace && <WorkspaceEditor key={path} {...workspace} />;
}
