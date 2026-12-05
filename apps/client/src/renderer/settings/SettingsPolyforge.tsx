import { Fragment, useState } from 'react';
import type { FocusEvent, ReactNode } from 'react';
import type { WorkspaceIndex } from '../../shared/workspaces.ts';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { useSettingsFeedback } from './feedback.tsx';
import { GroupField, GroupSecret, InlineAdd, InlineField, InlineSecret, useInlineGroup } from './inline.tsx';
import type { SettingsCell, SettingsCellTimeout, SettingsRotateResult, SettingsRotateStatus, SettingsViewProps } from './types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import { WorkspacesTab } from './SettingsWorkspaces.tsx';
import { SettingsProjects } from './SettingsProjects.tsx';
import { useHostAihub } from './aihub-client.ts';
import type { HostAihubRead } from './aihub-client.ts';
import { AihubEmpty, BuiltinDetails, BuiltinRow, builtinRowId } from './SettingsAihub.tsx';
import { AihubIntro } from './AihubIntro.tsx';

export type PolyforgeTab = 'cells' | 'projects' | 'workspaces';

export function SettingsPolyforge({ props, tab, selectTab, focusWorkspace }: {
  props: SettingsViewProps;
  tab: PolyforgeTab;
  selectTab: (tab: PolyforgeTab) => void;
  /** The workspace the 工作空间 tab opens on. */
  focusWorkspace?: string;
}) {
  // Both selections outlive a tab switch.
  const [cell, selectCell] = useState<string>();
  const [workspace, selectWorkspace] = useState(focusWorkspace);
  // The built-in AIHub, read once for the three tabs that show it; once a start or stop settles, the Cells and the
  // workspace bindings are read again (the default Cell's state follows the hub).
  const aihub = useHostAihub(Boolean(props.workstation?.connected), () => {
    void props.onRefreshSettings?.();
    props.onRefreshWorkspaces?.();
  });
  return <>
    {/* The host's sentence while its pf engine does not run (F2): once, above the tabs, so every tab has it. */}
    {props.issues?.engine && <p className="pf-settings-error" role="alert">{props.issues.engine}</p>}
    <nav className="pf-settings-segments pf-settings-poly-tabs" aria-label="Polyforge 配置">
      <button type="button" aria-pressed={tab === 'cells'} onClick={() => selectTab('cells')}><Icon name="grid" /> AIHub</button>
      <button type="button" aria-pressed={tab === 'projects'} onClick={() => selectTab('projects')}><Icon name="person" /> 项目</button>
      <button type="button" aria-pressed={tab === 'workspaces'} onClick={() => selectTab('workspaces')}><Icon name="folder" /> 工作空间</button>
    </nav>
    {/* The built-in AIHub's first use (§7.5): on every tab, read again on each tab switch. */}
    <AihubIntro revision={tab} hub={aihub.data} index={props.workspaces} connected={Boolean(props.workstation?.connected)}
      local={Boolean(props.workstation?.local)} onLoadProjects={props.onLoadProjects}
      onNext={tab === 'workspaces' ? undefined : () => selectTab('workspaces')} />
    {tab === 'projects' ? <SettingsProjects props={props} aihub={aihub} /> : tab === 'workspaces'
      ? <WorkspacesTab props={props} selected={workspace} onSelect={selectWorkspace} aihub={aihub.data} />
      : <Cells props={props} id={cell} select={selectCell} aihub={aihub} />}
  </>;
}

const states: Record<string, string> = { serving: '运行中', degraded: '降级', invalid: '配置无效', removed: '已移除', pending: '待应用' };
// The design's status pills: running is blue, a Cell that needs the owner is amber, a broken one red.
const stateTones: Record<string, string> = { serving: 'blue', degraded: 'amber', pending: 'amber', invalid: 'red' };

/** Each Cell's projects per mapped directory, from the workspace index; undefined while that Cell's pf mappings are unknown. */
function cellMappings(index: WorkspaceIndex | undefined, profile: string) {
  const ref = index?.cells.find(cell => cell.profile === profile);
  if (!index || index.unavailable || !ref || ref.unreadable) return;
  const rows = [...index.workspaces.flatMap(({ path, bindings }) => bindings.map(binding => ({ path, ...binding }))), ...index.unregistered];
  return new Map(rows.filter(row => row.profile === profile).map(row => [row.path, row.projects] as const));
}

function Cells({ props, id, select, aihub }: { props: SettingsViewProps; id?: string; select: (id?: string) => void; aihub: HostAihubRead }) {
  const [added, setAdded] = useState(false);
  const [removed, setRemoved] = useState<string>();
  const [adding, setAdding] = useState(false);
  const { cells, onAddCell, onRefreshSettings, onSetCellLimit, workstation } = props;
  const read = props.polyforgeSettingsRead;
  const blocked = !workstation?.connected ? '未连接主机' :
    read?.loading ? '正在读取 AIHub…' :
    read?.status === 401 ? read.error ?? '主机登录已失效，请重新登录。' :
    read?.status === 403 ? '当前账号无权读取或添加 AIHub。' :
    read?.error ? '无法读取 AIHub 配置，请重试。' :
    props.canAddCells === false ? (props.issues?.cellAdd ?? '主机未开放添加 AIHub。') :
    props.canAddCells !== true || !onAddCell ? '当前连接不支持添加 AIHub。' : undefined;
  const readDetail = workstation?.connected && !read?.loading && read?.status !== 401 && read?.status !== 403 ? read?.error : undefined;
  // The built-in AIHub takes the default Cell's place (it is pf's default Cell); pf's unset placeholder is never shown.
  const hub = aihub.data;
  const defaultCell = cells?.find(cell => cell.id === 'default');
  const builtinShown = Boolean(hub?.supported || defaultCell?.identity === 'builtin');
  const listed = cells?.filter(cell => !(cell.id === 'default' && cell.identity)) ?? [];
  const builtinSelected = builtinShown && (id === builtinRowId || !listed.some(cell => cell.id === id));
  const selected = builtinSelected ? undefined : listed.find(cell => cell.id === id) ?? listed[0];
  const writable = workstation?.connected && (selected?.state === 'serving' || selected?.state === 'degraded');
  // §7.2: no other AIHub and the built-in one never started (or not on this host).
  const empty = Boolean(workstation?.connected && cells && !read?.loading && !read?.error && !listed.length &&
    defaultCell?.identity !== 'builtin' && !aihub.loading && (!hub || !hub.supported || (hub.state === 'disabled' && !hub.pending)));
  const builtinMappings = cellMappings(props.workspaces, 'default');
  const builtinWritable = workstation?.connected && defaultCell?.identity === 'builtin' &&
    (defaultCell.state === 'serving' || defaultCell.state === 'degraded');
  const cellAdd = (open?: boolean) => <CellAdd blocked={blocked} onAdd={onAddCell} onRefresh={onRefreshSettings} open={open}
    onOpen={() => { setAdded(false); setRemoved(undefined); }} onClose={() => setAdding(false)}
    onAdded={profile => { setAdding(false); select(profile); setAdded(true); }} />;
  return <>
    <PageHead title="AIHub" description="主机已连接的 AIHub 及其生效配置。" />
    {blocked && <div className="pf-settings-read-state">
      {readDetail ? <ErrorDetail className="pf-settings-error" detail={readDetail}>{blocked}</ErrorDetail>
        : <p className={read?.error ? 'pf-settings-error' : 'pf-settings-muted'} role={read?.error ? 'alert' : 'status'}>{blocked}</p>}
      {workstation?.connected && !read?.loading && onRefreshSettings && read?.status !== 401 &&
        <Button onClick={() => void onRefreshSettings()}>{read?.error ? '重试' : '刷新 AIHub 列表'}</Button>}
    </div>}
    {props.issues?.cells && <p className="pf-settings-muted">{props.issues.cells}</p>}
    <FailureReason failure={props.failures?.cells} />
    {props.issues?.skill && <p className="pf-settings-muted" role="note">{props.issues.skill}</p>}
    {added && <p className="pf-settings-muted" role="status">已添加 AIHub。</p>}
    {removed && <p className="pf-settings-muted" role="status">已移除 AIHub {removed}，历史记录保留在此主机。</p>}
    {empty ? <>
      <AihubEmpty read={aihub} connected={Boolean(workstation?.connected)} addBlocked={blocked} onAdd={() => setAdding(true)} />
      {adding && cellAdd(true)}
    </> : <div className="pf-settings-split pf-settings-workflows">
      <div>
        <SectionHead title="AIHub 列表" />
        <nav className="pf-settings-cell-list" aria-label="AIHub 列表">
          {builtinShown && <BuiltinRow hub={hub} current={builtinSelected}
            projects={builtinMappings && new Set([...builtinMappings.values()].flat()).size}
            onSelect={() => { select(builtinRowId); setAdded(false); setRemoved(undefined); }} />}
          {listed.map(cell => {
            const current = selected?.id === cell.id;
            const mappings = cellMappings(props.workspaces, cell.id);
            const projects = mappings && new Set([...mappings.values()].flat()).size;
            const meta = [cell.server, projects === undefined ? undefined : `${projects} 个项目`,
              cell.state && cell.state !== 'serving' ? states[cell.state] ?? cell.state : undefined].filter(Boolean).join(' · ');
            return <button type="button" key={cell.id} className="pf-settings-list-row" aria-pressed={current}
              onClick={() => { select(cell.id); setAdded(false); setRemoved(undefined); }}>
              <span className="pf-settings-tile" data-tone="neutral"><Icon name="folder" /></span>
              <span className="pf-settings-grow">{cell.id === 'default' ? 'default（默认 AIHub）' : cell.name}{meta && <small>{meta}</small>}</span>
              {current && <Icon name="check" />}
            </button>;
          })}
          {cells && !listed.length && !builtinShown && !aihub.loading && <Empty>暂无 AIHub</Empty>}
        </nav>
        {cellAdd()}
      </div>
      <section className="pf-settings-detail" aria-label="AIHub 详情">{builtinSelected
        ? <BuiltinDetails read={aihub} connected={Boolean(workstation?.connected)} local={Boolean(workstation?.local)}
          config={defaultCell?.identity === 'builtin' && <CellConfig cell={defaultCell}
            onSave={builtinWritable ? onSetCellLimit : undefined} onSaveTimeout={builtinWritable ? props.onSetCellTimeout : undefined} />} />
        : selected && <CellDetails key={selected.id} cell={selected}
        mappings={cellMappings(props.workspaces, selected.id)}
        onSave={writable ? onSetCellLimit : undefined} onSaveTimeout={writable ? props.onSetCellTimeout : undefined}
        rotate={workstation?.connected && selected.state !== 'invalid' ? { run: props.onRotateCellKey } : undefined}
        remove={workstation?.connected && selected.id !== 'default' && selected.state !== 'removed' ? {
          run: props.onRemoveCell, onRemoved: removedId => { select(undefined); setAdded(false); setRemoved(removedId); },
        } : undefined} />}</section>
    </div>}
  </>;
}

type CellDraft = { id: string; server: string; apiKey: string };
const blankCell: CellDraft = { id: '', server: '', apiKey: '' };

/**
 * 「＋ 添加 AIHub」 under the list: pf cell add. A refusal keeps the draft and offers a list refresh to check what landed.
 * `open`: opened by the page (the empty state's 「添加外部 AIHub」); `onClose` once it closes again.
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
    {failed && onRefresh && <Button icon={<Icon name="refresh" />} onClick={() => void onRefresh()}>刷新 AIHub 列表</Button>}
  </InlineAdd>;
}

function CellAddFields() {
  const { draft } = useInlineGroup<CellDraft>();
  return <>
    <GroupField name="id" label="AIHub ID" placeholder="例如 team-dev" mono validate={id =>
      !/^[a-z0-9][a-z0-9-]{0,31}$/.test(id) || id === 'default'
        ? 'AIHub ID 只能含小写字母、数字和连字符，以字母或数字开头，最多 32 位，不能是 default。' : undefined} />
    <GroupField name="server" label="AIHub 地址" placeholder="https://hub.example.com" inputMode="url" mono
      description={draft.server.trim().toLowerCase().startsWith('http://') ? 'HTTP 连接不加密。' : undefined}
      validate={server => validAIHubAddress(server) ? undefined : '请输入 AIHub 的 HTTP(S) 根地址，不含路径、参数或凭据。'} />
    <GroupSecret name="apiKey" label="AIHub 密钥 / 密码" configured={false} placeholder="" validate={apiKey =>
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
  'no-model-source': '未声明模型凭据来源',
  'model-source-unusable': '声明的模型凭据来源不可用',
  'engine-down': 'pf 执行引擎未运行',
};

/** 「工单执行」: whether pf lets the Cell run work items, and why not when the host knows (settings-service.ts). */
function executionText(cell: SettingsCell) {
  if (cell.executionDisabled === undefined) return '未知';
  if (!cell.executionDisabled) return '正常';
  return cell.executionDisabledReason ? `已禁用：${executionReasons[cell.executionDisabledReason]}` : '已禁用';
}

/**
 * How to open a closed execution plane. A workspace mapped to one of the Cell's projects opens it at once (pf reload); a
 * model source is read only when the Host starts, so declaring the shared one needs a restart.
 */
function ExecutionFix({ cell }: { cell: SettingsCell }) {
  if (cell.executionDisabledReason === 'no-workspace') {
    return <p className="pf-settings-note" role="note">在侧栏工作空间的「⋯ → 配置项目」里选这个 AIHub 的项目，映射后即可执行工单，不用重启主机。</p>;
  }
  if (!cell.executionDisabledReason) return null;
  if (cell.executionDisabledReason === 'engine-down') {
    return <p className="pf-settings-note" role="note">按页面顶部的原因修正配置（例如在工作空间里解除指向已不存在目录的映射），pf 执行引擎会自动重新启动，不用重启主机。</p>;
  }
  return <p className="pf-settings-note" role="note">在主机终端执行 <code>pf --profile {cell.id} config set model.source shared-default</code>，然后重启主机（Mac 本机：退出应用再打开；Linux：重启主机容器），这个 AIHub 就能执行工单。</p>;
}

function CellDetails({ cell, mappings, onSave, onSaveTimeout, rotate, remove }: {
  cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit']; onSaveTimeout: SettingsViewProps['onSetCellTimeout'];
  /** The Cell's projects per directory; undefined while unknown. */
  mappings?: ReadonlyMap<string, readonly string[]>;
  /** Present for a connected workstation's valid Cell; run is missing while settings reload. */
  rotate?: { run: SettingsViewProps['onRotateCellKey'] };
  /** Present for a connected workstation's Cell other than default that is not removed yet; run is missing while settings reload. */
  remove?: { run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void };
}) {
  // pf's directories for this Cell and the ones the workspace index maps to it, once each.
  const paths = cell.workspaces || mappings ? [...new Set([...cell.workspaces ?? [], ...mappings?.keys() ?? []])] : undefined;
  return <>
    <SectionHead title="AIHub 详情" actions={<span className="pf-settings-badge" data-tone={cell.state && stateTones[cell.state]}>
      {cell.state ? states[cell.state] ?? cell.state : '状态未知'}{cell.draining && ' · 等待排空'}</span>} />
    {cell.description && <p className="pf-settings-muted">{cell.description}</p>}
    <dl className="pf-settings-info">
      <dt>AIHub ID</dt><dd><code>{cell.id}</code></dd>
      <dt>AIHub 地址</dt><dd><code>{cell.server ?? '未提供'}</code></dd>
      <dt>机器 ID</dt><dd><code>{cell.machineId ?? '未知'}</code></dd>
      <dt>最近心跳</dt><dd>{cell.heartbeat === 'ok' ? '正常' : cell.heartbeat === 'error' ? '异常' : '未知'}</dd>
      <dt>工单</dt><dd>{cell.running ?? '未知'} 运行 · {cell.pending ?? '未知'} 排队</dd>
      <dt>工单执行</dt><dd>{executionText(cell)}</dd>
      <dt>有效并发上限</dt><dd>{cell.effectiveLimit === 0 ? '沿用主机上限' : cell.effectiveLimit ?? '未知'}</dd>
    </dl>
    {cell.executionDisabled && <ExecutionFix cell={cell} />}
    <CellConfig cell={cell} onSave={onSave} onSaveTimeout={onSaveTimeout} rotate={rotate && <RotateToken cell={cell} run={rotate.run} />} />
    <section className="pf-settings-group" aria-label="工作空间映射">
      <SectionHead title="工作空间映射" />
      {paths?.length ? <dl className="pf-settings-info">{paths.map(path => {
        const projects = mappings?.get(path);
        return <Fragment key={path}>
          <dt>工作空间</dt><dd><code>{path}</code></dd>
          <dt>项目</dt><dd>{projects?.length ? <ul className="pf-settings-cell-projects">{projects.map(name => <li key={name}><code>{name}</code></li>)}</ul>
            : projects ? '未配置项目' : '未知'}</dd>
        </Fragment>;
      })}</dl> : <Empty>{paths ? '暂无工作空间' : '工作空间未知'}</Empty>}
    </section>
    {cell.configPath && <details className="pf-settings-config"><summary>查看配置位置</summary><code>{cell.configPath}</code></details>}
    {remove && <RemoveCell cell={cell} run={remove.run} onRemoved={remove.onRemoved} />}
  </>;
}

/**
 * 「AIHub 配置」: a Cell's concurrency limit and timeouts, edited in place; `rotate` its token field (none for the
 * built-in AIHub, whose key is the host's own).
 */
function CellConfig({ cell, onSave, onSaveTimeout, rotate }: {
  cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit']; onSaveTimeout: SettingsViewProps['onSetCellTimeout']; rotate?: ReactNode;
}) {
  const { notify } = useSettingsFeedback();
  const limit = cell.limit;
  const saveLimit = onSave && limit !== undefined ? async (value: string) => {
    const next = Number(value);
    if (next === limit) return;
    await onSave({ id: cell.id, limit: next, expected: limit });
    notify('AIHub 并发上限已保存');
  } : undefined;
  const timeouts = timeoutFields.map(field => {
    const current = field.key === 'step_timeout' ? cell.stepTimeout : cell.stallWindow;
    // Empty restores pf's default; 90m and 1h30m0s are one duration, so only a different length is written.
    const save = onSaveTimeout && current !== undefined ? async (value: string) => {
      const next = value || null;
      if (sameDuration(next, current)) return;
      await onSaveTimeout({ id: cell.id, key: field.key, value: next, expected: current });
      notify(`${field.label}已保存`);
    } : undefined;
    return { ...field, current, save };
  });
  const editable = Boolean(saveLimit) || timeouts.some(field => field.save);
  return <section className="pf-settings-group pf-settings-cell-config" aria-label="AIHub 配置">
    <SectionHead title="AIHub 配置" />
    <InlineField label="AIHub 并发上限" value={limit === undefined ? '' : String(limit)} placeholder="未知" inputMode="numeric"
      description={limit === undefined ? '主机未报告此设置。' : '0 表示沿用主机上限。'} onSave={saveLimit}
      validate={value => /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) ? undefined : 'AIHub 并发上限须为非负整数。'} />
    {timeouts.map(({ key, label, hint, current, save }) => <InlineField key={key} label={label} mono
      value={current ? shortDuration(current) : ''} placeholder={current === undefined ? '未知' : '沿用默认值'}
      description={current === undefined ? '主机未报告此设置。' : hint} onSave={save} validate={value => timeoutProblem(key, value)} />)}
    {!editable && <p className="pf-settings-muted">此配置只读。</p>}
    {rotate}
  </section>;
}

const timeoutFields = [
  { key: 'step_timeout', label: '单步超时', hint: '单个步骤累计运行上限，如 45m、1h30m；留空用默认值。' },
  { key: 'stall_window', label: '停滞／空闲超时', hint: '无进展超过此时长判为停滞，如 10m；负值关闭，不能为 0；留空用默认值。' },
] as const;

/** Empty is valid (pf's default); otherwise Go duration syntax, step_timeout positive and stall_window not zero. */
function timeoutProblem(key: SettingsCellTimeout['key'], value: string) {
  if (!value || (goDuration.test(value) && /[1-9]/.test(value) && !(key === 'step_timeout' && value.startsWith('-')))) return;
  return key === 'step_timeout' ? '单步超时须为正时长，例如 45m。' : '停滞／空闲超时须为非零时长，例如 10m。';
}

function sameDuration(next: string | null, current: string | null) {
  return next === current || (next !== null && current !== null && durationNs(next) !== undefined && durationNs(next) === durationNs(current));
}

/** pf cell remove: the Host stops the Cell (refused while it holds work), pf deletes its file, and its state dir stays. */
function RemoveCell({ cell, run, onRemoved }: { cell: SettingsCell; run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void }) {
  const action = useSettingsAction();
  const [confirming, setConfirming] = useState(false);
  return <section className="pf-settings-group" aria-label="移除 AIHub">
    <SectionHead title="移除 AIHub" actions={<Button disabled={!run || action.pending} onClick={() => { action.clearError(); setConfirming(true); }}>
      {action.pending ? '正在移除…' : '移除 AIHub'}</Button>} />
    <p className="pf-settings-muted">停止此 AIHub 并删除它在此主机上的配置；仍有工单或任务时无法移除。</p>
    {action.error && <ErrorDetail className="pf-settings-error" detail={action.detail}>{action.error}</ErrorDetail>}
    {confirming && <ConfirmDialog title={`移除 AIHub ${cell.id}？`} confirmLabel="确认移除" danger onCancel={() => setConfirming(false)} onConfirm={() => {
      setConfirming(false);
      if (run) void action.run(async () => {
        await run({ id: cell.id });
        onRemoved(cell.id);
      });
    }} message={
      <ul className="pf-settings-remove-cell">
        <li>停止此 AIHub，删除其地址、Token 和全部工作空间映射。</li>
        <li>历史记录保留在此主机；彻底删除需运行 <code>pf cell cleanup {cell.id} --confirm {cell.id}</code>。</li>
        <li>仍有工单或任务时会被拒绝，不做任何更改。</li>
      </ul>
    } />}
  </section>;
}

const rotateText: Record<SettingsRotateStatus, string> = {
  'pending-drain': '新 Token 已写入，AIHub 暂停接单，空闲后切换。',
  applied: '新 Token 已生效。',
  unchanged: 'AIHub 已在使用此 Token。',
  saved: '新 Token 已写入，主机重启后生效。',
  overridden: '新 Token 已写入，但被 Polyforge 服务的启动参数覆盖，不会生效。',
};

/** pf cell rotate-key: the AIHub verifies the new token before pf writes it; the field empties once pf takes it. */
function RotateToken({ cell, run }: { cell: SettingsCell; run: SettingsViewProps['onRotateCellKey'] }) {
  const [rotated, setRotated] = useState<SettingsRotateResult>();
  // pf's own words for a refusal, under 「详情」. InlineSecret shows only the sentence and clears it on a change, Esc, × or
  // focus leaving; the fold follows it the same way.
  const [detail, setDetail] = useState('');
  const clear = () => setDetail('');
  function leave(event: FocusEvent<HTMLDivElement>) {
    const box = event.currentTarget;
    if (!box.contains(event.relatedTarget)) setTimeout(() => { if (!box.contains(document.activeElement)) clear(); });
  }
  return <div className="pf-settings-rotate" onChange={clear} onBlur={leave}
    onKeyDownCapture={event => { if (event.key === 'Escape') clear(); }}
    onClick={event => { if (event.target instanceof Element && event.target.closest('button')) clear(); }}>
    <InlineSecret label="AIHub Token" configured description="新 Token 须属同一用户，经 AIHub 校验后替换旧 Token。"
      validate={apiKey => apiKey && apiKey.length <= 512 && !/\s/.test(apiKey) ? undefined : '请输入新的 AIHub Token。'}
      onSave={run && (async apiKey => {
        setRotated(undefined);
        clear();
        try { setRotated(await run({ id: cell.id, apiKey })); }
        catch (failure) {
          setDetail(failureDetail(failure));
          throw failure;
        }
      })} />
    {detail && <details className="desktop-error-detail pf-settings-rotate-detail"><summary>详情</summary><pre>{detail}</pre></details>}
    {rotated && <p className="pf-settings-muted" role="status">{rotateText[rotated.status]}</p>}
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
