import { Fragment, useState } from 'react';
import type { FocusEvent, ReactNode } from 'react';
import type { WorkspaceIndex } from '../../shared/workspaces.ts';
import { ConfirmDialog, ErrorDetail } from '../ui/index.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { useSettingsFeedback } from './feedback.tsx';
import { GroupField, GroupSecret, InlineAdd, InlineField, InlineSecret, InlineSelect, useInlineGroup } from './inline.tsx';
import type { SettingsCell, SettingsCellTimeout, SettingsRotateResult, SettingsRotateStatus, SettingsValidation, SettingsViewProps } from './types.ts';
import { Button, Empty, failureDetail, Icon, PageHead, SectionHead, useSettingsAction } from './ui.tsx';
import { WorkflowGraph } from './WorkflowGraph.tsx';
import { WorkspacesTab } from './SettingsWorkspaces.tsx';
import { SettingsProjects } from './SettingsProjects.tsx';
import { useHostAihub } from './aihub-client.ts';
import type { HostAihubRead } from './aihub-client.ts';
import { AihubEmpty, BuiltinDetails, BuiltinRow, builtinRowId } from './SettingsAihub.tsx';
import { AihubIntro } from './AihubIntro.tsx';

export type PolyforgeTab = 'cells' | 'projects' | 'workspaces' | 'workflow';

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
    <nav className="pf-settings-segments pf-settings-poly-tabs" aria-label="Polyforge 配置">
      <button type="button" aria-pressed={tab === 'cells'} onClick={() => selectTab('cells')}><Icon name="grid" /> AIHub</button>
      <button type="button" aria-pressed={tab === 'projects'} onClick={() => selectTab('projects')}><Icon name="person" /> 项目</button>
      <button type="button" aria-pressed={tab === 'workspaces'} onClick={() => selectTab('workspaces')}><Icon name="folder" /> 工作空间</button>
      <button type="button" aria-pressed={tab === 'workflow'} onClick={() => selectTab('workflow')}><Icon name="flow" /> Workflow</button>
    </nav>
    {/* The built-in AIHub's first use (§7.5): on the tabs that show it, read again on each tab switch. */}
    {tab !== 'workflow' && <AihubIntro revision={tab} hub={aihub.data} index={props.workspaces} connected={Boolean(props.workstation?.connected)}
      local={Boolean(props.workstation?.local)} onLoadProjects={props.onLoadProjects}
      onNext={tab === 'workspaces' ? undefined : () => selectTab('workspaces')} />}
    {tab === 'workflow' ? <Workflow props={props} /> : tab === 'projects' ? <SettingsProjects props={props} aihub={aihub} /> : tab === 'workspaces'
      ? <WorkspacesTab props={props} selected={workspace} onSelect={selectWorkspace} aihub={aihub.data} />
      : <Cells props={props} id={cell} select={selectCell} aihub={aihub} />}
  </>;
}

function Workflow({ props }: { props: SettingsViewProps }) {
  const [id, select] = useState<string>();
  const action = useSettingsAction();
  const [validation, setValidation] = useState<SettingsValidation>();
  const { onValidateWorkflow, workstation, onRefreshSettings, onSuggestWorkflowTier } = props;
  const read = props.polyforgeSettingsRead;
  const issue = props.issues?.workflows;
  const readDetail = workstation?.connected && !read?.loading ? read?.error : undefined;
  const readMessage = !workstation?.connected ? '未连接主机' :
    read?.loading ? '正在读取工作流…' :
    read?.error ? '无法读取工作流，请重试。' :
    !props.workflows && !issue ? (onRefreshSettings ? '主机未返回工作流列表。' : '当前连接不支持读取工作流。') : undefined;
  const tierOptions = [{ value: 'default', label: 'default' }, ...(props.tiers ?? []).filter(tier => tier.id !== 'default').map(tier => ({ value: tier.id, label: tier.name }))];
  const workflows = props.workflows ?? [];
  const selected = workflows.find(item => item.id === id) ?? workflows[0];
  const groups = [
    { name: '内置', rows: workflows.filter(item => !item.workspace) },
    { name: '工作空间自定义', rows: workflows.filter(item => item.workspace) },
  ];
  function readSuggestion(key: string) {
    const value = props.workflowTiers?.[key];
    return tierOptions.some(tier => tier.value === value) ? value : undefined;
  }

  return <>
    <PageHead title="Workflow" />
    {readMessage && <div className="pf-settings-read-state">
      {readDetail ? <ErrorDetail className="pf-settings-error" detail={readDetail}>{readMessage}</ErrorDetail>
        : <p className={read?.error ? 'pf-settings-error' : 'pf-settings-muted'} role={read?.error ? 'alert' : 'status'}>{readMessage}</p>}
      {workstation?.connected && !read?.loading && onRefreshSettings && <Button onClick={() => void onRefreshSettings()}>重试</Button>}
    </div>}
    {issue && <div className="pf-settings-read-state">
      <p className="pf-settings-muted">{issue}</p>
      <FailureReason failure={props.failures?.workflows} />
      {!readMessage && workstation?.connected && onRefreshSettings && <Button onClick={() => void onRefreshSettings()}>重试</Button>}
    </div>}
    {(props.workflows || onValidateWorkflow) && <div className="pf-settings-split pf-settings-workflows">
      <nav aria-label="工作流列表">
        {props.workflows && groups.map(group => <section className="pf-settings-workflow-group" key={group.name}>
          <h3>{group.name}</h3>
          {group.rows.map(item => <button type="button" key={item.id} className="pf-settings-list-row" aria-pressed={selected?.id === item.id}
            onClick={() => select(item.id)}>
            <span className="pf-settings-grow">{item.name}<small>{item.workspace ? `${item.workspace} · 自定义` : '内置 · 只读'}</small></span>
            <small>{item.steps.length} 步</small>
          </button>)}
          {group.rows.length === 0 && <Empty>暂无工作流</Empty>}
        </section>)}
      </nav>
      <section className="pf-settings-detail" aria-label="工作流详情">
        {selected ? <>
          <PageHead title={selected.title ? `${selected.name} · ${selected.title}` : selected.name}
            description={selected.description ?? (selected.workspace ? `工作空间 ${selected.workspace}` : '内置工作流 · 只读')} />
          <h3>步骤预览</h3>
          <p className="pf-settings-muted">实线表示前进（<code>advance</code>）{selected.rewind.length ? '，虚线表示回退' : ''}。</p>
          {workstation && props.tiers && onSuggestWorkflowTier && <p className="pf-settings-muted">能力档建议仅存为界面偏好，不改主机配置。</p>}
          {selected.steps.length ? <WorkflowGraph workflow={selected} tier={step => {
            const key = JSON.stringify([selected.id, step.id]);
            return workstation && props.tiers && onSuggestWorkflowTier ? <InlineSelect layout="bare" label={`${step.id} 能力档建议`}
              value={readSuggestion(key) ?? step.tier ?? 'default'} disabled={!workstation.connected} options={tierOptions}
              onChange={value => onSuggestWorkflowTier(key, value)} />
              : step.tier && <small className="pf-settings-badge">{step.tier}</small>;
          }} /> : <Empty>暂无步骤</Empty>}
          {selected.steps.some(step => step.candidates?.length || step.effective?.length) && <details className="pf-settings-config">
            <summary>查看模型候选与生效来源</summary>
            <ul>{selected.steps.filter(step => step.candidates?.length || step.effective?.length).map(step => <li key={step.id}>
              <code>{step.id}</code>
              {step.candidates?.length ? <p>步骤声明 · {step.candidates.join(' → ')}</p> : null}
              {step.effective?.map(chain => <p key={chain.project}>{chain.project} · {chain.models.join(' → ')}（{chain.from}）</p>)}
            </li>)}</ul>
          </details>}
          <h3>回退关系 <code>rewind</code></h3>
          {selected.rewind.length ? <>
            <p className="pf-settings-muted">门禁未通过时回到目标步骤重跑。
              {selected.maxRewinds ? `自动回退最多 ${selected.maxRewinds} 次，之后询问负责人。` : ''}</p>
            <ul className="pf-settings-rewinds" aria-label="回退关系">
              {selected.rewind.map(edge => <li key={`${edge.from}-${edge.to}`}>
                <span className="pf-settings-rewind-route"><code>{edge.from}</code><span aria-hidden="true">⇢</span><span className="pf-settings-sr">回退至</span><code>{edge.to}</code></span>
                <span className="pf-settings-muted">{edge.from} 未通过时回到 {edge.to}</span>
              </li>)}
              {selected.resumeReset && <li>
                <span className="pf-settings-rewind-route"><code>resume_reset</code><span aria-hidden="true">⇢</span><span className="pf-settings-sr">回退至</span><code>{selected.resumeReset}</code></span>
                <span className="pf-settings-muted">负责人恢复后，若子工单快照有变化，从 {selected.resumeReset} 重新执行。</span>
              </li>}
            </ul>
          </> : <Empty>未配置回退，门禁失败即结束工单</Empty>}
          {selected.configPath && <details className="pf-settings-config"><summary>查看配置位置</summary><code>{selected.configPath}</code></details>}
        </> : props.workflows && <Empty>暂无工作流</Empty>}
        {(selected || onValidateWorkflow) && <div className="pf-settings-workflow-validation">
          <Button disabled={!onValidateWorkflow || action.pending || !workstation?.connected || read?.loading || Boolean(read?.error)}
            onClick={() => onValidateWorkflow && void action.run(async () => {
              setValidation(undefined);
              setValidation(await onValidateWorkflow());
            })}>{action.pending ? '正在校验…' : '校验工作流'}</Button>
          {action.error ? <p className="pf-settings-error" role="alert">{action.error}</p> :
            <p className="pf-settings-muted" role="status">{validation ? `校验${validation.ok ? '通过' : '未通过'} · 契约 v${validation.contract}` :
              onValidateWorkflow ? '尚未校验。' : '当前连接不支持校验。'}</p>}
          {validation?.lanes.filter(lane => !lane.ok).map(lane => <ul className="pf-settings-errors" key={lane.name} aria-label={`${lane.name} 校验问题`}>
            {lane.errors.map((error, index) => <li key={index}>{lane.name} · <code>{error.code}</code>{error.line ? ` · 第 ${error.line} 行` : ''}{error.path ? ` · ${error.path}` : ''}</li>)}
          </ul>)}
        </div>}
      </section>
    </div>}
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
    read?.status === 401 ? '主机登录已失效，请重新登录。' :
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
      <dt>工单执行</dt><dd>{cell.executionDisabled === undefined ? '未知' : cell.executionDisabled ? '已禁用' : '正常'}</dd>
      <dt>有效并发上限</dt><dd>{cell.effectiveLimit === 0 ? '沿用主机上限' : cell.effectiveLimit ?? '未知'}</dd>
    </dl>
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
