import { Fragment, useId, useState } from 'react';
import type { ComponentProps, ReactNode } from 'react';
import { harnessLabel } from '@polyforge/contract';
import { Icon } from '@polyforge/ui/kit/components';
import { builtinName } from '@polyforge/ui/kit/browser';
import { adminCells, builtinRowId } from '@polyforge/ui/hub';
import type { ProjectList } from '@polyforge/ui/hub';
import { harnesses } from '@polyforge/ui/settings/models';
import type { SettingsPage, SettingsTarget, SettingsViewProps } from '@polyforge/ui/settings';
import type { ClientHosts } from '../client-workstations.ts';
import type { SettingsNavGroup } from './nav.tsx';

/*
 * 设置's menu on a desktop: groups of which one is open, each listing its objects; picking one shows its page. It is
 * derived from settingsNav's pages and the settings the shell already read (desktopMenu); desktopPlace says which object
 * a page shows when none, or one that is gone, is named.
 */

type Hub = {
  /** The Cell id, or builtinRowId for the built-in AIHub. */
  cell: string;
  label: string;
  /** Its state is not a healthy one: the row carries a dot. */
  dot: boolean;
  admin: boolean;
  /** `used`: bound to a workspace of this host. Undefined until the project list is read. */
  projects?: readonly { name: string; used: boolean; deactivated: boolean }[];
};
type Item = { page: SettingsPage; target?: SettingsTarget; label: string; dim?: boolean };
export type DesktopMenuData = {
  hubs: readonly Hub[];
  workspaces: readonly { path: string; name: string; disabled: boolean }[];
  unregistered: number;
  projectsRead: boolean;
  canAddHub: boolean;
  canAddWorkspace: boolean;
  /** The groups in order; AIHub's items are `hubs`. */
  groups: readonly { id: string; label: string; items: readonly Item[] }[];
};

const unregistered = 'unregistered';
/** Each group's icon, before its name. */
const groupIcons: Record<string, ComponentProps<typeof Icon>['name']> = { interface: 'moon', host: 'computer', agents: 'spark', aihub: 'grid', workspaces: 'folder', feedback: 'bug' };

export function desktopMenu(props: SettingsViewProps, nav: readonly SettingsNavGroup[], projects: ProjectList, target: SettingsTarget,
  hosts: ClientHosts | undefined): DesktopMenuData {
  const spaces = props.workspaces?.workspaces ?? [];
  const admins = adminCells(props).map(item => item.profile);
  const hub = (cell: string, profile: string, label: string, dot: boolean): Hub => {
    const used = new Set(spaces.flatMap(space => space.bindings).filter(binding => binding.profile === profile).flatMap(binding => binding.projects));
    return { cell, label, dot, admin: admins.includes(profile),
      projects: projects.list.data && (projects.list.data.cells.find(item => item.profile === profile)?.projects ?? [])
        .map(row => ({ name: row.name, used: used.has(row.name), deactivated: row.status === 'deactivated' })) };
  };
  const builtin = props.cells?.some(cell => cell.id === 'default' && cell.identity === 'builtin');
  const builtinState = props.workspaces?.cells.find(cell => cell.profile === 'default')?.builtin;
  const hubs = [
    ...builtin ? [hub(builtinRowId, 'default', builtinName, ['starting', 'stopped', 'failed', 'disabled'].includes(builtinState ?? ''))] : [],
    ...(props.cells ?? []).filter(cell => !(cell.id === 'default' && cell.identity) && cell.identity !== 'placeholder')
      .map(cell => hub(cell.id, cell.id, cell.name ?? cell.id, Boolean(cell.state && cell.state !== 'serving'))),
  ];
  // Another of the Mac app's hosts being managed (openSettings' `host`): a row of its own while its page shows.
  const managed = hosts?.rows?.find(row => row.id === target.host && !row.current);
  const pages = (id: string): Item[] => nav.find(group => group.id === id)?.pages.map(({ id: page, label }) => ({ page, label })) ?? [];
  const [thisHost, ...hostPages] = pages('host');
  return { hubs, workspaces: spaces.map(({ path, name, disabled }) => ({ path, name, disabled: Boolean(disabled) })),
    unregistered: props.workspaces?.unregistered.length ?? 0, projectsRead: Boolean(projects.list.data),
    canAddHub: Boolean(props.onAddCell && props.canAddCells && props.workstation?.connected) && !props.polyforgeSettingsRead?.loading && !props.polyforgeSettingsRead?.error,
    canAddWorkspace: Boolean(props.renderWorkspaceAdd),
    groups: [
      { id: 'interface', label: '界面', items: pages('interface') },
      { id: 'host', label: '主机', items: [thisHost, ...managed ? [{ page: 'workstation' as const, target: { host: managed.id }, label: managed.name }] : [], ...hostPages] },
      { id: 'agents', label: 'Harness', items: harnesses.map(harness => ({ page: 'models', target: { harness }, label: harnessLabel(harness) })) },
      { id: 'aihub', label: 'AIHub', items: hubs.map(({ cell, label }) => ({ page: 'cells', target: { cell }, label })) },
      { id: 'workspaces', label: '工作空间', items: [
        ...spaces.map(space => ({ page: 'workspaces' as const, target: { workspace: space.path }, label: space.name, dim: Boolean(space.disabled) })),
        ...props.workspaces?.unregistered.length ? [{ page: 'workspaces' as const, target: { workspace: unregistered }, label: '未登记的映射' }] : [],
      ] },
      { id: 'feedback', label: '帮助与反馈', items: [] },
    ] };
}

/** Where 设置 shows `page` at `target`: a page that lists objects at the object named, or at its first one. */
export function desktopPlace(page: SettingsPage, target: SettingsTarget, menu: DesktopMenuData): { page: SettingsPage; target: SettingsTarget } {
  const { hubs, workspaces } = menu;
  switch (page) {
    case 'models': return { page, target: { ...target, harness: target.harness ?? harnesses[0] } };
    case 'users': return desktopPlace('cells', { ...target, cell: target.cell ?? hubs.find(hub => hub.admin)?.cell, section: 'users' }, menu);
    case 'workspaces': {
      if (target.section === 'add') return { page, target };
      const listed = workspaces.some(item => item.path === target.workspace) || (target.workspace === unregistered && menu.unregistered > 0);
      const first = (workspaces.find(item => !item.disabled) ?? workspaces[0])?.path ?? (menu.unregistered ? unregistered : undefined);
      return { page, target: listed || !first ? target : { ...target, workspace: first } };
    }
    case 'cells': case 'projects': {
      if (target.section === 'add') return { page, target };
      if (!hubs.length) return { page: menu.projectsRead ? 'cells' : page, target };
      // The built-in AIHub is pf's default Cell: a link may name it so.
      const named = hubs.find(hub => hub.cell === target.cell) ?? (target.cell === 'default' ? hubs.find(hub => hub.cell === builtinRowId) : undefined);
      const hub = named ?? (page === 'projects' ? hubs.find(item => item.projects?.length) : undefined) ?? hubs[0];
      const project = page === 'cells' ? undefined : named && target.project ? target.project : hub.projects?.[0]?.name;
      const gone = hub.projects && !hub.projects.some(item => item.name === project);
      return page === 'cells' || gone ? { page: 'cells', target: { ...target, cell: hub.cell, project: undefined } }
        : { page, target: { ...target, cell: hub.cell, project } };
    }
    default: return { page, target };
  }
}

/** A place as its menu row's key. */
function rowOf(page: SettingsPage, target: SettingsTarget = {}, items: readonly Item[] = []) {
  if (page === 'cells') return target.section === 'add' ? 'cells/+' : `cells/${target.cell ?? ''}`;
  if (page === 'projects') return `projects/${target.cell}/${target.project}`;
  if (page === 'models') return `models/${target.harness}`;
  if (page === 'workspaces') return target.section === 'add' ? 'workspaces/+' : `workspaces/${target.workspace ?? ''}`;
  return page === 'workstation' && items.some(item => item.target?.host === target.host && target.host) ? `workstation/${target.host}` : page;
}
const groupOf = (menu: DesktopMenuData, page: SettingsPage) => page === 'cells' || page === 'projects' ? 'aihub'
  : menu.groups.find(group => group.id === page || group.items.some(item => item.page === page))?.id ?? '';

export function DesktopMenu({ menu, page, target, pick }: {
  menu: DesktopMenuData; page: SettingsPage; target: SettingsTarget;
  /** Shows a place without taking the focus off its row. */
  pick: (page: SettingsPage, target?: SettingsTarget) => void;
}) {
  const baseId = useId();
  const items = menu.groups.flatMap(group => group.items);
  const current = rowOf(page, target, items);
  // The group open: the shown page's, again on every page shown, until another one is opened or it is closed.
  const [open, setOpen] = useState({ at: current, group: groupOf(menu, page) });
  if (open.at !== current) setOpen({ at: current, group: groupOf(menu, page) });
  // The AIHub whose projects outside every workspace are listed too.
  const [allOf, setAllOf] = useState<string>();
  // In a narrow window the menu folds under the page's name.
  const [unfolded, setUnfolded] = useState(false);

  const row = ({ page: at, target: place, label, dim }: Item, level: 1 | 2, dot = false): ReactNode => {
    const key = rowOf(at, place, items);
    return <button key={key} type="button" className="pf-menu-row" data-level={level} data-dim={dim || undefined} title={dim ? '已停用' : undefined} data-settings-page={at}
      data-cell={place?.cell} aria-current={key === current ? 'page' : undefined} aria-describedby={dot ? `${baseId}-dot` : undefined}
      onClick={() => { pick(at, place); setUnfolded(false); }}><span title={dim ? `${label}（已停用）` : label}>{label}</span>{dot && <Dot />}</button>;
  };
  const add = (label: string, onClick: () => void, key?: string, disabled?: boolean) => <button type="button" className="pf-menu-add" aria-label={label}
    title={label} disabled={disabled} aria-current={key === current ? 'page' : undefined} onClick={() => { onClick(); setUnfolded(false); }}><Icon name="plus" /></button>;
  /** The projects under the AIHub shown: the ones a workspace here uses and the one shown, then 「其余 N 个」. */
  const projectsOf = ({ cell, projects = [] }: Hub) => {
    const all = allOf === cell;
    const rest = projects.filter(project => !project.used).length;
    return <Fragment key="projects">
      {projects.filter(project => all || project.used || (page === 'projects' && project.name === target.project)).map(({ name, deactivated }) =>
        row({ page: 'projects', target: { cell, project: name }, label: deactivated ? `${name}（已停用）` : name }, 2))}
      {rest > 0 && <button key="rest" type="button" className="pf-menu-row" data-level={2} aria-expanded={all}
        onClick={() => setAllOf(all ? undefined : cell)}>{all ? '收起' : `其余 ${rest} 个`}</button>}
    </Fragment>;
  };
  const inHub = (cell: string) => target.section !== 'add' && target.cell === cell && (page === 'cells' || page === 'projects');
  const shown = items.find(item => rowOf(item.page, item.target, items) === current)?.label ?? (page === 'projects' ? target.project
    : target.section === 'add' ? page === 'cells' ? '添加 AIHub' : '添加工作空间' : menu.groups.find(group => group.id === groupOf(menu, page))?.label);
  return <>
    <button type="button" className="pf-menu-toggle" aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
      <span>{shown}</span><Icon name="chevron" /></button>
    <div className="pf-menu" data-unfolded={unfolded || undefined}>
      <span id={`${baseId}-dot`} hidden>状态异常</span>
      {menu.groups.map(({ id, label, items: rows }) => {
        const expanded = open.group === id;
        const dot = id === 'aihub' && !expanded && menu.hubs.some(hub => hub.dot);
        // A group with nothing in it is its page: the feedback, or an empty list with its way to add one.
        const alone: SettingsPage | undefined = rows.length ? undefined : id === 'feedback' ? id : id === 'aihub' ? 'cells' : 'workspaces';
        return <div key={id} role="group" aria-label={label}>
          <div className="pf-menu-head">
            {alone ? <button type="button" className="pf-menu-row" data-settings-page={alone} onClick={() => { pick(alone); setUnfolded(false); }}
              aria-current={page === alone && target.section !== 'add' ? 'page' : undefined}><Icon name={groupIcons[id]} /><span>{label}</span></button>
              : <button type="button" className="pf-menu-row" aria-expanded={expanded} aria-describedby={dot ? `${baseId}-dot` : undefined}
                onClick={() => setOpen({ at: current, group: expanded ? '' : id })}><Icon name={groupIcons[id]} /><span>{label}</span>{dot && <Dot />}</button>}
            {id === 'aihub' && add('添加 AIHub', () => pick('cells', { ...target.cell && { cell: target.cell }, section: 'add' }), 'cells/+', !menu.canAddHub)}
            {id === 'workspaces' && menu.canAddWorkspace && add('添加工作空间', () => pick('workspaces', { section: 'add' }), 'workspaces/+')}
          </div>
          {expanded && (id === 'aihub' ? menu.hubs.map((hub, index) => [row(rows[index], 1, hub.dot), inHub(hub.cell) && projectsOf(hub)])
            : rows.map(item => row(item, 1)))}
        </div>;
      })}
    </div>
  </>;
}

const Dot = () => <span className="pf-menu-dot" title="状态异常" aria-hidden="true" />;
