import type { ReactNode } from 'react';
import { HarnessAccount } from '@polyforge/ui/session/account';
import { AppearancePage, appearanceSummary, PreferencesPage, TerminalPage, terminalSummary } from '@polyforge/ui/settings';
import { SettingsUpdateChannel } from './SettingsUpdateChannel.tsx';
import { SettingsHealth } from '@polyforge/ui/host';
import { SettingsGitPage } from './SettingsGitIdentity.tsx';
import type { ClientAppBridge } from '../../shared/client-app-bridge.ts';
import { linuxSandboxCommand } from '../../shared/linux-sandbox.ts';
import { harnessSummary, SettingsModels } from '@polyforge/ui/settings/models';
import { cellsNotices, cellsRead, cellsSummary, SettingsPolyforge, useProjectList } from '@polyforge/ui/hub';
import type { ProjectList } from '@polyforge/ui/hub';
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

// 设置's navigation: the one table the phone's two-level frame and the desktop menu derive from, so both use the same names.
// On a phone a group without a title is a list of pages that stand alone, and a page that lists objects shows one a level
// deeper (`detail`). A desktop's menu lists the objects themselves.

export type SettingsPageContext = {
  props: SettingsViewProps;
    /** The page shown: a row sharing its `mount` renders for each of them. */
  page: SettingsPage;
    /** A `keep` page renders while another one shows. */
  active: boolean;
    /** Where on it 设置 opened, when it opened on this page (or one sharing its mount); else empty. */
  target: SettingsTarget;
  navigate: (page: SettingsPage, target?: SettingsTarget) => void;
    /** Read once by the settings shell, shared by the menu and the pages. */
  projects: ProjectList;
    /** Another object of the page's kind in place, with no remount; section 'add' is the form adding an AIHub. */
  select: (page: SettingsPage, target?: SettingsTarget) => void;
};

// The AIHub page's cross-domain parts, injected here.
const polyforgeExtras = {
  versionSection: ({ server, admin }: { server: string | undefined; admin: boolean }) =>
    <AihubVersionSection server={server} admin={admin} />,
  butler: () => <SettingsButler />,
  hubSection: ({ profile, writable }: { profile: string; writable: boolean }) => <HubSection profile={profile} writable={writable} />,
  workspacesTab: ({ props, target, navigate }: { props: SettingsViewProps; target: SettingsTarget; navigate: (page: SettingsPage, target?: SettingsTarget) => void }) =>
    <WorkspacesTab props={props} target={target} navigate={navigate} />,
};

export type SettingsNavPage = {
  id: SettingsPage;
  label: string;
  icon: IconName;
  render: (context: SettingsPageContext) => ReactNode;
    /** Rows of one mount keep one mounted page while either shows: its selections outlive a switch between them. */
  mount?: string;
    /** Kept mounted while hidden (Harness: Claude Code's login runs on). */
  keep?: boolean;
  shown?: (props: SettingsViewProps) => boolean;
    /** A phone does not list it, and 设置 opened at it there says to use a computer or a tablet instead. */
  desktopOnly?: true;
    /** The data the page reads from App; its state shows atop the page with 「重试」. */
  read?: (props: SettingsViewProps) => { loading?: boolean; error?: string } | undefined;
    /** Atop the page. */
  notices?: (props: SettingsViewProps) => readonly (PageNotice | undefined)[];
    /** Its value in a word or two, at its row's right in a phone's list, from what 设置 has read already: undefined while unknown
     * or when there is nothing to say. */
  summary?: (props: SettingsViewProps) => string | undefined;
    /** Whether `target` names one of the page's objects, or a place on one: a phone then shows that object a level deeper. */
  detail?: (target: SettingsTarget) => boolean;
    /** false: never the page 设置 opens on next time (调试: going there writes nothing). */
  remember?: false;
    /** Where the page writes, said once beside its title; a section says its own only where it differs. None on a page that writes
     * nothing, or whose sections each write to an AIHub of their own. */
  scope?: SettingsScope;
};

export type SettingsNavGroup = { id: string; title?: string; pages: readonly SettingsNavPage[] };

const connected = (props: SettingsViewProps) => Boolean(props.workstation?.connected);
/** The host's sentence while its pf engine does not run. */
const engine = (props: SettingsViewProps) => [props.issues?.engine ? { id: 'engine', tone: 'error' as const, content: props.issues.engine } : undefined];

export const settingsNav: readonly SettingsNavGroup[] = [
  { id: 'interface', title: '界面', pages: [
    { id: 'appearance', label: '外观', icon: 'moon', scope: 'host', summary: appearanceSummary, render: ({ props }) => <AppearancePage props={props} /> },
    { id: 'preferences', label: '使用偏好', icon: 'settings', desktopOnly: true, scope: 'host', render: ({ props, navigate }) =>
      <PreferencesPage props={props} navigate={navigate} updateChannel={<SettingsUpdateChannel />} /> },
    { id: 'terminal', label: '终端', icon: 'terminal', scope: 'host', summary: terminalSummary, render: ({ props }) => <TerminalPage props={props} /> },
  ] },
  { id: 'host', title: '主机', pages: [
        // `target.host` naming another of the Mac app's hosts shows that host's page here (the host menu's 「管理…」).
    { id: 'workstation', label: '此主机', icon: 'computer', scope: 'host', read: props => props.polyforgeSettingsRead, summary: props => props.workstation?.name,
      render: ({ props, target, navigate }) => <SettingsWorkstations props={props} target={target} navigate={navigate} /> },
        // The Linux app's sandbox and which pages a phone leaves out come from here: the ui package reads neither the app bridge
        // nor this navigation.
    { id: 'health', label: '健康检查', icon: 'check',
      render: ({ props, navigate }) => <SettingsHealth connected={connected(props)} cells={props.cells} navigate={navigate}
        desktopOnly={page => Boolean(navPage(page)?.desktopOnly)}
        readLinuxSandbox={async () => {
          const app = (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
          const state = await app?.linuxSandbox?.();
          return state && { restricted: state.restricted, profile: state.profile, command: linuxSandboxCommand(state.template) };
        }} /> },
        // Sections: 'identity', 'account', 'gh'.
    { id: 'github', label: 'Git 与 GitHub', icon: 'link', scope: 'host', render: ({ props, target }) => <SettingsGitPage connected={connected(props)} target={target} /> },
        // Section 'devices' (手机), focus 'pair' (its 添加手机).
    { id: 'remote', label: '对外访问', icon: 'globe', scope: 'host', render: ({ props }) => <SettingsRemoteAccess connected={connected(props)} /> },
    { id: 'debug', label: '调试', icon: 'bug', shown: () => onPhone(), remember: false, render: ({ props, active }) => props.debugPanel?.(active) },
  ] },
  { id: 'agents', pages: [
        // Sections: 'install', 'auth', 'models', 'defaults', and its 子代理 tab's 'subagents' and 'types'.
    { id: 'models', label: 'Harness', icon: 'spark', scope: 'host', keep: true, summary: harnessSummary,
            // A section alone opens the list, and the row picked shows it there.
      detail: target => Boolean(target.harness),
      read: props => ({ loading: props.settingsLoading, error: props.settingsError }),
      render: ({ props, active, target, navigate }) => <SettingsModels key={`${props.workstation?.id ?? ''}-${connected(props)}-${Boolean(props.device)}`}
        props={props} active={active} harness={target.harness} place={target}
        onOpenDefaultChain={() => navigate('workstation', { section: 'default-chain' })}
        accountPanel={(harness, onAuthenticated, shown, revision, connections) => <HarnessAccount harness={harness} active={active && shown}
          revision={revision} connections={connections} connected={connected(props)} device={Boolean(props.device)} onAuthenticated={onAuthenticated} />} /> },
  ] },
  { id: 'aihub', title: 'AIHub', pages: [
    { id: 'cells', label: '连接', icon: 'grid', mount: 'aihub', scope: 'host', read: cellsRead, notices: cellsNotices, summary: cellsSummary,
      detail: target => Boolean(target.cell),
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
    { id: 'projects', label: '项目', icon: 'person', mount: 'aihub', desktopOnly: true, notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
        // The 用户 tab of an AIHub whose key is an admin's (desktopPlace).
    { id: 'users', label: '用户', icon: 'key', mount: 'aihub', desktopOnly: true, notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
  ] },
  { id: 'workspaces', pages: [
    { id: 'workspaces', label: '工作空间', icon: 'folder', mount: 'aihub', desktopOnly: true, scope: 'host', notices: engine,
      render: context => <SettingsPolyforge {...polyforgeExtras} {...context} /> },
  ] },
];

export function visibleNav(props: SettingsViewProps, phone = onPhone()): SettingsNavGroup[] {
  return settingsNav.map(group => ({ ...group, pages: group.pages.filter(page => !(phone && page.desktopOnly) && (page.shown?.(props) ?? true)) }))
    .filter(group => group.pages.length);
}

export const navPage = (id: SettingsPage | undefined) => settingsNav.flatMap(group => group.pages).find(page => page.id === id);

export function settingsPageOf(value: unknown): SettingsPage | undefined {
  return typeof value === 'string' && settingsNav.some(group => group.pages.some(page => page.id === value))
    ? value as SettingsPage : undefined;
}

/** A page not listed for these props lands on the first listed page of its group. */
export function landingPage(page: SettingsPage | undefined, groups: readonly SettingsNavGroup[]): SettingsNavPage {
  const rows = groups.flatMap(group => group.pages);
  const listed = rows.find(row => row.id === page);
  if (listed) return listed;
  const group = settingsNav.find(item => item.pages.some(row => row.id === page));
  const sibling = group && groups.find(item => item.id === group.id)?.pages[0];
  return sibling ?? rows[0];
}
