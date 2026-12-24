import { Fragment, useState } from 'react';
import type { FocusEvent, ReactNode } from 'react';
import { hubNamePattern } from '@polyforge/contract';
import type { WorkspaceIndex } from '@polyforge/contract';
import { FailureReason } from '@polyforge/ui/kit/components';
import { GroupField, GroupSecret, InlineField, InlineSecret, useInlineGroup } from '@polyforge/ui/kit/components';
import type {
  SettingsCell, SettingsHostTimeout, SettingsPage, SettingsRotateResult, SettingsRotateStatus, SettingsServerStatus, SettingsTarget, SettingsViewProps,
} from '../kit/settings/types.ts';
import { Button, Empty, failureDetail, Icon, ObjectPage, PageHead, TabPanel, useDetailLevel, usePageTab } from '@polyforge/ui/kit/components';
import { PageBody, SettingBlock, SettingRow, SettingsCard, SettingsSection } from '@polyforge/ui/kit/components';
import type { BadgeTone, PageNotice } from '@polyforge/ui/kit/components';
import { HubProjects, ProjectPage } from './SettingsProjects.tsx';
import type { ProjectList } from './SettingsProjects.tsx';
import { adminCells, SettingsUsers } from './SettingsUsers.tsx';
import { HubManagement, PrimaryMachine } from './HubManagement.tsx';
import { RowForm } from '../kit/settings/unfold.tsx';
import { usePhone } from '@polyforge/ui/kit/browser';
import { AihubEmpty, builtinAddress, builtinBadgeOf, BuiltinDetails, BuiltinRow, builtinRowId } from './SettingsAihub.tsx';
import { builtinName } from '../kit/aihub-label.ts';
import { ConfirmActionDialog, useConfirmAction } from '@polyforge/ui/kit/components';

type Navigate = (page: SettingsPage, target?: SettingsTarget) => void;

/** The page's cross-domain parts, injected by the composition that renders it (nav.tsx). */
export type PolyforgeExtras = {
  /** The 工作空间 page this mount hosts while it shows (ui/workspace's, cross-domain here). */
  workspacesTab?: (input: { props: SettingsViewProps; target: SettingsTarget; navigate: Navigate }) => ReactNode;
  /** 「版本与升级」 under an AIHub's details (the desktop's SSH bridge, AihubUpgrade.tsx). */
  versionSection?: (input: { server: string | undefined; admin: boolean }) => ReactNode;
  /** 「自动运行」 under a phone's AIHub details (the desktop's butler-client). */
  butler?: () => ReactNode;
  /** The AIHub's config editor section under its details (the composition's ConfigSections). */
  hubSection?: (input: { profile: string; writable: boolean }) => ReactNode;
};

type HubPageProps = {
  props: SettingsViewProps;
  /** The object shown: an AIHub (`cell`), one of its projects, a workspace. */
  target: SettingsTarget;
  navigate: Navigate;
  /** The project list read once by the settings shell. */
  projects: ProjectList;
  /** Shows another object in place (nav.tsx). */
  select: Navigate;
};

/** The AIHub, project and 工作空间 pages: one mounted part while any of them shows (nav.tsx `mount`). */
export function SettingsPolyforge({ page, workspacesTab, ...rest }: { page: SettingsPage } & HubPageProps & PolyforgeExtras) {
  const { props, target, navigate, projects, select } = rest;
  // Counts the pages' 「刷新」: the project shown is read again with the rest.
  const [revision, setRevision] = useState(0);
  const refresh = () => {
    void props.onRefreshSettings?.();
    void projects.loadList();
    setRevision(value => value + 1);
  };
  if (usePhone()) return <PhoneCells {...rest} />;
  if (page === 'workspaces') return workspacesTab?.({ props, target, navigate });
  if (target.section === 'add') return <AddHub props={props} target={target} select={select} />;
  if (page === 'projects') return <ProjectPage key={JSON.stringify([target.cell, target.project])} props={props} projects={projects}
    profile={profileOf(target.cell)} target={target} navigate={navigate} revision={revision} onRefresh={refresh} />;
  return <HubPage {...rest} revision={revision} onRefresh={refresh} />;
}

const profileOf = (cell?: string) => cell === builtinRowId ? 'default' : cell ?? '';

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
const projectCount = (mappings: ReturnType<typeof cellMappings>) => mappings && new Set([...mappings.values()].flat()).size;

/** The AIHub shown: the one named, else the built-in one, else the first. pf's unset placeholder is never shown. */
function useHub({ props, id }: { props: SettingsViewProps; id?: string }) {
  const { cells, workstation } = props;
  const connected = Boolean(workstation?.connected);
  const read = props.polyforgeSettingsRead;
  // The built-in AIHub takes the default Cell's place (it is pf's default Cell).
  const defaultCell = cells?.find(cell => cell.id === 'default');
  const builtinCell = defaultCell?.identity === 'builtin' ? defaultCell : undefined;
  const listed = cells?.filter(cell => !(cell.id === 'default' && cell.identity)) ?? [];
  const builtin = Boolean(builtinCell) && (id === builtinRowId || !listed.some(cell => cell.id === id));
  const cell = builtin ? builtinCell : listed.find(item => item.id === id) ?? listed[0];
  const profile = cell?.id;
  const serving = cell?.state === 'serving' || cell?.state === 'degraded';
  // Why 「添加 AIHub」 is off. The read's own state shows atop the page; the host's reasons show on the page.
  const reason = !connected || read?.loading || read?.error ? undefined
    : props.canAddCells === false ? props.issues?.cellAdd ?? '主机未开放添加 AIHub。'
    : props.canAddCells !== true || !props.onAddCell ? '当前连接不支持添加 AIHub。' : undefined;
  return { connected, read, builtinCell, listed, builtin, cell, profile, writable: connected && serving, reason,
    admin: adminCells(props).some(item => item.profile === profile),
    // No AIHub at all: no other one and no built-in one.
    empty: Boolean(connected && cells && !read?.loading && !read?.error && !listed.length && !builtinCell) };
}

const hubState = (cell: SettingsCell) => ({ label: <>{cell.state ? states[cell.state] ?? cell.state : '状态未知'}{cell.draining && ' · 等待排空'}</>,
  tone: cell.state ? stateTones[cell.state] : undefined });

/** An AIHub's page: its projects, its connection, its users (an admin's key only), and the rest. */
function HubPage({ props, target, navigate, projects, select, revision, onRefresh, versionSection, hubSection }: HubPageProps
  & Omit<PolyforgeExtras, 'workspacesTab' | 'butler'> & { revision: number; onRefresh: () => void }) {
  const hub = useHub({ props, id: target.cell });
  const { cell, builtin, profile, admin, connected, writable } = hub;
  const tabs = [
    { id: 'projects', label: '项目' }, { id: 'connection', label: '连接', sections: ['config', 'key'] },
    { id: 'users', label: '用户', sections: ['users'], hidden: !admin }, { id: 'advanced', label: '高级' },
  ] as const;
  const [tab, setTab] = usePageTab('hub', tabs, target);
  const refresh = connected && props.onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={hub.read?.loading} onClick={onRefresh}>刷新</Button>;
  if (!cell || !profile) return <ObjectPage title="AIHub" actions={refresh}>
    {!connected && <Empty>未连接主机</Empty>}
    {hub.empty ? <AihubEmpty connected={connected} addBlocked={hub.reason} onAdd={() => select('cells', { section: 'add' })} />
      : hub.reason && <p className="pf-settings-muted" role="note">{hub.reason}</p>}
  </ObjectPage>;
  const badge = builtin ? builtinBadgeOf(props.workspaces?.cells.find(item => item.profile === 'default')?.builtin) : hubState(cell);
  const readOnly = writable ? undefined : readOnlyReason(connected, cell);
  const at = { cell: builtin ? builtinRowId : cell.id };
  const troubles = builtin ? [] : [cell.executionDisabled && `工单不会跑：${cell.executionDisabledReason ? executionReasons[cell.executionDisabledReason] : '已禁用'}。`,
    cell.heartbeat === 'error' && '心跳异常。'].filter(Boolean);
  return <ObjectPage title={builtin ? builtinName : cell.name ?? cell.id} badge={badge} actions={refresh} tabs={tabs} tab={tab} onTab={setTab}>
    {hub.reason && <p className="pf-settings-muted" role="note">{hub.reason}</p>}
    {troubles.length > 0 && <p className="pf-settings-error pf-aihub-trouble" role="note">{troubles.join('')}</p>}
    <TabPanel id="projects">
      <HubProjects key={profile} props={props} projects={projects} profile={profile} connected={connected} navigate={navigate}
        onSelect={name => select('projects', { ...at, project: name })} />
    </TabPanel>
    <TabPanel id="connection" key={`connection:${profile}`}>
      <HubConnection props={props} cell={cell} builtin={builtin} readOnly={readOnly} connected={connected} opened={target.focus === 'key'} />
    </TabPanel>
    {/* An AIHub is asked for its users, and its machines, only while they show. */}
    <TabPanel id="users">{tab === 'users' && <SettingsUsers props={props} profile={profile} revision={revision} />}</TabPanel>
    <TabPanel id="advanced" key={`advanced:${profile}`}>
      {!builtin && versionSection?.({ server: cell.server, admin })}
      <SettingsCard>
        {connected && tab === 'advanced' && <PrimaryMachine key={revision} profile={profile} />}
        <SettingRow label="机器 ID"><code className="pf-set-mono">{cell.machineId ?? '未知'}</code></SettingRow>
        {cell.configPath && <SettingRow label="配置文件"><code className="pf-settings-path pf-set-mono">{cell.configPath}</code></SettingRow>}
        {hubSection?.({ profile, writable })}
        {!builtin && connected && cell.id !== 'default' && cell.state !== 'removed' &&
          <RemoveCell cell={cell} run={props.onRemoveCell} onRemoved={() => select('cells')} />}
      </SettingsCard>
    </TabPanel>
  </ObjectPage>;
}

/** 连接: the address, the key, whose key it is, and how many work items the AIHub runs here at once. */
function HubConnection({ props, cell, builtin, readOnly, connected, opened }: {
  props: SettingsViewProps; cell: SettingsCell; builtin: boolean; readOnly?: string; connected: boolean;
  /** 设置 was opened at the key. */
  opened: boolean;
}) {
  const access = props.usersAccess;
  const identity = access?.data?.cells.find(item => item.profile === cell.id);
  const usable = connected && cell.state !== 'invalid';
  return <SettingsCard>
    {builtin ? <SettingRow label="地址"><span className="pf-set-value">{builtinAddress}</span></SettingRow>
      : usable && cell.id !== 'default' && cell.state !== 'removed' ? <MoveServer cell={cell} run={props.onSetCellServer} />
      : <SettingRow label="地址"><code className="pf-set-mono">{cell.server ?? '未提供'}</code></SettingRow>}
    {!builtin && usable && <ChangeKey cell={cell} run={props.onRotateCellKey} opened={opened} />}
    <SettingRow label="身份" error={identity?.issue?.error ?? (access?.data ? undefined : access?.error)}>
      <span className="pf-set-value">{identity?.me?.displayName ?? (access?.loading ? '正在读取…' : '未知')}</span></SettingRow>
    <HubLimit cell={cell} onSave={readOnly ? undefined : props.onSetCellLimit} />
    {readOnly && <SettingBlock><p className="pf-settings-muted" role="note">{readOnly}</p></SettingBlock>}
  </SettingsCard>;
}

/** The AIHub's own limit; empty (the host's 0) follows the host's. */
function HubLimit({ cell, onSave }: { cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit'] }) {
  const { limit } = cell;
  return <SettingRow label="同时跑的工单">
    <InlineField layout="bare" label="同时跑的工单" value={limit ? String(limit) : ''} placeholder={limit === undefined ? '未知' : '跟随主机'} inputMode="numeric"
      onSave={onSave && limit !== undefined ? async value => {
        if (Number(value) !== limit) await onSave({ id: cell.id, limit: Number(value), expected: limit });
      } : undefined}
      validate={value => /^\d*$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : '请填整数，留空跟随主机。'} />
  </SettingRow>;
}

/** 「添加 AIHub」: its form, kept while the list is read again; cancelled, back on the AIHub shown before. */
function AddHub({ props, target, select }: Pick<HubPageProps, 'props' | 'target' | 'select'>) {
  return <ObjectPage title="添加 AIHub">
    <SettingsCard>
      <CellAdd onAdd={props.onAddCell} onRefresh={props.onRefreshSettings} onCancel={() => select('cells', { cell: target.cell })}
        onAdded={cell => select('cells', { cell })} />
    </SettingsCard>
  </ObjectPage>;
}

/** A phone's AIHub › 连接: the AIHubs, the one picked a level deeper (ui.tsx useDetailLevel). It lists, checks and re-keys them only. */
function PhoneCells({ props, target, versionSection, butler, hubSection }: Omit<HubPageProps, 'projects' | 'select' | 'navigate'> & Omit<PolyforgeExtras, 'workspacesTab'>) {
  const [id, select] = useState(target.cell);
  const { connected, read, builtinCell, listed, builtin, cell, profile, admin, writable, empty } = useHub({ props, id });
  const builtinState = props.workspaces?.cells.find(item => item.profile === 'default')?.builtin;
  const level = useDetailLevel(empty ? undefined : builtin ? builtinName : cell && cellTitle(cell));
  const pick = (row: string) => { select(row); level.open(); };
  const count = (of: string) => projectCount(cellMappings(props.workspaces, of));
  const readOnly = cell && !writable ? readOnlyReason(connected, cell) : undefined;
  const config = cell && <CellConfig cell={cell} readOnly={readOnly} onSave={writable ? props.onSetCellLimit : undefined} host={props} />;
  const head = <>
    <PageHead title="连接" actions={connected && props.onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={read?.loading}
      onClick={() => void props.onRefreshSettings?.()}>刷新</Button>} />
    {!connected && <p className="pf-settings-muted" role="status">未连接主机</p>}
  </>;
  if (empty) return <PageBody>{head}<AihubEmpty connected={connected} /></PageBody>;
  return <PageBody>
    {!level.detail && head}
    <div className="pf-settings-split">
      <div hidden={level.detail}>
        <nav className="pf-settings-cell-list" aria-label="AIHub 列表">
          {builtinCell && <BuiltinRow state={builtinState} current={builtin} projects={count('default')} onSelect={() => pick(builtinRowId)} />}
          {listed.map(row => {
            const current = !builtin && cell?.id === row.id;
            const projects = count(row.id);
            const meta = [row.server, projects === undefined ? undefined : `${projects} 个项目`,
              row.state && row.state !== 'serving' ? states[row.state] ?? row.state : undefined].filter(Boolean).join(' · ');
            return <button type="button" key={row.id} className="pf-settings-list-row" aria-pressed={current} onClick={() => pick(row.id)}>
              <span className="pf-settings-tile" data-tone="neutral"><Icon name="folder" /></span>
              <span className="pf-settings-grow">{row.name}{meta && <small>{meta}</small>}</span>
              {current && <Icon name="check" />}
            </button>;
          })}
          {props.cells && !listed.length && !builtinCell && <Empty>暂无 AIHub</Empty>}
        </nav>
      </div>
      <section className="pf-settings-detail" aria-label="AIHub 详情" hidden={level.list}>
        {builtin ? <>
          <PageHead object title={builtinName} badge={builtinBadgeOf(builtinState)} />
          <BuiltinDetails projects={count('default')} />
          {config}
        </> : cell && <Fragment key={cell.id}>
          <PageHead object title={cellTitle(cell)} badge={hubState(cell)} description={cell.description} />
          <CellConnection cell={cell} projects={count(cell.id)}
            rotate={connected && cell.state !== 'invalid' ? { run: props.onRotateCellKey } : undefined} />
          {versionSection?.({ server: cell.server, admin })}
          {config}
          {butler?.()}
          <CellMappings cell={cell} index={props.workspaces} />
          {connected && cell.id !== 'default' && cell.state !== 'removed' && <SettingsSection title="危险操作">
            <RemoveCell cell={cell} run={props.onRemoveCell} onRemoved={() => { select(undefined); level.close(); }} /></SettingsSection>}
        </Fragment>}
        {profile && hubSection?.({ profile, writable })}
        {connected && profile && <HubManagement key={`machines:${profile}`} profile={profile} />}
      </section>
    </div>
  </PageBody>;
}

/** An AIHub's title on a phone, in its head too. */
const cellTitle = (cell: SettingsCell) => `AIHub ${cell.id}`;

/** Why a Cell's settings are read only here (C9): said where they show. */
function readOnlyReason(connected: boolean, cell: SettingsCell) {
  if (!connected) return '未连接主机，暂不能修改。';
  return `此 AIHub ${cell.state ? states[cell.state] ?? cell.state : '状态未知'}，暂不能修改。`;
}

type CellDraft = { id: string; server: string; apiKey: string };
const blankCell: CellDraft = { id: '', server: '', apiKey: '' };

/** A refusal keeps the draft and offers to read the list again, to check what landed. */
function CellAdd({ onAdd, onRefresh, onAdded, onCancel }: {
  onAdd: SettingsViewProps['onAddCell'];
  onRefresh: SettingsViewProps['onRefreshSettings'];
  onAdded: (id: string) => void;
  onCancel: () => void;
}) {
  const [failed, setFailed] = useState(false);
  return <RowForm label="添加 AIHub" submit="连接" values={blankCell} onClose={left => { setFailed(false); if (!left) onCancel(); }}
    onSave={async ({ id, server, apiKey }) => {
      if (!onAdd) throw new Error('当前连接不支持添加 AIHub。');
      setFailed(false);
      try { await onAdd({ id, server, apiKey }); }
      catch (failure) { setFailed(true); throw failure; }
      onAdded(id);
    }}>
    <CellAddFields />
    {failed && onRefresh && <Button size="small" icon={<Icon name="refresh" />} onClick={() => void onRefresh()}>刷新并核对</Button>}
  </RowForm>;
}

function CellAddFields() {
  const { draft } = useInlineGroup<CellDraft>();
  return <>
    <GroupField name="id" label="名称" layout="bare" placeholder="名称，如 team-dev" validate={id =>
      !hubNamePattern.test(id) || id === 'default'
        ? '名称用小写字母、数字或 -，最多 32 位，不能用 default。' : undefined} />
    <GroupField name="server" label="地址" layout="bare" placeholder="https://…" inputMode="url"
      validate={server => validAIHubAddress(server) ? undefined : addressProblem} />
    <GroupSecret name="apiKey" label="密钥" layout="bare" configured={false} placeholder="密钥" validate={apiKey =>
      apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)
        ? '密钥须为 1–512 个字符，仅含字母、数字和 _ . ~ + / = -。' : undefined} />
    {draft.server.trim().toLowerCase().startsWith('http://') && <p className="pf-inline-error pf-settings-muted" role="note">HTTP 连接不加密。</p>}
  </>;
}

const addressProblem = '请输入 AIHub 的 HTTP(S) 根地址，不含路径、参数或凭据。';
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

/** On a phone, how the AIHub is reached and whether it answers. */
function CellConnection({ cell, projects, rotate }: {
  cell: SettingsCell; projects?: number;
  /** Present for a connected workstation's valid Cell; run is missing while settings reload. */
  rotate?: { run: SettingsViewProps['onRotateCellKey'] };
}) {
  return <SettingsSection title="连接">
    <SettingRow label="AIHub 地址"><code className="pf-set-mono">{cell.server ?? '未提供'}</code></SettingRow>
    <SettingRow label="机器 ID"><code className="pf-set-mono">{cell.machineId ?? '未知'}</code></SettingRow>
    <SettingRow label="最近心跳"><span className="pf-set-value">{cell.heartbeat === 'ok' ? '正常' : cell.heartbeat === 'error' ? '异常' : '未知'}</span></SettingRow>
    <SettingRow label="已映射项目"><span className="pf-set-value">{projects === undefined ? '未知' : `${projects} 个`}</span></SettingRow>
    <SettingRow label="工单执行"><span className="pf-set-value">{executionText(cell)}</span></SettingRow>
    <SettingRow label="有效并发上限"><span className="pf-set-value">{cell.effectiveLimit === 0 ? '沿用主机上限' : cell.effectiveLimit ?? '未知'}</span></SettingRow>
    {cell.configPath && <SettingRow label="配置文件"><code className="pf-settings-path pf-set-mono">{cell.configPath}</code></SettingRow>}
    {rotate && <RotateKey cell={cell} run={rotate.run} />}
  </SettingsSection>;
}

function CellMappings({ cell, index }: { cell: SettingsCell; index?: WorkspaceIndex }) {
  const mappings = cellMappings(index, cell.id);
  // pf's directories for this Cell and the ones the workspace index maps to it, once each.
  const paths = cell.workspaces || mappings ? [...new Set([...cell.workspaces ?? [], ...mappings?.keys() ?? []])] : undefined;
  return <SettingsSection title="工作空间映射">
    {paths?.length ? paths.map(path => {
      const projects = mappings?.get(path);
      const registered = index?.workspaces.find(workspace => workspace.path === path);
      return <SettingRow key={path} label={registered?.name ?? path}>
        <span className="pf-set-value">{projects?.length ? projects.join('、') : projects ? '未配置项目' : '未知'}</span>
      </SettingRow>;
    }) : <SettingBlock><Empty>{paths ? '暂无工作空间' : '工作空间未知'}</Empty></SettingBlock>}
  </SettingsSection>;
}

/** A phone's 运行参数; the two timeouts are the host's, which a desktop keeps under 主机. */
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
    <SettingRow label="并发上限" htmlFor="cell-limit" help={limit === undefined ? undefined : '0 表示沿用主机上限。'}>
      <InlineField layout="bare" label="并发上限" value={limit === undefined ? '' : String(limit)} placeholder="未知" inputMode="numeric"
        onSave={saveLimit}
        validate={value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : '并发上限须为非负整数。'} />
    </SettingRow>
    {!unreported && limit === undefined && <SettingBlock><p className="pf-settings-muted" role="note">主机未报告此设置。</p></SettingBlock>}
    {timeouts.map(({ key, label, hint, current, save }) => <Fragment key={key}>
      <SettingRow label={label} htmlFor={`cell-${key}`} help={current === undefined ? undefined : `主机所有 AIHub 共用。${hint}`}>
        <InlineField layout="bare" label={label} mono
          value={current ? shortDuration(current) : ''} placeholder={current === undefined ? '未知' : '沿用默认值'}
          onSave={save} validate={value => timeoutProblem(key, value)} />
      </SettingRow>
      {!unreported && current === undefined && <SettingBlock><p className="pf-settings-muted" role="note">主机未报告此设置。</p></SettingBlock>}
    </Fragment>)}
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
  const phone = usePhone();
  return <>
    <SettingRow label={phone ? '移除此连接' : '移除这个 AIHub'} controlId="cell-remove" help={phone && '停止并删除此连接及映射，本机历史保留。'}>
      <Button id="cell-remove" size="small" disabled={!run} onClick={() => confirm.ask(true)}>{phone ? '移除 AIHub' : '移除'}</Button>
    </SettingRow>
    {run && <ConfirmActionDialog action={confirm} title={`移除 AIHub ${cell.id}？`} confirmLabel="移除" result={result}
      onConfirm={() => run({ id: cell.id })} done={onRemoved}
      points={['停止此 AIHub，删除地址、密钥和映射。', '本机历史保留。', '有工单或任务时会被拒绝，不做更改。']} />}
  </>;
}

const moveText: Record<SettingsServerStatus, string> = {
  switched: '已切换到新地址。',
  pending: '已写入，AIHub 暂停接单，空闲后切换到新地址。',
  unchanged: 'AIHub 已在使用此地址。',
  saved: '已写入，主机重启后切换。',
};

/** A changed address must still identify the same AIHub and user. */
function MoveServer({ cell, run }: { cell: SettingsCell; run: SettingsViewProps['onSetCellServer'] }) {
  const [moved, setMoved] = useState<SettingsServerStatus>();
  const [detail, setDetail] = useState('');
  return <>
    <SettingRow label="地址" htmlFor="cell-server" help="只能换成同一 AIHub、同一用户的地址；有工单时等空闲后切换。">
      <InlineField layout="bare" label="地址" value={cell.server ?? ''} mono inputMode="url" placeholder="https://hub.example.com"
        validate={server => validAIHubAddress(server) ? undefined : addressProblem}
        onSave={run && (async server => {
          setMoved(undefined);
          setDetail('');
          try { setMoved((await run({ id: cell.id, server })).status); }
          catch (failure) { setDetail(failureDetail(failure)); throw failure; }
        })} />
    </SettingRow>
    {moved && <SettingBlock><p className="pf-settings-muted" role="status">{moveText[moved]}</p></SettingBlock>}
    {detail && <SettingBlock><details className="desktop-error-detail pf-settings-rotate-detail"><summary>详情</summary><pre>{detail}</pre></details></SettingBlock>}
  </>;
}

const rotateText: Record<SettingsRotateStatus, string> = {
  'pending-drain': '已写入，AIHub 暂停接单，空闲后切换。',
  applied: '新密钥已生效。',
  unchanged: 'AIHub 已在使用此密钥。',
  saved: '已写入，主机重启后生效。',
  overridden: '已写入，但被服务启动参数覆盖，不会生效。',
};

/** 「更换」 opens the new key's form in the row's place. */
function ChangeKey({ cell, run, opened }: { cell: SettingsCell; run: SettingsViewProps['onRotateCellKey']; opened: boolean }) {
  const [open, setOpen] = useState(opened);
  const [rotated, setRotated] = useState<SettingsRotateResult>();
  const [detail, setDetail] = useState('');
  return <>
    {open ? <div data-settings-target="key"><RowForm label="更换密钥" submit="更换" values={{ apiKey: '' }} onClose={() => { setDetail(''); setOpen(false); }}
      onSave={async ({ apiKey }) => {
        if (!run) throw new Error('正在读取主机设置，请稍后再试。');
        setDetail('');
        try { setRotated(await run({ id: cell.id, apiKey })); }
        catch (failure) { setDetail(failureDetail(failure)); throw failure; }
        setOpen(false);
      }}>
      <span>密钥</span>
      <GroupSecret name="apiKey" label="新密钥" layout="bare" configured={false} placeholder="新密钥，须属同一用户"
        validate={apiKey => apiKey && apiKey.length <= 512 && !/\s/.test(apiKey) ? undefined : '请输入新的 AIHub 密钥。'} />
      {detail && <details className="desktop-error-detail"><summary>详情</summary><pre>{detail}</pre></details>}
    </RowForm></div> : <SettingRow label="密钥">
      <span className="pf-set-value">••••••••</span>
      <Button size="small" disabled={!run} onClick={() => { setRotated(undefined); setOpen(true); }}>更换</Button>
    </SettingRow>}
    {rotated && <SettingBlock><p className="pf-settings-muted" role="status">{rotateText[rotated.status]}</p></SettingBlock>}
  </>;
}

/** A phone's key field. Clear the draft as soon as the host takes the new key. */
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
  return <>
    <SettingRow label="AIHub 密钥" htmlFor="cell-key" help="须属同一用户；AIHub 校验后替换旧密钥。">
      <div className="pf-settings-rotate" data-settings-target="key" onChange={clear} onBlur={leave}
        onKeyDownCapture={event => { if (event.key === 'Escape') clear(); }}
        onClick={event => { if (event.target instanceof Element && event.target.closest('button')) clear(); }}>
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
        {detail && <details className="desktop-error-detail pf-settings-rotate-detail"><summary onMouseDown={event => event.preventDefault()}>详情</summary><pre>{detail}</pre></details>}
      </div>
    </SettingRow>
    {rotated && <SettingBlock><p className="pf-settings-muted" role="status">{rotateText[rotated.status]}</p></SettingBlock>}
  </>;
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
