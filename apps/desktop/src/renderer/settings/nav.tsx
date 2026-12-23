import type { ReactNode } from 'react';
import { ClaudeLogin } from '@polyforge/ui/session/claude';
import { AgyLogin } from '@polyforge/ui/session/agy';
import { AppearancePage, appearanceSummary, PreferencesPage, TerminalPage, terminalSummary } from '@polyforge/ui/settings';
import { SettingsUpdateChannel } from './SettingsUpdateChannel.tsx';
import { SettingsFeedback, SettingsHealth } from '@polyforge/ui/host';
import { SettingsGitPage } from './SettingsGitIdentity.tsx';
import type { ClientAppBridge } from '../../shared/client-app-bridge.ts';
import { linuxSandboxCommand } from '../../shared/linux-sandbox.ts';
import { harnessSummary, harnesses, installationState, SettingsModels } from '@polyforge/ui/settings/models';
import { cellsNotices, cellsRead, cellsSummary, SettingsPolyforge, useProjectList, writeProject } from '@polyforge/ui/hub';
import type { ProjectList } from '@polyforge/ui/hub';
export { useProjectList };
import { harnessLabel } from '@polyforge/contract';
import type { Harness } from '@polyforge/contract';
import { WorkspacesTab } from '@polyforge/ui/workspace';
import { SettingsRemoteAccess } from './SettingsRemote.tsx';
import { adminCells } from '@polyforge/ui/hub';
import { builtinName } from '@polyforge/ui/kit/browser';
import { SettingsWorkstations } from './SettingsWorkstations.tsx';
import { AihubVersionSection } from './AihubUpgrade.tsx';
import { SettingsButler } from '@polyforge/ui/execution';
import { HubSection } from '../pages/ConfigSections.tsx';
import { onPhone } from '@polyforge/ui/kit/browser';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import type { SettingsScope } from '@polyforge/ui/kit/components';
import type { IconName, PageNotice } from '@polyforge/ui/kit/components';

/*
 * 设置's navigation: groups of pages, the one table the desktop dialog and the phone's two-level frame
 * both draw. A phone lists the groups: a group with a title is a titled list (界面, 主机, AIHub), one without a list of
 * pages that stand alone (Harness; 工作空间). A desktop's layout (desktopRows):
 * a narrow first column of categories, one line each — 界面 and 主机 (each its pages a second list beside the page),
 * Harness (its 子代理 a tab), AIHub (连接, 项目 and 用户 as the tabs of one page) and 工作空间; the same names a phone's
 * list and every 「设置 › …」 path use. A page lane adds its page as a row of its group here and nowhere else. On a phone a row says its page's `summary` at its right, and a page that lists objects
 * shows one a level deeper (dev.31 PHONESET): `detail` says which places name an object.
 */

/** What a page's render gets. */
export type SettingsPageContext = {
  props: SettingsViewProps;
  /** The page shown: a row sharing its `mount` renders for each of them. */
  page: SettingsPage;
  /** Whether it shows now (a `keep` page renders while another one shows). */
  active: boolean;
  /** Where on it 设置 opened, when it opened on this page (or one sharing its mount); else empty. */
  target: SettingsTarget;
  /** Goes to another page, at `target` there. */
  navigate: (page: SettingsPage, target?: SettingsTarget) => void;
  /** The project list read once by the settings shell, shared by the menu and the pages. */
  projects: ProjectList;
  /** A desktop menu view without a page of its own (adding an AIHub). */
  menu?: string;
  /** Leaves that menu view. */
  setMenu?: (menu?: string) => void;
  /** A desktop menu selection in place, with no remount. */
  select: (page: SettingsPage, target?: SettingsTarget, menu?: string) => void;
};

/*
 * The AIHub page's cross-domain parts, injected here: its 「版本与升级」 (the desktop's SSH bridge, AihubUpgrade.tsx), a
 * Cell's butler panel (the desktop's butler client), its config editor section (ConfigSections' context) and the 工作空间
 * tab it hosts (ui/workspace's page, which shares the AIHub mount).
 */
const polyforgeExtras = {
  versionSection: ({ server, admin }: { server: string | undefined; admin: boolean }) =>
    <AihubVersionSection server={server} admin={admin} />,
  butler: ({ cell }: { cell: string }) => <SettingsButler cell={cell} />,
  hubSection: ({ profile, writable }: { profile: string; writable: boolean }) => <HubSection profile={profile} writable={writable} />,
  workspacesTab: ({ props, selected, onSelect, navigate, section, projects }: {
    props: SettingsViewProps; selected?: string; onSelect: (selection: string | undefined) => void;
    navigate: (page: SettingsPage, target?: SettingsTarget) => void; section?: string; projects: ProjectList;
  }) => <WorkspacesTab props={props} selected={selected} onSelect={onSelect} navigate={navigate} section={section}
    createProject={async (profile, name) => { const result = await writeProject({ action: 'create', profile, name }); await projects.loadList(true); return result; }} />,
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
  /** Listed only while it answers true (a page only the Mac app has, one only an AIHub admin sees). */
  shown?: (props: SettingsViewProps) => boolean;
  /**
   * A desktop's page only (the phone's scope table): a phone does not list it, and 设置 opened at it on a
   * phone says to do this on a computer or a tablet instead (SettingsView DesktopOnly).
   */
  desktopOnly?: true;
  /** The data the page reads from App, its state atop the page (ReadState) with 「重试」. */
  read?: (props: SettingsViewProps) => { loading?: boolean; error?: string } | undefined;
  /** Notices of its own atop the page (the dialog's one notice place). */
  notices?: (props: SettingsViewProps) => readonly (PageNotice | undefined)[];
  /**
   * Its value in a word or two (浅色, 2 个), at its row's right in a phone's list (M-DESIGN; a desktop's navigation shows
   * none), from what 设置 has read already: undefined while unknown or when there is nothing to say.
   */
  summary?: (props: SettingsViewProps) => string | undefined;
  /**
   * A page that lists objects (ui.tsx useDetailLevel): whether 设置 opened at `target` names one of its objects, or a
   * place on one (a section, a field). A phone then shows that object a level deeper, not the list.
   */
  detail?: (target: SettingsTarget) => boolean;
  /** false: never the page 设置 opens on next time (调试: going there writes nothing). */
  remember?: false;
  /**
   * Where the page writes (UI-COPY A22): said once beside its title; a section says its own only where it
   * differs. None on a page that writes nothing, or whose sections each write to an AIHub of their own (项目, 用户).
   */
  scope?: SettingsScope;
};

/**
 * A desktop's first-level row a group is: `list` shows its pages as a second list beside
 * the page (界面, 主机), `tabs` as the tabs of one page (AIHub, SettingsPolyforge). A group without one lists each of its
 * pages as a row of its own. A phone ignores it. A page added to a group lands in its row's list or tabs by itself.
 */
export type SettingsCategory = { id: string; label: string; icon: IconName; kind: 'list' | 'tabs' };

export type SettingsNavGroup = { id: string; title?: string; category?: SettingsCategory; pages: readonly SettingsNavPage[] };



const connected = (props: SettingsViewProps) => Boolean(props.workstation?.connected);
/** The host's sentence while its pf engine does not run (F2), atop every AIHub page and 工作空间. */
const engine = (props: SettingsViewProps) => [props.issues?.engine ? { id: 'engine', tone: 'error' as const, content: props.issues.engine } : undefined];

export const settingsNav: readonly SettingsNavGroup[] = [
  { id: 'interface', title: '界面', category: { id: 'interface', label: '界面', icon: 'moon', kind: 'list' }, pages: [
    { id: 'appearance', label: '外观', icon: 'moon', scope: 'host', summary: appearanceSummary, render: ({ props }) => <AppearancePage props={props} /> },
    { id: 'preferences', label: '使用偏好', icon: 'settings', desktopOnly: true, scope: 'host', render: ({ props, navigate }) =>
      <PreferencesPage props={props} navigate={navigate} updateChannel={<SettingsUpdateChannel />} /> },
    { id: 'terminal', label: '终端', icon: 'terminal', scope: 'host', summary: terminalSummary, render: ({ props }) => <TerminalPage props={props} /> },
  ] },
  { id: 'host', title: '主机', category: { id: 'host', label: '主机', icon: 'computer', kind: 'list' }, pages: [
    // 此主机; `target.host` naming another of the Mac app's hosts shows that host's page here (the host menu's 「管理…」).
    { id: 'workstation', label: '此主机', icon: 'computer', scope: 'host', read: props => props.polyforgeSettingsRead, summary: props => props.workstation?.name,
      render: ({ props, target, navigate }) => <SettingsWorkstations props={props} target={target} navigate={navigate} /> },
    // 健康检查 (dev.31 HEALTH): the shown host's pf doctor and its components in one list, each with its fix. The app's
    // own computer (the Linux app's sandbox) and which pages a phone leaves out come from the desktop (the ui package
    // reads neither the app bridge nor this navigation).
    { id: 'health', label: '健康检查', icon: 'check',
      render: ({ props, navigate }) => <SettingsHealth connected={connected(props)} cells={props.cells} navigate={navigate}
        desktopOnly={page => Boolean(navPage(page)?.desktopOnly)}
        readLinuxSandbox={async () => {
          const app = (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
          const state = await app?.linuxSandbox?.();
          return state && { restricted: state.restricted, profile: state.profile, command: linuxSandboxCommand(state.template) };
        }} /> },
    // Git 与 GitHub: sections 'identity' 提交身份, 'account' GitHub 账号, 'gh' gh 命令行.
    { id: 'github', label: 'Git 与 GitHub', icon: 'link', scope: 'host', render: ({ props }) => <SettingsGitPage connected={connected(props)} /> },
    // 对外访问: section 'devices' (手机; focus 'pair' its 添加手机).
    { id: 'remote', label: '对外访问', icon: 'globe', scope: 'host', render: ({ props }) => <SettingsRemoteAccess connected={connected(props)} /> },
    { id: 'debug', label: '调试', icon: 'bug', shown: () => onPhone(), remember: false, render: ({ props, active }) => props.debugPanel?.(active) },
  ] },
  { id: 'agents', pages: [
    // Harness reads the host's settings, its session defaults and model connections (App's settingsLoading/Error).
    // Its sections open by openSettings('models', { harness, section }): 'install', 'auth', 'models', 'defaults',
    // and its 子代理 tab's 'subagents' and 'types' (子代理 is no page of its own).
    { id: 'models', label: 'Harness', icon: 'spark', scope: 'host', keep: true, summary: harnessSummary,
      // A Harness named (M-DESIGN: Harness › Pi); a section alone opens the list, and the row picked shows it there.
      detail: target => Boolean(target.harness),
      read: props => ({ loading: props.settingsLoading, error: props.settingsError }),
      render: ({ props, active, target, navigate }) => <SettingsModels key={`${props.workstation?.id ?? ''}-${Boolean(props.claudeLoginEnabled)}-${Boolean(props.agyLoginEnabled)}`}
        props={props} active={active} harness={target.harness} section={target.section}
        onOpenDefaultChain={() => navigate('workstation', { section: 'default-chain' })}
        claudePanel={(onAuthenticated, shown, revision) => <ClaudeLogin active={active && shown} hidden={!shown} revision={revision}
          enabled={Boolean(props.claudeLoginEnabled)} onAuthenticated={onAuthenticated} />}
        agyPanel={(onAuthenticated, shown, revision) => <AgyLogin active={active && shown} hidden={!shown} revision={revision}
          enabled={Boolean(props.agyLoginEnabled)} onAuthenticated={onAuthenticated} />} /> },
  ] },
  { id: 'aihub', title: 'AIHub', category: { id: 'aihub', label: 'AIHub', icon: 'grid', kind: 'tabs' }, pages: [
    { id: 'cells', label: '连接', icon: 'grid', mount: 'aihub', scope: 'host', read: cellsRead, notices: cellsNotices, summary: cellsSummary,
      detail: target => Boolean(target.cell),
      render: ({ props, target, navigate, projects, menu, setMenu, select }) => <SettingsPolyforge {...polyforgeExtras} props={props} projects={projects} menu={menu} setMenu={setMenu} selectPage={select} tab="cells" target={target} navigate={navigate} /> },
    { id: 'projects', label: '项目', icon: 'person', mount: 'aihub', desktopOnly: true, notices: engine,
      render: ({ props, target, navigate, projects, select }) => <SettingsPolyforge {...polyforgeExtras} props={props} projects={projects} selectPage={select} tab="projects" target={target} navigate={navigate} /> },
    // An AIHub admin's page only (owner W:859): listed once the host's key reads admin on some AIHub.
    { id: 'users', label: '用户', icon: 'key', mount: 'aihub', desktopOnly: true, notices: engine, shown: props => adminCells(props).length > 0,
      render: ({ props, target, navigate, projects, select }) => <SettingsPolyforge {...polyforgeExtras} props={props} projects={projects} selectPage={select} tab="users" target={target} navigate={navigate} /> },
  ] },
  { id: 'workspaces', pages: [
    { id: 'workspaces', label: '工作空间', icon: 'folder', mount: 'aihub', desktopOnly: true, scope: 'host', notices: engine,
      render: ({ props, target, navigate, projects, select }) => <SettingsPolyforge {...polyforgeExtras} props={props} projects={projects} selectPage={select} tab="workspaces" target={target} navigate={navigate} /> },
  ] },
  { id: 'help', pages: [
    // 帮助与反馈: a report to the maintainers and 「我的反馈」, the user's GitHub issues (SettingsFeedback.tsx); a phone has it too.
    { id: 'feedback', label: '帮助与反馈', icon: 'bug', render: ({ props }) => <SettingsFeedback connected={connected(props)} /> },
  ] },
];

/** A desktop's first-level row: a category's pages, or a page standing alone (its own label and icon). */
export type SettingsNavRow = { id: string; label: string; icon: IconName; kind: 'list' | 'tabs' | 'page'; pages: readonly SettingsNavPage[] };

/** The listed groups as a desktop's first level (a narrow column of one-line categories). */
export function desktopRows(groups: readonly SettingsNavGroup[]): SettingsNavRow[] {
  const rows: SettingsNavRow[] = [];
  for (const group of groups) {
    const { category } = group;
    if (!category) {
      rows.push(...group.pages.map(page => ({ id: page.id, label: page.label, icon: page.icon, kind: 'page' as const, pages: [page] })));
      continue;
    }
    const row = rows.find(item => item.id === category.id);
    if (row) row.pages = [...row.pages, ...group.pages];
    else rows.push({ ...category, pages: group.pages });
  }
  return rows;
}

/** The groups and pages listed for these props; on a phone none of a desktop's pages. */
export function visibleNav(props: SettingsViewProps, phone = onPhone()): SettingsNavGroup[] {
  return settingsNav.map(group => ({ ...group, pages: group.pages.filter(page => !(phone && page.desktopOnly) && (page.shown?.(props) ?? true)) }))
    .filter(group => group.pages.length);
}

export type DesktopMenuHub = {
  /** The menu row's key: the Cell id, or builtinRowId for the built-in AIHub. */
  cell: string;
  label: string;
  builtin?: boolean;
  /** Status not healthy: the row carries a dot. */
  dot?: boolean;
  /** An AIHub the host's key administers. */
  admin?: boolean;
  projects: readonly { name: string; status?: string; cell: string }[];
};

export type DesktopMenuData = {
  pages: readonly { id: string; title: string; pages: readonly SettingsNavPage[] }[];
  harnesses: readonly { id: Harness; name: string; note?: string }[];
  hubs: readonly DesktopMenuHub[];
  projects: readonly { cell: string; name: string }[];
  workspaces: readonly { path: string; name: string; disabled: boolean }[];
  unregistered: number;
  canAddWorkspace: boolean;
  canAddCell: boolean;
};

/** The desktop menu's rows, derived from settingsNav and the settings the shell already read. */
export function desktopMenu(props: SettingsViewProps, groups: readonly SettingsNavGroup[], projects: ProjectList): DesktopMenuData {
  const projectCells = projects.list.data?.cells ?? [];
  const listed = props.cells?.filter(cell => !(cell.id === 'default' && cell.identity) && cell.identity !== 'placeholder') ?? [];
  const builtinShown = props.cells?.some(cell => cell.id === 'default' && cell.identity === 'builtin');
  const builtinState = props.workspaces?.cells.find(cell => cell.profile === 'default')?.builtin;
  const admin = adminCells(props);
  const hubProjects = (profile: string, cell: string) => {
    const found = projectCells.find(item => item.profile === profile);
    return (found?.projects ?? []).map(row => ({ name: row.name, status: row.status, cell }));
  };
  const hubs: DesktopMenuHub[] = [
    ...(builtinShown ? [{ cell: ':builtin', label: builtinName, builtin: true,
      dot: Boolean(builtinState && builtinState !== 'running'), admin: admin.some(item => item.profile === 'default'),
      projects: hubProjects('default', ':builtin') }] : []),
    ...listed.map(cell => ({ cell: cell.id, label: cell.name ?? cell.id,
      dot: Boolean(cell.state && cell.state !== 'serving'), admin: admin.some(item => item.profile === cell.id),
      projects: hubProjects(cell.id, cell.id) })),
  ];
  const spaces = props.workspaces?.workspaces ?? [];
  const pages = ['interface', 'host', 'help'].flatMap(id => {
    const group = groups.find(item => item.id === id);
    return group ? [{ id, title: group.title ?? (id === 'help' ? '其他' : id), pages: group.pages }] : [];
  });
  return {
    pages,
    harnesses: harnesses.map(id => {
      const { state, updating } = installationState(props.harnessSetup, id);
      return { id, name: harnessLabel(id), note: updating ? '更新中…' : state === 'missing' ? '未安装' : undefined };
    }),
    hubs,
    projects: hubs.flatMap(hub => hub.projects.map(row => ({ cell: hub.cell, name: row.name }))),
    workspaces: spaces.map(item => ({ path: item.path, name: item.name, disabled: Boolean(item.disabled) })),
    unregistered: props.workspaces?.unregistered.length ?? 0,
    canAddWorkspace: Boolean(props.onAddWorkspace),
    canAddCell: Boolean(props.onAddCell) && Boolean(props.workstation?.connected) && props.canAddCells === true &&
      !props.polyforgeSettingsRead?.loading && !props.polyforgeSettingsRead?.error,
  };
}

/** The navigation's page `id`, listed or not. */
export const navPage = (id: SettingsPage | undefined) => settingsNav.flatMap(group => group.pages).find(page => page.id === id);

/** A remembered page's id, when the navigation knows it. */
export function settingsPageOf(value: unknown): SettingsPage | undefined {
  return typeof value === 'string' && settingsNav.some(group => group.pages.some(page => page.id === value))
    ? value as SettingsPage : undefined;
}

/**
 * The row an opening at `page` lands on: that page when listed; one not listed for these props, the first listed page
 * of its group; nothing given, the first page.
 */
export function landingPage(page: SettingsPage | undefined, groups: readonly SettingsNavGroup[]): SettingsNavPage {
  const rows = groups.flatMap(group => group.pages);
  const listed = rows.find(row => row.id === page);
  if (listed) return listed;
  const group = settingsNav.find(item => item.pages.some(row => row.id === page));
  const sibling = group && groups.find(item => item.id === group.id)?.pages[0];
  return sibling ?? rows[0];
}
