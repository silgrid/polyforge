import { useEffect, useState } from 'react';
import type { FocusEvent, ReactNode } from 'react';
import { hubNamePattern } from '@polyforge/contract';
import type { WorkspaceIndex } from '@polyforge/contract';
import { FailureReason } from '@polyforge/ui/kit/components';
import { GroupField, GroupSecret, InlineAdd, InlineField, InlineSecret, useInlineGroup } from '@polyforge/ui/kit/components';
import type {
  SettingsCell, SettingsHostTimeout, SettingsPage, SettingsRotateResult, SettingsRotateStatus, SettingsServerStatus, SettingsTarget, SettingsViewProps,
} from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, PageTabs, useDetailLevel } from '@polyforge/ui/kit/components';
import { PageBody, SettingBlock, SettingRow, SettingsSection } from '@polyforge/ui/kit/components';
import type { BadgeTone, PageNotice, PageTab } from '@polyforge/ui/kit/components';
import { HubProjects, ProjectsView, projectMeta, SettingsProjects } from './SettingsProjects.tsx';
import type { ProjectList } from './SettingsProjects.tsx';
import { writeProject } from './projects-client.ts';
import { adminCells, SettingsUsers } from './SettingsUsers.tsx';
import { HubManagement } from './HubManagement.tsx';
import { usePhone } from '@polyforge/ui/kit/browser';
import { AihubEmpty, BuiltinDetails, BuiltinRow, builtinRowId } from './SettingsAihub.tsx';
import { builtinName } from '../kit/aihub-label.ts';
import { ConfirmActionDialog, useConfirmAction } from '@polyforge/ui/kit/components';

/** The AIHub pages (连接, 项目, 用户) and 工作空间: one mounted part while any of them shows (nav.tsx `mount`). */
export type PolyforgeTab = 'cells' | 'projects' | 'users' | 'workspaces';
type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/** The page's cross-domain parts, injected by the composition that renders it (nav.tsx). */
export type PolyforgeExtras = {
  /** The 工作空间 tab this page hosts while it shows (ui/workspace's, cross-domain here). */
  workspacesTab?: (input: { props: SettingsViewProps; selected?: string; onSelect: (selection: string | undefined) => void; navigate: Navigate;
    section?: string }) => ReactNode;
  /** 「版本与升级」 under an AIHub's details (the desktop's SSH bridge, AihubUpgrade.tsx). */
  versionSection?: (input: { server: string | undefined; admin: boolean }) => ReactNode;
  /** A Cell's butler panel under its details (the desktop's butler-client). */
  butler?: (input: { cell: string }) => ReactNode;
  /** The AIHub's config editor section under its details (the composition's ConfigSections). */
  hubSection?: (input: { profile: string; writable: boolean }) => ReactNode;
};

export function SettingsPolyforge({ props, tab, target, navigate, workspacesTab, versionSection, butler, hubSection, projects, menu, setMenu, selectPage }: {
  props: SettingsViewProps;
  tab: PolyforgeTab;
  /** Where 设置 opened: the AIHub (`cell`), its project and the workspace these pages start on. */
  target: SettingsTarget;
  navigate: Navigate;
  /** The project list read once by the settings shell. */
  projects: ProjectList;
  /** The desktop menu view adding an AIHub. */
  menu?: string;
  setMenu?: (menu?: string) => void;
  selectPage?: (page: SettingsPage, target?: SettingsTarget) => void;
} & PolyforgeExtras) {
  // The selections outlive a switch between these pages.
  const [cell, selectCell] = useState(target.cell);
  const [project, selectProject] = useState(target.project);
  const [workspace, selectWorkspace] = useState(target.workspace);
  // A desktop menu row changes the selected object in place, without remounting this page.
  useEffect(() => { if ('cell' in target) selectCell(target.cell); }, [target.cell]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if ('project' in target) selectProject(target.project); }, [target.project]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if ('workspace' in target) selectWorkspace(target.workspace); }, [target.workspace]); // eslint-disable-line react-hooks/exhaustive-deps
  // A desktop shows 连接, 项目 and 用户 as one page, the tabs of the AIHub picked; a phone as three pages.
  const phone = usePhone();
  const merged = !phone && tab !== 'workspaces';
  return <>
    {tab === 'projects' && !merged ? <SettingsProjects props={props} target={target} navigate={navigate} />
      : tab === 'users' && !merged ? <SettingsUsers props={props} target={target} />
      : tab === 'workspaces' ? workspacesTab?.({ props, selected: workspace, onSelect: selectWorkspace, navigate, section: target.section, projects })
      : <Cells props={props} id={cell} select={selectCell} navigate={navigate}
        merged={merged ? { tab, project, selectProject, projects, target } : undefined}
        menu={menu} setMenu={setMenu} selectPage={selectPage}
        versionSection={versionSection} butler={butler} hubSection={hubSection} />}
  </>;
}

/**
 * 连接's notices atop the page: the pf engine down (F2), and the Cell list pf could not read (the page's sentence, then
 * pf's cause with 「复制详情」). The Harness sessions' skill link is Harness's notice (nav.tsx, inventory b10).
 */
export function cellsNotices(props: SettingsViewProps): (PageNotice | undefined)[] {
  const { issues, failures } = props;
  return [
    issues?.engine ? { id: 'engine', tone: 'error', content: issues.engine } : undefined,
    issues?.cells || failures?.cells ? { id: 'cells', tone: 'error', role: 'note', content: <>
      {issues?.cells && <p>{issues.cells}</p>}
      <FailureReason failure={failures?.cells} />
    </> } : undefined,
  ];
}

/** 连接's read atop the page: the settings read, a refusal of this account in the page's own words. */
export function cellsRead(props: SettingsViewProps) {
  const read = props.polyforgeSettingsRead;
  return read?.status === 403 && read.error ? { ...read, error: '当前账号无权读取或添加 AIHub。' } : read;
}

/** 连接's value in 设置's list on a phone (nav.tsx summary): the AIHubs listed (pf's unset placeholder is none). */
export function cellsSummary(props: SettingsViewProps) {
  const listed = props.cells?.filter(cell => cell.identity !== 'placeholder').length;
  return listed ? `${listed} 个` : undefined;
}

const states: Record<string, string> = { serving: '运行中', degraded: '降级', invalid: '配置无效', removed: '已移除', pending: '待应用' };
// The design's status pills: running is blue, a Cell that needs the owner is amber, a broken one red.
const stateTones: Record<string, BadgeTone> = { serving: 'blue', degraded: 'amber', pending: 'amber', invalid: 'red' };

/** Each Cell's projects per mapped directory, from the workspace index; undefined while that Cell's pf mappings are unknown. */
function cellMappings(index: WorkspaceIndex | undefined, profile: string) {
  const ref = index?.cells.find(cell => cell.profile === profile);
  if (!index || index.unavailable || !ref || ref.unreadable) return;
  const rows = [...index.workspaces.flatMap(({ path, bindings }) => bindings.map(binding => ({ path, ...binding }))), ...index.unregistered];
  return new Map(rows.filter(row => row.profile === profile).map(row => [row.path, row.projects] as const));
}

/**
 * A desktop's AIHub page: 连接, 项目 and 用户 as the tabs of the AIHub picked; its projects fold under its
 * row in the list, a project picked there shows on 项目.
 */
type Merged = { tab: PolyforgeTab; project?: string; selectProject: (project?: string) => void; projects: ProjectList; target: SettingsTarget };
const aihubTabs: readonly PageTab<PolyforgeTab>[] = [{ id: 'cells', label: '详情' }, { id: 'users', label: '用户' }];

function Cells({ props, id, select, navigate, merged, versionSection, butler, hubSection, menu, setMenu, selectPage }: {
  props: SettingsViewProps; id?: string; select: (id?: string) => void; navigate: Navigate; merged?: Merged;
  menu?: string; setMenu?: (menu?: string) => void; selectPage?: (page: SettingsPage, target?: SettingsTarget) => void;
} & Pick<PolyforgeExtras, 'versionSection' | 'butler' | 'hubSection'>) {
  const [added, setAdded] = useState<string>();
  const [adding, setAdding] = useState(false);
  // Counts the page's 「刷新」: the project shown on 项目 is read again with the rest.
  const [revision, setRevision] = useState(0);
  const { cells, onAddCell, onRefreshSettings, onSetCellLimit, workstation } = props;
  const connected = Boolean(workstation?.connected);
  const read = props.polyforgeSettingsRead;
  // Why 「添加 AIHub」 is off. The read's own state shows atop the page; the host's reasons show beside the button (X-P15).
  const reason = !connected || read?.loading || read?.error ? undefined
    : props.canAddCells === false ? props.issues?.cellAdd ?? '主机未开放添加 AIHub。'
    : props.canAddCells !== true || !onAddCell ? '当前连接不支持添加 AIHub。' : undefined;
  const blocked = !connected ? '未连接主机。' : read?.loading ? '正在读取 AIHub…' : read?.error ? '读不到 AIHub 配置，暂不能添加。' : reason;
  // The built-in AIHub takes the default Cell's place (it is pf's default Cell); pf's unset placeholder is never shown.
  const defaultCell = cells?.find(cell => cell.id === 'default');
  const builtinShown = defaultCell?.identity === 'builtin';
  const builtinState = props.workspaces?.cells.find(cell => cell.profile === 'default')?.builtin;
  const listed = cells?.filter(cell => !(cell.id === 'default' && cell.identity)) ?? [];
  const builtinSelected = builtinShown && (id === builtinRowId || !listed.some(cell => cell.id === id));
  const selected = builtinSelected ? undefined : listed.find(cell => cell.id === id) ?? listed[0];
  const writable = connected && (selected?.state === 'serving' || selected?.state === 'degraded');
  // No AIHub at all: no other one and no built-in one.
  const empty = Boolean(connected && cells && !read?.loading && !read?.error && !listed.length && !builtinShown);
  // On a phone the AIHubs are a list; the one picked shows a level deeper under its details' title (ui.tsx useDetailLevel).
  const level = useDetailLevel(empty ? undefined : builtinSelected ? builtinName : selected && cellTitle(selected));
  const builtinMappings = cellMappings(props.workspaces, 'default');
  const builtinWritable = connected && defaultCell?.identity === 'builtin' &&
    (defaultCell.state === 'serving' || defaultCell.state === 'degraded');
  // The AIHub picked as pf names it (the built-in one is the default Cell); the rows whose projects show (the picked one first).
  const profile = builtinSelected ? 'default' : selected?.id;
  const [unfolded, setUnfolded] = useState<ReadonlySet<string>>(() => new Set(profile ? [profile] : []));
  const fold = (row: string) => setUnfolded(previous => {
    const next = new Set(previous);
    if (!next.delete(row)) next.add(row);
    return next;
  });
  const admin = adminCells(props).some(item => item.profile === profile);
  const tabs = aihubTabs.filter(item => item.id !== 'users' || admin);
  const tab = merged && (merged.tab === 'projects' || tabs.some(item => item.id === merged.tab)) ? merged.tab : 'cells';
  async function createProject(cell: { profile: string; builtin?: boolean }, draft: { name: string; description: string }) {
    await writeProject({ action: 'create', profile: cell.profile, name: draft.name,
      ...(draft.description ? { description: draft.description } : {}) });
    await merged?.projects.loadList(true);
    if (merged) navigate('projects', { cell: merged.target.cell ?? (cell.builtin ? builtinRowId : cell.profile), project: draft.name });
  }
  /** A row of the list picked: its AIHub on the tab shown (用户 only where the key is an admin's), no project picked. */
  const pick = (row: string) => {
    select(row);
    setAdded(undefined);
    level.open();
    merged?.selectProject(undefined);
  };
  /** A project under an AIHub's row: that AIHub, its 项目 tab, the project. */
  const pickProject = (row: string, name: string) => {
    select(row);
    merged?.selectProject(name);
    navigate('projects');
  };
  /** An AIHub's projects folded under its row (a desktop's AIHub page). */
  const folded = (row: string, rowProfile: string, label: string, children: ReactNode) => {
    if (!merged) return children;
    const open = unfolded.has(rowProfile);
    const projectCell = merged.projects.list.data?.cells.find(item => item.profile === rowProfile);
    const rows = projectCell?.projects ?? [];
    return <div key={row} className="pf-aihub-tree-item">
      <div className="pf-aihub-tree-head">
        <button type="button" className="pf-aihub-tree-fold" aria-expanded={open} aria-label={`${label} 的项目`}
          onClick={() => fold(rowProfile)}><Icon name="chevron" /></button>
        {children}
      </div>
      {open && <div className="pf-aihub-tree-projects" role="group" aria-label={`${label} 的项目`}>
        {rows.map(item => <button key={item.name} type="button" className="pf-settings-list-row" data-status={item.status}
          aria-pressed={profile === rowProfile && merged.project === item.name && tab === 'projects'} onClick={() => pickProject(row, item.name)}>
          <span className="pf-settings-grow">{item.name}{item.status === 'deactivated' && '（已停用）'}<small>{projectMeta(item, projectCell)}</small></span>
        </button>)}
        {projectCell && !rows.length && <p className="pf-settings-muted">{projectCell.issue?.error ?? '暂无项目'}</p>}
        {!projectCell && merged.projects.list.loading && <p className="pf-settings-muted">正在读取项目…</p>}
      </div>}
    </div>;
  };
  // Adding an AIHub is a desktop's: a phone lists, checks and re-keys them only.
  const phone = usePhone();
  const cellAdd = (open?: boolean) => phone ? null : <CellAdd blocked={blocked} onAdd={onAddCell} onRefresh={onRefreshSettings} open={open}
    onOpen={() => setAdded(undefined)} onClose={() => { setAdding(false); setMenu?.(undefined); }}
    onAdded={profile => { setAdding(false); select(profile); setAdded(profile); setMenu?.(undefined);
      selectPage?.('cells', { cell: profile, project: undefined });
      requestAnimationFrame(() => document.querySelector<HTMLElement>('.pf-menu-add[data-settings-page="cells"]')?.focus()); }} />;
  const head = <>
    <PageHead title={merged ? 'AIHub' : '连接'}
      actions={connected && onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={read?.loading} onClick={() => {
        void onRefreshSettings();
        void merged?.projects.loadList();
        setRevision(value => value + 1);
      }}>刷新</Button>} />
    {!connected && <p className="pf-settings-muted" role="status">未连接主机</p>}
  </>;
  if (empty) return <PageBody>
    {head}
    <AihubEmpty connected={connected} addBlocked={reason} onAdd={phone ? undefined : () => setAdding(true)} />
    {(adding || menu === 'add-cell') && <span key={adding ? 'adding' : 'menu'}>{cellAdd(true)}</span>}
  </PageBody>;
  return <PageBody>
    {!level.detail && head}
    {!phone && reason && <p className="pf-settings-muted" role="note">{reason}</p>}
    {!level.detail && added && <p className="pf-settings-muted" role="status">已添加 AIHub {added}。</p>}
    <div className={phone ? 'pf-settings-split' : undefined}>
      {phone && <div hidden={level.detail}>
        <nav className="pf-settings-cell-list" aria-label="AIHub 列表">
          {builtinShown && folded(builtinRowId, 'default', builtinName, <BuiltinRow state={builtinState}
            current={builtinSelected && (!merged?.project || !unfolded.has('default'))}
            projects={builtinMappings && new Set([...builtinMappings.values()].flat()).size} onSelect={() => pick(builtinRowId)} />)}
          {listed.map(cell => {
            const current = selected?.id === cell.id;
            // A picked project is the selected row; its AIHub shows selected only when that project's group is folded away.
            const pressed = current && (!merged?.project || !unfolded.has(cell.id));
            const mappings = cellMappings(props.workspaces, cell.id);
            const projects = mappings && new Set([...mappings.values()].flat()).size;
            const meta = [cell.server, projects === undefined ? undefined : `${projects} 个项目`,
              cell.state && cell.state !== 'serving' ? states[cell.state] ?? cell.state : undefined].filter(Boolean).join(' · ');
            return folded(cell.id, cell.id, cellTitle(cell), <button type="button" key={cell.id} className="pf-settings-list-row" aria-pressed={pressed}
              onClick={() => pick(cell.id)}>
              <span className="pf-settings-tile" data-tone="neutral"><Icon name="folder" /></span>
              <span className="pf-settings-grow">{cell.name}{meta && <small>{meta}</small>}</span>
              {pressed && <Icon name="check" />}
            </button>);
          })}
          {cells && !listed.length && !builtinShown && <Empty>暂无 AIHub</Empty>}
        </nav>
        {cellAdd()}
      </div>}
      <section className="pf-settings-detail" aria-label="AIHub 详情" hidden={level.list}>
        {menu === 'add-cell' ? <><PageHead title="添加 AIHub" />
          {cellAdd(true)}</>
        : <>
        {merged && profile && !merged.project && tabs.length > 1 && <PageTabs label="AIHub 页签" tabs={tabs} value={tab} onChange={next => navigate(next)} />}
        {merged && profile && tab === 'projects' ? <ProjectsView props={props} navigate={navigate} projects={merged.projects}
          pane={{ profile, project: merged.project, onSelect: name => merged.selectProject(name), revision, section: merged.target.section,
            workflow: merged.target.workflow }} />
        : merged && profile && tab === 'users' ? <SettingsUsers props={props} target={merged.target} only={profile} />
        : builtinSelected
        ? <BuiltinDetails state={builtinState} projects={builtinMappings && new Set([...builtinMappings.values()].flat()).size}
          config={defaultCell?.identity === 'builtin' && <CellConfig cell={defaultCell}
            readOnly={builtinWritable ? undefined : readOnlyReason(connected, defaultCell)}
            onSave={builtinWritable ? onSetCellLimit : undefined} host={props} />} />
        : selected && <CellDetails key={selected.id} cell={selected} index={props.workspaces} navigate={navigate} admin={admin}
          readOnly={writable ? undefined : readOnlyReason(connected, selected)}
          onSave={writable ? onSetCellLimit : undefined} host={props}
          rotate={connected && selected.state !== 'invalid' ? { run: props.onRotateCellKey } : undefined}
          move={connected && !phone && selected.id !== 'default' && selected.state !== 'invalid' && selected.state !== 'removed'
            ? { run: props.onSetCellServer } : undefined}
          remove={connected && selected.id !== 'default' && selected.state !== 'removed' ? {
            run: props.onRemoveCell, onRemoved: () => { select(undefined); level.close(); selectPage?.('cells', { cell: undefined, project: undefined }); },
          } : undefined}
          versionSection={versionSection} butler={butler} />}
        {merged && profile && tab === 'cells' && (() => {
          const projectCell = merged.projects.list.data?.cells.find(item => item.profile === profile);
          return projectCell ? <HubProjects cell={projectCell} navigate={navigate} onCreate={draft => createProject(projectCell, draft)} /> : null;
        })()}
        {hubSection && profile && (!merged || tab === 'cells') && hubSection({ profile, writable: builtinSelected ? builtinWritable : writable })}
        {connected && profile && (!merged || tab === 'cells') && <HubManagement key={`machines:${profile}`} profile={profile} />}
        </>}
      </section>
    </div>
  </PageBody>;
}

/** An AIHub's title over its details (and a phone's head a level deeper). */
const cellTitle = (cell: SettingsCell) => `AIHub ${cell.id}`;

/** Why a Cell's settings are read only here (C9): said where they show. */
function readOnlyReason(connected: boolean, cell: SettingsCell) {
  if (!connected) return '未连接主机，暂不能修改。';
  return `此 AIHub ${cell.state ? states[cell.state] ?? cell.state : '状态未知'}，暂不能修改。`;
}

type CellDraft = { id: string; server: string; apiKey: string };
const blankCell: CellDraft = { id: '', server: '', apiKey: '' };

/**
 * A refusal keeps the draft and offers to read the list again, to check what
 * landed. `open`: opened by the page (the empty state's 「添加外部 AIHub」); `onClose` once it closes again.
 */
function CellAdd({ blocked, onAdd, onRefresh, onOpen, onAdded, open, onClose }: {
  blocked?: string;
  onAdd: SettingsViewProps['onAddCell'];
  onRefresh: SettingsViewProps['onRefreshSettings'];
  onOpen: () => void;
  onAdded: (id: string) => void;
  open?: boolean;
  onClose?: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return <InlineAdd label="添加 AIHub" disabled={Boolean(blocked)} values={blankCell} open={open}
    onOpenChange={next => { setFailed(false); if (next) onOpen(); else onClose?.(); }}
    onSave={async ({ id, server, apiKey }) => {
      if (blocked || !onAdd) throw new Error(blocked ?? '当前连接不支持添加 AIHub。');
      setFailed(false);
      try { await onAdd({ id, server, apiKey }); }
      catch (failure) { setFailed(true); throw failure; }
      onAdded(id);
    }}>
    <CellAddFields />
    {failed && onRefresh && <Button icon={<Icon name="refresh" />} onClick={() => void onRefresh()}>刷新并核对</Button>}
  </InlineAdd>;
}

function CellAddFields() {
  const { draft } = useInlineGroup<CellDraft>();
  return <>
    <GroupField name="id" label="AIHub ID" placeholder="例如 team-dev" mono validate={id =>
      !hubNamePattern.test(id) || id === 'default'
        ? '小写字母、数字或 -，最多 32 位，不能用 default。' : undefined} />
    <GroupField name="server" label="AIHub 地址" placeholder="https://hub.example.com" inputMode="url" mono
      description={draft.server.trim().toLowerCase().startsWith('http://') ? 'HTTP 连接不加密。' : undefined}
      validate={server => validAIHubAddress(server) ? undefined : '请输入 AIHub 的 HTTP(S) 根地址，不含路径、参数或凭据。'} />
    <GroupSecret name="apiKey" label="AIHub 密钥" configured={false} placeholder="" validate={apiKey =>
      apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)
        ? '密钥须为 1–512 个字符，仅含字母、数字和 _ . ~ + / = -。' : undefined} />
  </>;
}

function validAIHubAddress(value: string) {
  if (value.length > 512 || /\s/.test(value)) return false;
  const match = /^https?:\/\/(\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::[1-9]\d{0,4})?\/?$/i.exec(value);
  if (!match) return false;
  const host = match[1].toLowerCase();
  try {
    const url = new URL(value);
    if (host.startsWith('[')) return true; // URL validates IPv6 and its port.
    return url.hostname === host && host.length <= 253 &&
      host.split('.').every(label => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
  } catch { return false; }
}

const executionReasons: Record<NonNullable<SettingsCell['executionDisabledReason']>, string> = {
  'no-workspace': '没有映射工作空间',
  'engine-down': '执行引擎未运行',
};

/** 「工单执行」: whether pf lets the Cell run work items, and why not when the host knows (settings-service.ts). */
function executionText(cell: SettingsCell) {
  if (cell.executionDisabled === undefined) return '未知';
  if (!cell.executionDisabled) return '正常';
  return cell.executionDisabledReason ? `已禁用：${executionReasons[cell.executionDisabledReason]}` : '已禁用';
}

/**
 * How a closed execution plane opens, under 「工单执行」. A workspace mapped to one of the Cell's projects opens it at once
 * (pf reload): 「去工作空间映射 ›」 goes there (S11).
 */
function executionHelp(cell: SettingsCell): string | undefined {
  if (!cell.executionDisabled) return;
}

function CellDetails({ cell, index, navigate, admin, readOnly, onSave, host, rotate, move, remove, versionSection, butler }: {
  cell: SettingsCell; index?: WorkspaceIndex; navigate: Navigate;
  /** Its key is an admin's: in the Mac app, 「版本与升级」 shows (AihubUpgrade.tsx). */
  admin: boolean;
  /** Why its settings cannot be changed now; undefined while they can. */
  readOnly?: string;
  onSave: SettingsViewProps['onSetCellLimit']; host: SettingsViewProps;
  /** Present for a connected workstation's valid Cell; run is missing while settings reload. */
  rotate?: { run: SettingsViewProps['onRotateCellKey'] };
  /** Present for a connected workstation's named, valid Cell on a wide screen (a phone only reads the address). */
  move?: { run: SettingsViewProps['onSetCellServer'] };
  /** Present for a connected workstation's Cell other than default that is not removed yet; run is missing while settings reload. */
  remove?: { run: SettingsViewProps['onRemoveCell']; onRemoved: () => void };
} & Pick<PolyforgeExtras, 'versionSection' | 'butler'>) {
  // A phone offers no way to 工作空间, a page it does not list.
  const phone = usePhone();
  const mappings = cellMappings(index, cell.id);
  const projectCount = mappings ? new Set([...mappings.values()].flat()).size : undefined;
  // pf's directories for this Cell and the ones the workspace index maps to it, once each.
  const paths = cell.workspaces || mappings ? [...new Set([...cell.workspaces ?? [], ...mappings?.keys() ?? []])] : undefined;
  const name = cellTitle(cell);
  return <>
    <PageHead object title={name} badge={{ label: <>{cell.state ? states[cell.state] ?? cell.state : '状态未知'}{cell.draining && ' · 等待排空'}</>,
      tone: cell.state ? stateTones[cell.state] : undefined }} description={cell.description} />
    <SettingsSection title="连接">
      {move ? <MoveServer cell={cell} run={move.run} /> : <SettingRow label="AIHub 地址"><code className="pf-set-mono">{cell.server ?? '未提供'}</code></SettingRow>}
      <SettingRow label="机器 ID"><code className="pf-set-mono">{cell.machineId ?? '未知'}</code></SettingRow>
      <SettingRow label="最近心跳"><span className="pf-set-value">{cell.heartbeat === 'ok' ? '正常' : cell.heartbeat === 'error' ? '异常' : '未知'}</span></SettingRow>
      <SettingRow label="项目数"><span className="pf-set-value">{projectCount === undefined ? '未知' : `${projectCount} 个`}</span></SettingRow>
      <SettingRow label="工单执行" help={executionHelp(cell)}>
        <span className="pf-set-value">{executionText(cell)}</span>
        {!phone && cell.executionDisabled && cell.executionDisabledReason === 'no-workspace' &&
          <Button size="small" onClick={() => navigate('workspaces', { section: 'bindings' })}>去工作空间映射 ›</Button>}</SettingRow>
      <SettingRow label="有效并发上限"><span className="pf-set-value">{cell.effectiveLimit === 0 ? '沿用主机上限' : cell.effectiveLimit ?? '未知'}</span></SettingRow>
      {cell.configPath && <SettingRow label="配置文件"><code className="pf-settings-path pf-set-mono">{cell.configPath}</code></SettingRow>}
      {rotate && <RotateKey cell={cell} run={rotate.run} />}
    </SettingsSection>
    {versionSection?.({ server: cell.server, admin })}
    <CellConfig cell={cell} readOnly={readOnly} onSave={onSave} host={host} />
    {butler?.({ cell: cell.id })}
    <SettingsSection title="工作空间映射">
      {paths?.length ? paths.map(path => {
        const projects = mappings?.get(path);
        const registered = index?.workspaces.find(workspace => workspace.path === path);
        return <SettingRow key={path} label={registered?.name ?? path}>
          <span className="pf-set-value">{projects?.length ? projects.join('、') : projects ? '未配置项目' : '未知'}</span>
          {registered && !phone && <Button size="small" onClick={() => navigate('workspaces', { workspace: path, section: 'bindings' })}>编辑 ›</Button>}
        </SettingRow>;
      }) : <SettingBlock><Empty>{paths ? '暂无工作空间' : '工作空间未知'}</Empty></SettingBlock>}
    </SettingsSection>
    {remove && <RemoveCell cell={cell} run={remove.run} onRemoved={remove.onRemoved} />}
  </>;
}

/** Keep the timeout controls in place, but their values and write permission belong to the host. */
function CellConfig({ cell, readOnly, onSave, host }: {
  cell: SettingsCell; readOnly?: string;
  onSave: SettingsViewProps['onSetCellLimit']; host: SettingsViewProps;
}) {
  const limit = cell.limit;
  const saveLimit = onSave && limit !== undefined ? async (value: string) => {
    const next = Number(value);
    if (next === limit) return;
    await onSave({ id: cell.id, limit: next, expected: limit });
  } : undefined;
  const timeouts = timeoutFields.map(field => {
    const current = field.key === 'step_timeout' ? host.stepTimeout : host.stallWindow;
    const onSaveTimeout = !readOnly && host.onSetHostTimeout;
    // Empty restores pf's default; 90m and 1h30m0s are one duration, so only a different length is written.
    const save = onSaveTimeout && current !== undefined ? async (value: string) => {
      const next = value || null;
      if (sameDuration(next, current)) return;
      await onSaveTimeout({ key: field.key, value: next, expected: current });
    } : undefined;
    return { ...field, current, save };
  });
  const unreported = limit === undefined && timeouts.every(field => field.current === undefined);
  return <SettingsSection title="运行参数" className="pf-settings-cell-config" id="config">
    {(readOnly || unreported) && <SettingBlock>
      <p className="pf-settings-muted" role="note">{readOnly ?? '主机未报告这些设置。'}</p>
    </SettingBlock>}
    <SettingRow label="并发上限" help={limit === undefined ? '主机未报告此设置。' : '0 表示沿用主机上限。'}>
      <InlineField layout="bare" label="并发上限" value={limit === undefined ? '' : String(limit)} placeholder="未知" inputMode="numeric"
        onSave={saveLimit}
        validate={value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : '并发上限须为非负整数。'} />
    </SettingRow>
    {timeouts.map(({ key, label, hint, current, save }) => <SettingRow key={key} label={label}
      help={current === undefined ? '主机未报告此设置。' : `主机所有 AIHub 共用。${hint}`}>
      <InlineField layout="bare" label={label} mono
        value={current ? shortDuration(current) : ''} placeholder={current === undefined ? '未知' : '沿用默认值'}
        onSave={save} validate={value => timeoutProblem(key, value)} />
    </SettingRow>)}
  </SettingsSection>;
}

const timeoutFields = [
  { key: 'step_timeout', label: '单步超时', hint: '如 45m、1h30m；留空用默认。' },
  { key: 'stall_window', label: '停滞／空闲超时', hint: '如 10m；负值关闭，留空用默认。' },
] as const;

/** Empty is valid (pf's default); otherwise Go duration syntax, step_timeout positive and stall_window not zero. */
function timeoutProblem(key: SettingsHostTimeout['key'], value: string) {
  if (!value || (goDuration.test(value) && /[1-9]/.test(value) && !(key === 'step_timeout' && value.startsWith('-')))) return;
  return key === 'step_timeout' ? '单步超时须为正时长，例如 45m。' : '停滞／空闲超时须为非零时长，例如 10m。';
}

function sameDuration(next: string | null, current: string | null) {
  return next === current || (next !== null && current !== null && durationNs(next) !== undefined && durationNs(next) === durationNs(current));
}


function RemoveCell({ cell, run, onRemoved }: { cell: SettingsCell; run: SettingsViewProps['onRemoveCell']; onRemoved: () => void }) {
  const confirm = useConfirmAction();
  const result = `已移除 AIHub ${cell.id}，本机历史保留。`;
  return <SettingsSection title="危险操作">
    <SettingRow label="移除此连接" help="停止并删除此连接及映射，本机历史保留。">
      <Button size="small" disabled={!run} onClick={() => confirm.ask(true)}>移除 AIHub</Button>
    </SettingRow>
    {run && <ConfirmActionDialog action={confirm} title={`移除 AIHub ${cell.id}？`} confirmLabel="移除" result={result}
      onConfirm={() => run({ id: cell.id })} done={onRemoved}
      points={['停止此 AIHub，删除地址、密钥和映射。', '本机历史保留。', '有工单或任务时会被拒绝，不做更改。']} />}
  </SettingsSection>;
}

const moveText: Record<SettingsServerStatus, string> = {
  switched: '已切换到新地址。',
  pending: '已写入，AIHub 暂停接单，空闲后切换到新地址。',
  unchanged: 'AIHub 已在使用此地址。',
  saved: '已写入，主机重启后切换。',
};

/** A changed address must still identify the same AIHub and user. */
function MoveServer({ cell, run }: { cell: SettingsCell; run: SettingsViewProps['onSetCellServer'] }) {
  const [editing, setEditing] = useState(false);
  const [moved, setMoved] = useState<SettingsServerStatus>();
  const [detail, setDetail] = useState('');
  if (!editing) {
    return <>
      <SettingRow label="AIHub 地址"><code className="pf-set-mono">{cell.server ?? '未提供'}</code>
        <Button size="small" disabled={!run} onClick={() => { setMoved(undefined); setDetail(''); setEditing(true); }}>修改</Button></SettingRow>
      {moved && <SettingBlock><p className="pf-settings-muted" role="status">{moveText[moved]}</p></SettingBlock>}
    </>;
  }
  return <div className="pf-settings-move" data-settings-target="server">
    <SettingRow label="AIHub 地址" help="须是同一 AIHub、同一用户；有工单时等空闲后切换。">
      <InlineField layout="bare" label="AIHub 地址" value={cell.server ?? ''} mono inputMode="url" autoFocus placeholder="https://hub.example.com"
        validate={server => validAIHubAddress(server) ? undefined : '请输入 AIHub 的 HTTP(S) 根地址，不含路径、参数或凭据。'}
        onSave={run && (async server => {
          setDetail('');
          try {
            const status = (await run({ id: cell.id, server })).status;
            setMoved(status);
            setEditing(false);
          } catch (failure) {
            setDetail(failureDetail(failure));
            throw failure;
          }
        })} />
      <Button size="small" onClick={() => { setDetail(''); setEditing(false); }}>取消</Button>
    </SettingRow>
    {detail && <SettingBlock><details className="desktop-error-detail pf-settings-rotate-detail"><summary>详情</summary><pre>{detail}</pre></details></SettingBlock>}
  </div>;
}

const rotateText: Record<SettingsRotateStatus, string> = {
  'pending-drain': '已写入，AIHub 暂停接单，空闲后切换。',
  applied: '新密钥已生效。',
  unchanged: 'AIHub 已在使用此密钥。',
  saved: '已写入，主机重启后生效。',
  overridden: '已写入，但被服务启动参数覆盖，不会生效。',
};

/** Clear the draft as soon as the host takes the new key. */
function RotateKey({ cell, run }: { cell: SettingsCell; run: SettingsViewProps['onRotateCellKey'] }) {
  const [rotated, setRotated] = useState<SettingsRotateResult>();
  // pf's own words for a refusal, under 「详情」. InlineSecret shows only the sentence and clears it on a change, Esc, × or
  // focus leaving; the fold follows it the same way.
  const [detail, setDetail] = useState('');
  const clear = () => setDetail('');
  function leave(event: FocusEvent<HTMLDivElement>) {
    const box = event.currentTarget;
    if (!box.contains(event.relatedTarget)) setTimeout(() => { if (!box.contains(document.activeElement)) clear(); });
  }
  return <div className="pf-settings-rotate" data-settings-target="key" onChange={clear} onBlur={leave}
    onKeyDownCapture={event => { if (event.key === 'Escape') clear(); }}
    onClick={event => { if (event.target instanceof Element && event.target.closest('button')) clear(); }}>
    <SettingRow label="AIHub 密钥" help="须属同一用户；AIHub 校验后替换旧密钥。">
      <InlineSecret layout="bare" label="AIHub 密钥" configured
        validate={apiKey => apiKey && apiKey.length <= 512 && !/\s/.test(apiKey) ? undefined : '请输入新的 AIHub 密钥。'}
        onSave={run && (async apiKey => {
          setRotated(undefined);
          clear();
          try { setRotated(await run({ id: cell.id, apiKey })); }
          catch (failure) {
            setDetail(failureDetail(failure));
            throw failure;
          }
        })} />
    </SettingRow>
    {detail && <SettingBlock><details className="desktop-error-detail pf-settings-rotate-detail"><summary>详情</summary><pre>{detail}</pre></details></SettingBlock>}
    {rotated && <SettingBlock><p className="pf-settings-muted" role="status">{rotateText[rotated.status]}</p></SettingBlock>}
  </div>;
}

const goDuration = /^-?(?:(?:\d+(?:\.\d*)?|\.\d+)(?:ns|us|µs|ms|s|m|h))+$/;
const durationUnits: Record<string, number> = { ns: 1, us: 1e3, 'µs': 1e3, ms: 1e6, s: 1e9, m: 6e10, h: 3.6e12 };

/** Go time.ParseDuration's grammar in nanoseconds, as the workstation compares it (settings-service.ts durationNs). */
function durationNs(value: string) {
  if (value.length > 64 || !goDuration.test(value)) return;
  let total = 0;
  for (const [, amount, unit] of value.matchAll(/(\d+(?:\.\d*)?|\.\d+)(ns|us|µs|ms|s|m|h)/g)) total += Number(amount) * durationUnits[unit];
  return value.startsWith('-') ? -total : total;
}

/** Go's normalized form drops trailing zero units for display: 1h30m0s -> 1h30m. */
function shortDuration(value: string) {
  return value.replace(/(\d[hm])0s$/, '$1').replace(/(\dh)0m$/, '$1');
}
