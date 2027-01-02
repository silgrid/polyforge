import type { ReactNode } from 'react';
import type { ProjectsList } from '@polyforge/contract';
import { HarnessAccount } from '@polyforge/ui/session/account';
import { AppearancePage, appearanceSummary, PreferencesPage, TerminalPage, terminalSummary } from '@polyforge/ui/settings';
import { SettingsUpdateChannel } from './SettingsUpdateChannel.tsx';
import { SettingsGitPage, SettingsHealth } from '@polyforge/ui/host';
import { clientApp } from '../client-workstations.ts';
import { linuxSandboxCommand } from '../../shared/linux-sandbox.ts';
import { harnessSummary, SettingsModels } from '@polyforge/ui/settings/models';
import { cellsNotices, cellsRead, cellsSummary, SettingsPolyforge, useProjectList } from '@polyforge/ui/hub';
import type { ProjectList } from '@polyforge/ui/hub';
import type { SettingsProps } from '@polyforge/ui/models';
export { useProjectList };
export { useClientWorkstations } from '../client-workstations.ts';
export { DesktopMenu, desktopMenu, desktopPlace } from './DesktopMenu.tsx';
import { WorkspacesTab } from '@polyforge/ui/workspace';
import { SettingsRemoteAccess } from './SettingsRemote.tsx';
import { SettingsWorkstations } from './SettingsWorkstations.tsx';
import { AihubVersionSection } from './AihubUpgrade.tsx';
import { SettingsButler } from '@polyforge/ui/execution';
import { HubSection } from '../pages/ConfigSections.tsx';
import { onPhone } from '@polyforge/ui/kit/browser';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import type { SettingsScope } from '@polyforge/ui/kit/components';
import type { IconName, PageNotice } from '@polyforge/ui/kit/components';

export type SettingsPageContext = {
  props: SettingsProps;
  page: SettingsPage;
  active: boolean;
  target: SettingsTarget;
  navigate: (page: SettingsPage, target?: SettingsTarget) => void;
  projects: ProjectList;
  select: (page: SettingsPage, target?: SettingsTarget) => void;
};

const polyforgeExtras = {
  versionSection: ({ server, admin }: { server: string | undefined; admin: boolean }) =>
    <AihubVersionSection server={server} admin={admin} />,
  butler: () => <SettingsButler />,
  hubSection: ({ profile, writable }: { profile: string; writable: boolean }) => <HubSection profile={profile} writable={writable} />,
  workspacesTab: ({ props, target, navigate, projects }: {
    props: SettingsProps; target: SettingsTarget; navigate: (page: SettingsPage, target?: SettingsTarget) => void; projects?: ProjectsList;
  }) => <WorkspacesTab props={props} target={target} navigate={navigate} projects={projects} />,
};

export type SettingsNavPage = {
  id: SettingsPage;
  label: string;
  icon: IconName;
  render: (context: SettingsPageContext) => ReactNode;
  mount?: string;
  keep?: boolean;
  shown?: (props: SettingsProps) => boolean;
  desktopOnly?: true;
  read?: (props: SettingsProps) => { loading?: boolean; error?: string } | undefined;
  notices?: (props: SettingsProps) => readonly (PageNotice | undefined)[];
  summary?: (props: SettingsProps) => string | undefined;
  detail?: (target: SettingsTarget) => boolean;
  remember?: false;
  scope?: SettingsScope;
};

export type SettingsNavGroup = { id: string; title?: string; pages: readonly SettingsNavPage[] };

const connected = (props: SettingsProps) => Boolean(props.workstation?.connected);
const engine = (props: SettingsProps) => [props.issues?.engine ? { id: 'engine', tone: 'error' as const, content: props.issues.engine } : undefined];

export const settingsNav: readonly SettingsNavGroup[] = [
  { id: 'interface', title: '界面', pages: [
    { id: 'appearance', label: '外观', icon: 'moon', scope: 'host', summary: appearanceSummary, render: ({ props }) => <AppearancePage props={props} /> },
    { id: 'preferences', label: '使用偏好', icon: 'settings', desktopOnly: true, scope: 'host', render: ({ props, navigate }) =>
      <PreferencesPage props={props} navigate={navigate} updateChannel={<SettingsUpdateChannel />} /> },
    { id: 'terminal', label: '终端', icon: 'terminal', scope: 'host', summary: terminalSummary, render: ({ props }) => <TerminalPage props={props} /> },
  ] },
  { id: 'host', title: '主机', pages: [
    { id: 'workstation', label: '此主机', icon: 'computer', scope: 'host', read: props => props.polyforgeSettingsRead, summary: props => props.workstation?.name,
      render: ({ props, target, navigate }) => <SettingsWorkstations props={props} target={target} navigate={navigate} /> },
    { id: 'health', label: '健康检查', icon: 'check',
      render: ({ props, navigate }) => <SettingsHealth connected={connected(props)} cells={props.cells} navigate={navigate}
        desktopOnly={page => Boolean(navPage(page)?.desktopOnly)}
        readLinuxSandbox={async () => {
          const state = await clientApp()?.linuxSandbox?.();
          return state && { restricted: state.restricted, profile: state.profile, command: linuxSandboxCommand(state.template) };
        }} /> },
    { id: 'github', label: 'Git 与 GitHub', icon: 'link', scope: 'host', render: ({ props, target }) => <SettingsGitPage connected={connected(props)} target={target} /> },
    { id: 'remote', label: '对外访问', icon: 'globe', scope: 'host', render: ({ props }) => <SettingsRemoteAccess connected={connected(props)} /> },
    { id: 'debug', label: '调试', icon: 'bug', shown: () => onPhone(), remember: false, render: ({ props, active }) => props.debugPanel?.(active) },
  ] },
  { id: 'agents', pages: [
    { id: 'models', label: 'Harness', icon: 'spark', scope: 'host', keep: true, summary: harnessSummary,
      detail: target => Boolean(target.harness),
      read: props => ({ loading: props.settingsLoading, error: props.settingsError }),
      render: ({ props, active, target, navigate }) => <SettingsModels key={`${props.workstation?.id ?? ''}-${connected(props)}`}
        props={props} active={active} harness={target.harness} place={target}
        onOpenDefaultChain={() => navigate('workstation', { section: 'default-chain' })}
        accountPanel={(harness, onAuthenticated, shown, revision, connections) => <HarnessAccount harness={harness} active={active && shown}
          revision={revision} connections={connections} connected={connected(props)} onAuthenticated={onAuthenticated} />} /> },
  ] },
  { id: 'aihub', title: 'AIHub', pages: [
    { id: 'cells', label: '连接', icon: 'grid', mount: 'aihub', scope: 'host', read: cellsRead, notices: cellsNotices, summary: cellsSummary,
      detail: target => Boolean(target.cell),
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
    { id: 'projects', label: '项目', icon: 'person', mount: 'aihub', desktopOnly: true, notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
    { id: 'users', label: '用户', icon: 'key', mount: 'aihub', desktopOnly: true, notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
    { id: 'pools', label: '执行池', icon: 'computer', mount: 'aihub', desktopOnly: true, notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
  ] },
  { id: 'workspaces', pages: [
    { id: 'workspaces', label: '工作空间', icon: 'folder', mount: 'aihub', desktopOnly: true, scope: 'host', notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
  ] },
];

export function visibleNav(props: SettingsProps, phone = onPhone()): SettingsNavGroup[] {
  return settingsNav.map(group => ({ ...group, pages: group.pages.filter(page => !(phone && page.desktopOnly) && (page.shown?.(props) ?? true)) }))
    .filter(group => group.pages.length);
}

export const navPage = (id: SettingsPage | undefined) => settingsNav.flatMap(group => group.pages).find(page => page.id === id);

export function settingsPageOf(value: unknown): SettingsPage | undefined {
  return typeof value === 'string' && settingsNav.some(group => group.pages.some(page => page.id === value))
    ? value as SettingsPage : undefined;
}

export function landingPage(page: SettingsPage | undefined, groups: readonly SettingsNavGroup[]): SettingsNavPage {
  const rows = groups.flatMap(group => group.pages);
  const listed = rows.find(row => row.id === page);
  if (listed) return listed;
  const group = settingsNav.find(item => item.pages.some(row => row.id === page));
  const sibling = group && groups.find(item => item.id === group.id)?.pages[0];
  return sibling ?? rows[0];
}
