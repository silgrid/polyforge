import type { Workspace } from '@polyforge/contract';
import type { SettingsHarnessCatalogs, SettingsHarnessDefaults } from '../../../models/index.ts';
import type { AgentsClient, AgentsIcon } from '../agents.ts';

export function AgentsPage(_props: {
  client: AgentsClient;
  icon: AgentsIcon;
  workspaces: Workspace[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  sessionDefaults?: readonly SettingsHarnessDefaults[];
  publicSessions: boolean;
  onStart: (agent: string, cwd?: string) => void;
}) {
  return <main aria-label="智能体" />;
}
