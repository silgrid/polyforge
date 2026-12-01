import { Fragment, useRef, useState } from 'react';
import { errorText } from '../../shared/contract.ts';
import type { WorkspaceIndex } from '../../shared/workspaces.ts';
import { ConfirmDialog, Dialog, Field } from '../ui/index.ts';
import { useSettingsFeedback } from './feedback.tsx';
import type { SettingsCell, SettingsCellTimeout, SettingsRotateResult, SettingsRotateStatus, SettingsValidation, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, SectionHead, Select, useSettingsAction } from './ui.tsx';
import { WorkflowGraph } from './WorkflowGraph.tsx';
import { UnregisteredMappings, WorkspaceDetail, WorkspaceNav } from './SettingsWorkspaces.tsx';

export type PolyforgeTab = 'cells' | 'workspaces' | 'workflow';

export function SettingsPolyforge({ props, tab, selectTab, focusWorkspace }: {
  props: SettingsViewProps;
  tab: PolyforgeTab;
  selectTab: (tab: PolyforgeTab) => void;
  /** The workspace the 工作空间 tab opens on. */
  focusWorkspace?: string;
}) {
  // Both selections outlive a tab switch; a workspace's refusal can open its Cell on the Cells tab.
  const [cell, selectCell] = useState<string>();
  const [workspace, selectWorkspace] = useState(focusWorkspace);
  return <>
    <nav className="pf-settings-segments pf-settings-poly-tabs" aria-label="Polyforge 配置">
      <button type="button" aria-pressed={tab === 'cells'} onClick={() => selectTab('cells')}><Icon name="grid" /> Cells</button>
      <button type="button" aria-pressed={tab === 'workspaces'} onClick={() => selectTab('workspaces')}><Icon name="folder" /> 工作空间</button>
      <button type="button" aria-pressed={tab === 'workflow'} onClick={() => selectTab('workflow')}><Icon name="flow" /> Workflow</button>
    </nav>
    {tab === 'workflow' ? <Workflow props={props} /> : tab === 'workspaces'
      ? <Workspaces props={props} selected={workspace} onSelect={selectWorkspace} onOpenCell={profile => { selectCell(profile); selectTab('cells'); }} />
      : <Cells props={props} id={cell} select={selectCell} />}
  </>;
}

/** Registered workspaces and pf's unregistered mappings; the first workspace shows until one is picked. */
function Workspaces({ props, selected, onSelect, onOpenCell }: {
  props: SettingsViewProps; selected?: string; onSelect: (selection: string) => void; onOpenCell: (profile: string) => void;
}) {
  const index = props.workspaces;
  const shown = selected ?? index?.workspaces[0]?.path ?? (index?.unregistered.length ? 'unregistered' : undefined);
  return <>
    <PageHead title="工作空间" description="工作站登记的目录，以及每个 Cell 映射到其中的项目。" />
    <div className="pf-settings-split pf-settings-workflows">
      <WorkspaceNav props={props} selected={shown} onSelect={onSelect} />
      <section className="pf-settings-detail" aria-label="工作空间详情">
        {shown === 'unregistered' ? <UnregisteredMappings props={props} />
          : shown && <WorkspaceDetail key={shown} props={props} path={shown} onOpenCell={onOpenCell} />}
      </section>
    </div>
  </>;
}

function Workflow({ props }: { props: SettingsViewProps }) {
  const [id, select] = useState<string>();
  const action = useSettingsAction();
  const [validation, setValidation] = useState<SettingsValidation>();
  const { onValidateWorkflow, workstation, onRefreshSettings, onSuggestWorkflowTier } = props;
  const read = props.polyforgeSettingsRead ?? { loading: props.settingsLoading, error: props.settingsError };
  const issue = props.issues?.workflows;
  const readMessage = !workstation?.connected ? '连接工作站后即可读取 Workflow。' :
    read.loading ? '正在读取 Workflow…' :
    read.error ? `Workflow 读取失败。${read.error}` :
    !props.workflows && !issue ? (onRefreshSettings ? '工作站未返回 Workflow 列表。' : '当前连接不提供 Workflow 读取。') : undefined;
  const tierOptions = [{ value: 'default', label: 'default' }, ...(props.tiers ?? []).filter(tier => tier.id !== 'default').map(tier => ({ value: tier.id, label: tier.name }))];
  const workflows = props.workflows ?? [];
  const selected = workflows.find(item => item.id === id) ?? workflows[0];
  const groups = [
    { name: '内置', rows: workflows.filter(item => !item.workspace) },
    { name: 'Workspace 自定义', rows: workflows.filter(item => item.workspace) },
  ];
  function readSuggestion(key: string) {
    const value = props.workflowTiers?.[key];
    return tierOptions.some(tier => tier.value === value) ? value : undefined;
  }

  return <>
    <PageHead title="Workflow" description={`${props.workstation ? `工作站 · ${props.workstation.name}。` : ''}配置读取和工作流运行由工作站负责。`} />
    {readMessage && <div className="pf-settings-read-state">
      <p className={read.error ? 'pf-settings-error' : 'pf-settings-muted'} role={read.error ? 'alert' : 'status'}>{readMessage}</p>
      {workstation?.connected && !read.loading && onRefreshSettings && <Button onClick={() => void onRefreshSettings()}>重试</Button>}
    </div>}
    {issue && <div className="pf-settings-read-state">
      <p className="pf-settings-muted">{issue}</p>
      {!readMessage && workstation?.connected && onRefreshSettings && <Button onClick={() => void onRefreshSettings()}>重试</Button>}
    </div>}
    {(props.workflows || onValidateWorkflow) && <div className="pf-settings-split pf-settings-workflows">
      <nav aria-label="工作流列表">
        {props.workflows && groups.map(group => <section className="pf-settings-workflow-group" key={group.name}>
          <h3>{group.name}</h3>
          {group.rows.map(item => <button type="button" key={item.id} className="pf-settings-list-row" aria-pressed={selected?.id === item.id}
            onClick={() => select(item.id)}>
            <span className="pf-settings-grow">{item.name}<small>{item.workspace ? `${item.workspace} · 工作区配置` : '内置 · 只读'}</small></span>
            <small>{item.steps.length} 步</small>
          </button>)}
          {group.rows.length === 0 && <Empty>暂无工作流。</Empty>}
        </section>)}
      </nav>
      <section className="pf-settings-detail" aria-label="工作流详情">
        {selected ? <>
          <PageHead title={selected.title ? `${selected.name} · ${selected.title}` : selected.name}
            description={selected.description ?? (selected.workspace ? `工作区 ${selected.workspace}` : '内置工作流 · 只读')} />
          <h3>步骤预览</h3>
          <p className="pf-settings-muted">实线箭头按步骤顺序向右前进（<code>advance</code>）。{selected.rewind.length ? '虚线指向同轨回退的目标步骤。' : ''}可横向滚动查看。</p>
          {workstation && props.tiers && onSuggestWorkflowTier && <p className="pf-settings-muted">能力档建议默认取 Workflow 声明的档位，改动只作为此工作站的界面偏好保存，不会修改工作站配置或工单执行。</p>}
          {selected.steps.length ? <WorkflowGraph workflow={selected} tier={step => {
            const key = JSON.stringify([selected.id, step.id]);
            return workstation && props.tiers && onSuggestWorkflowTier ? <Select label={`${step.id} 能力档建议`} value={readSuggestion(key) ?? step.tier ?? 'default'}
              disabled={!workstation.connected} options={tierOptions} onChange={value => onSuggestWorkflowTier(key, value)} />
              : step.tier && <small className="pf-settings-badge">{step.tier}</small>;
          }} /> : <Empty>工作流没有步骤。</Empty>}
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
            <p className="pf-settings-muted">门禁未通过时，沿虚线回到目标步骤重跑，回退与前进路径形成环。
              {selected.maxRewinds ? `自动回退最多 ${selected.maxRewinds} 次，用尽后询问负责人。` : ''}</p>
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
          </> : <Empty>未配置失败回退。门禁失败时结束工单。</Empty>}
          {selected.configPath && <details className="pf-settings-config"><summary>查看配置位置</summary><code>{selected.configPath}</code></details>}
        </> : props.workflows && <Empty>当前没有可预览的工作流。</Empty>}
        {(selected || onValidateWorkflow) && <div className="pf-settings-workflow-validation">
          <Button disabled={!onValidateWorkflow || action.pending || !workstation?.connected || read.loading || Boolean(read.error)}
            onClick={() => onValidateWorkflow && void action.run(async () => {
              setValidation(undefined);
              setValidation(await onValidateWorkflow());
            })}>{action.pending ? '正在校验…' : '校验工作流集合'}</Button>
          {action.error ? <p className="pf-settings-error" role="alert">{action.error}</p> :
            <p className="pf-settings-muted" role="status">{validation ? `工作站校验${validation.ok ? '通过' : '未通过'} · 契约 v${validation.contract}` :
              onValidateWorkflow ? '尚未校验。' : '当前无法调用工作站校验。'}</p>}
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

function Cells({ props, id, select }: { props: SettingsViewProps; id?: string; select: (id?: string) => void }) {
  const [adding, setAdding] = useState(false);
  const [added, setAdded] = useState(false);
  const [removed, setRemoved] = useState<string>();
  const { cells, onAddCell, onRefreshSettings, onSetCellLimit, workstation } = props;
  const read = props.polyforgeSettingsRead ?? { loading: props.settingsLoading, error: props.settingsError, status: undefined };
  const blocked = !workstation?.connected ? '连接工作站后即可新增 Cell。' :
    read.loading ? '正在读取工作站的 Cell 配置…' :
    read.status === 401 ? '工作站登录已失效，请重新登录。' :
    read.status === 403 ? '当前登录没有读取或新增 Cell 的权限。' :
    read.status === 404 || read.status === 405 || read.status === 501 ? '当前工作站不支持 Cell 设置接口。' :
    read.error ? `无法读取 Cell 配置。${read.error}` :
    props.canAddCells === false ? (props.issues?.cellAdd ?? '工作站未开放新增 Cell。') :
    props.canAddCells !== true || !onAddCell ? '当前工作站或连接不支持新增 Cell。' : undefined;
  const selected = cells?.find(cell => cell.id === id) ?? cells?.[0];
  const writable = workstation?.connected && (selected?.state === 'serving' || selected?.state === 'degraded');
  return <>
    <PageHead title="Cells" description="查看工作站 Host 当前注册的 Cell 及其生效配置。" />
    {blocked && <div className="pf-settings-read-state">
      <p className={read.error ? 'pf-settings-error' : 'pf-settings-muted'} role={read.error ? 'alert' : 'status'}>{blocked}</p>
      {workstation?.connected && !read.loading && onRefreshSettings && read.status !== 401 &&
        <Button onClick={() => void onRefreshSettings()}>{read.error ? '重试' : '刷新 Cell 列表'}</Button>}
    </div>}
    {props.issues?.cells && <p className="pf-settings-muted">{props.issues.cells}</p>}
    {props.issues?.skill && <p className="pf-settings-muted" role="note">{props.issues.skill}</p>}
    {added && <p className="pf-settings-muted" role="status">已新增 Cell。</p>}
    {removed && <p className="pf-settings-muted" role="status">已移除 Cell {removed}。它的状态目录仍保留在本机。</p>}
    <div className="pf-settings-split pf-settings-workflows">
      <div>
        <SectionHead title="Cell 列表" actions={<Button icon={<Icon name="plus" />} disabled={Boolean(blocked) || adding}
          onClick={() => { setAdded(false); setRemoved(undefined); setAdding(true); }}>新增 Cell</Button>} />
        <nav className="pf-settings-cell-list" aria-label="Cell 列表">
          {cells?.map(cell => {
            const current = selected?.id === cell.id;
            const mappings = cellMappings(props.workspaces, cell.id);
            const projects = mappings && new Set([...mappings.values()].flat()).size;
            const meta = [cell.server, projects === undefined ? undefined : `${projects} 个项目`,
              cell.state && cell.state !== 'serving' ? states[cell.state] ?? cell.state : undefined].filter(Boolean).join(' · ');
            return <button type="button" key={cell.id} className="pf-settings-list-row" aria-pressed={current}
              onClick={() => { select(cell.id); setAdded(false); setRemoved(undefined); }}>
              <span className="pf-settings-tile" data-tone="neutral"><Icon name="folder" /></span>
              <span className="pf-settings-grow">{cell.id === 'default' ? 'default（默认 Cell）' : cell.name}{meta && <small>{meta}</small>}</span>
              {current && <Icon name="check" />}
            </button>;
          })}
          {cells?.length === 0 && <Empty>当前工作站没有 Cell。</Empty>}
        </nav>
      </div>
      <section className="pf-settings-detail" aria-label="Cell 详情">{selected && <CellDetails key={selected.id} cell={selected}
        mappings={cellMappings(props.workspaces, selected.id)}
        onSave={writable ? onSetCellLimit : undefined} onSaveTimeout={writable ? props.onSetCellTimeout : undefined}
        rotate={workstation?.connected && selected.state !== 'invalid' ? { run: props.onRotateCellKey } : undefined}
        remove={workstation?.connected && selected.id !== 'default' && selected.state !== 'removed' ? {
          run: props.onRemoveCell, onRemoved: removedId => { select(undefined); setAdded(false); setRemoved(removedId); },
        } : undefined} />}</section>
    </div>
    {adding && <CellAddDialog onAdd={blocked ? undefined : onAddCell} onRefresh={onRefreshSettings} onClose={() => setAdding(false)}
      onAdded={id => { select(id); setAdding(false); setAdded(true); }} />}
  </>;
}

function CellAddDialog({ onAdd, onAdded, onClose, onRefresh }: {
  onAdd: SettingsViewProps['onAddCell'];
  onAdded: (id: string) => void;
  onClose: () => void;
  onRefresh: SettingsViewProps['onRefreshSettings'];
}) {
  const [id, setId] = useState('');
  const [server, setServer] = useState('');
  const secret = useRef<HTMLInputElement>(null);
  const action = useSettingsAction();

  function submit() {
    if (!onAdd || action.pending || !secret.current) return;
    const input = secret.current;
    void action.run(async () => {
      const profile = id.trim();
      const address = server.trim();
      if (!/^[a-z0-9][a-z0-9-]{0,31}$/.test(profile) || profile === 'default') {
        throw new Error('Cell ID 需以小写字母或数字开头，只能包含小写字母、数字和连字符，长度最多 32，且不能使用 default。');
      }
      if (!validAIHubAddress(address)) throw new Error('请输入 AIHub 的 HTTP(S) 根地址。地址不能包含凭据、子路径、查询参数或片段。');
      const apiKey = input.value;
      if (apiKey.length < 1 || apiKey.length > 512 || /[^A-Za-z0-9_.~+\/=-]/.test(apiKey)) {
        throw new Error('请输入 1–512 个字符的 AIHub 密钥。可用字符包括英文字母、数字和 _ . ~ + / = -。');
      }
      input.value = '';
      await onAdd({ id: profile, server: address, apiKey });
      onAdded(profile);
    });
  }

  return <Dialog title="新增 Cell" onClose={onClose} onSubmit={submit} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    {action.error && onRefresh && <Button icon={<Icon name="refresh" />} disabled={!onAdd || action.pending} onClick={() => void onRefresh()}>刷新 Cell 列表</Button>}
    <Button kind="primary" type="submit" disabled={!onAdd || action.pending}>{action.pending ? '正在新增…' : '确认新增'}</Button>
  </>}>
    <Field label="Cell ID"><input value={id} placeholder="例如 team-dev" spellCheck={false} autoComplete="off"
      disabled={!onAdd || action.pending} required onChange={event => setId(event.target.value)} /></Field>
    <Field label="AIHub 地址"><input value={server} placeholder="https://hub.example.com" inputMode="url" spellCheck={false} autoComplete="off"
      disabled={!onAdd || action.pending} required onChange={event => setServer(event.target.value)} /></Field>
    <Field label="AIHub 密钥 / 密码" hint={`重试时需重新输入密钥。${server.trim().toLowerCase().startsWith('http://') ? '此地址使用 HTTP，工作站到 AIHub 的连接不加密。' : ''}`}>
      <input ref={secret} type="password" autoComplete="new-password" disabled={!onAdd || action.pending} required /></Field>
    {action.error && <p className="desktop-form-error" role="alert">{action.error}</p>}
  </Dialog>;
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

const timeoutText = (value: string | null | undefined) =>
  value === undefined ? '未知' : value === null ? '沿用 pf 默认值' : <code>{shortDuration(value)}</code>;

function CellDetails({ cell, mappings, onSave, onSaveTimeout, rotate, remove }: {
  cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit']; onSaveTimeout: SettingsViewProps['onSetCellTimeout'];
  /** The Cell's projects per directory; undefined while unknown. */
  mappings?: ReadonlyMap<string, readonly string[]>;
  /** Present for a connected workstation's valid Cell; run is missing while settings reload. */
  rotate?: { run: SettingsViewProps['onRotateCellKey'] };
  /** Present for a connected workstation's Cell other than default that is not removed yet; run is missing while settings reload. */
  remove?: { run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void };
}) {
  const [editing, setEditing] = useState(false);
  const [rotating, setRotating] = useState(false);
  const [rotated, setRotated] = useState<SettingsRotateResult>();
  const editable = (Boolean(onSave) && cell.limit !== undefined) ||
    (Boolean(onSaveTimeout) && (cell.stepTimeout !== undefined || cell.stallWindow !== undefined));
  // pf's directories for this Cell and the ones the workspace index maps to it, once each.
  const paths = cell.workspaces || mappings ? [...new Set([...cell.workspaces ?? [], ...mappings?.keys() ?? []])] : undefined;
  return <>
    <SectionHead title="Cell 详情" actions={<span className="pf-settings-badge" data-tone={cell.state && stateTones[cell.state]}>
      {cell.state ? states[cell.state] ?? cell.state : '状态未知'}{cell.draining && ' · 等待排空'}</span>} />
    {cell.description && <p className="pf-settings-muted">{cell.description}</p>}
    <dl className="pf-settings-info">
      <dt>Profile</dt><dd><code>{cell.id}</code></dd>
      <dt>AIHub 地址</dt><dd><code>{cell.server ?? '未提供'}</code></dd>
      <dt>机器 ID</dt><dd><code>{cell.machineId ?? '未知'}</code></dd>
      <dt>最近心跳</dt><dd>{cell.heartbeat === 'ok' ? '正常' : cell.heartbeat === 'error' ? '异常' : '未知'}</dd>
      <dt>工单</dt><dd>{cell.running ?? '未知'} 运行 · {cell.pending ?? '未知'} 排队</dd>
      <dt>执行面</dt><dd>{cell.executionDisabled === undefined ? '未知' : cell.executionDisabled ? '已禁用' : '未标记为禁用'}</dd>
      <dt>有效并发上限</dt><dd>{cell.effectiveLimit === 0 ? '沿用 Host' : cell.effectiveLimit ?? '未知'}</dd>
    </dl>
    <section className="pf-settings-group" aria-label="Cell 配置">
      <SectionHead title="Cell 配置" actions={<div className="pf-settings-actions">
        {rotate && <Button disabled={!rotate.run} onClick={() => { setRotated(undefined); setRotating(true); }}>更换 Token</Button>}
        <Button icon={<Icon name="pencil" />} disabled={!editable} onClick={() => setEditing(true)}>编辑 Cell</Button>
      </div>} />
      <dl className="pf-settings-info">
        <dt>Cell 并发上限</dt><dd>{cell.limit === undefined ? '未知' : cell.limit === 0 ? '0（沿用 Host 上限）' : cell.limit}</dd>
        <dt>单步超时</dt><dd>{timeoutText(cell.stepTimeout)}</dd>
        <dt>停滞／空闲超时</dt><dd>{timeoutText(cell.stallWindow)}</dd>
      </dl>
      {!editable && <p className="pf-settings-muted">此配置目前为只读。</p>}
      {rotated && <p className="pf-settings-muted" role="status">{rotateText[rotated.status]}</p>}
    </section>
    <section className="pf-settings-group" aria-label="工作区映射">
      <SectionHead title="工作区映射" />
      {paths?.length ? <dl className="pf-settings-info">{paths.map(path => {
        const projects = mappings?.get(path);
        return <Fragment key={path}>
          <dt>工作区路径</dt><dd><code>{path}</code></dd>
          <dt>项目</dt><dd>{projects?.length ? <ul className="pf-settings-cell-projects">{projects.map(name => <li key={name}><code>{name}</code></li>)}</ul>
            : projects ? '未配置项目' : '未知'}</dd>
        </Fragment>;
      })}</dl> : <Empty>{paths ? '未配置工作区。' : '工作区未知。'}</Empty>}
    </section>
    {cell.configPath && <details className="pf-settings-config"><summary>查看配置位置</summary><code>{cell.configPath}</code></details>}
    {remove && <RemoveCell cell={cell} run={remove.run} onRemoved={remove.onRemoved} />}
    {editing && <CellEditDialog cell={cell} onSave={onSave} onSaveTimeout={onSaveTimeout} onClose={() => setEditing(false)} />}
    {rotating && rotate && <RotateTokenDialog cell={cell} run={rotate.run} onClose={() => setRotating(false)}
      onRotated={result => { setRotating(false); setRotated(result); }} />}
  </>;
}

type CellField = 'limit' | SettingsCellTimeout['key'];
type CellWrite = { field: CellField; label: string; run: () => void | Promise<void> };

/**
 * The Cell's limit and timeouts in one form. Saving writes each changed field through its own
 * endpoint in order; the first refusal stays on its field and the dialog stays open.
 */
function CellEditDialog({ cell, onSave, onSaveTimeout, onClose }: {
  cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit']; onSaveTimeout: SettingsViewProps['onSetCellTimeout']; onClose: () => void;
}) {
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const [limit, setLimit] = useState(cell.limit === undefined ? '' : String(cell.limit));
  const [timeouts, setTimeouts] = useState<Record<SettingsCellTimeout['key'], string>>({
    step_timeout: cell.stepTimeout ? shortDuration(cell.stepTimeout) : '',
    stall_window: cell.stallWindow ? shortDuration(cell.stallWindow) : '',
  });
  const [errors, setErrors] = useState<Partial<Record<CellField, string>>>({});
  const limitEditable = Boolean(onSave) && cell.limit !== undefined;

  // Compares each draft with the Cell as last read, so a partly saved form retries only what is still different.
  function plan() {
    const writes: CellWrite[] = [];
    const invalid: Partial<Record<CellField, string>> = {};
    const configured = cell.limit;
    if (onSave && configured !== undefined && limit.trim() !== String(configured)) {
      const parsed = /^\d+$/.test(limit.trim()) ? Number(limit.trim()) : NaN;
      if (!Number.isSafeInteger(parsed)) invalid.limit = 'Cell 并发上限须为大于或等于 0 的整数。';
      else if (parsed !== configured) {
        writes.push({ field: 'limit', label: 'Cell 并发上限', run: () => onSave({ id: cell.id, limit: parsed, expected: configured }) });
      }
    }
    for (const { key, label } of timeoutFields) {
      const current = key === 'step_timeout' ? cell.stepTimeout : cell.stallWindow;
      if (!onSaveTimeout || current === undefined) continue;
      const typed = timeouts[key].trim();
      const next = typed || null;
      // 90m and 1h30m0s are one duration; only a different length is a change.
      if (next === current || (next !== null && current !== null && durationNs(next) !== undefined && durationNs(next) === durationNs(current))) continue;
      if (next !== null && (!goDuration.test(next) || !/[1-9]/.test(next) || (key === 'step_timeout' && next.startsWith('-')))) {
        invalid[key] = key === 'step_timeout' ? '单步超时须为正时长，例如 45m。' : '停滞／空闲超时须为非零时长，例如 10m。';
        continue;
      }
      writes.push({ field: key, label, run: () => onSaveTimeout({ id: cell.id, key, value: next, expected: current }) });
    }
    return { writes, invalid };
  }

  const { writes, invalid } = plan();
  const changed = writes.length > 0 || Object.keys(invalid).length > 0;

  function submit() {
    if (action.pending) return;
    setErrors(invalid);
    if (Object.keys(invalid).length || !writes.length) return;
    void action.run(async () => {
      const saved: string[] = [];
      for (const write of writes) {
        try { await write.run(); }
        catch (failure) {
          setErrors({ [write.field]: errorText(failure) });
          if (saved.length) notify(`${saved.join('、')}已保存`);
          return;
        }
        saved.push(write.label);
      }
      notify(`${saved.join('、')}已保存`);
      onClose();
    });
  }

  const hintFor = (key: CellField, current: unknown, editable: boolean, hint: string) =>
    current === undefined ? '工作站未报告此设置。' : editable ? hint : '此配置目前为只读。';
  const clearError = (key: CellField) => setErrors(({ [key]: _, ...rest }) => rest);

  return <Dialog title={`编辑 Cell ${cell.id}`} onClose={onClose} onSubmit={submit} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={action.pending || !changed}>{action.pending ? '正在保存…' : '保存'}</Button>
  </>}>
    <Field label="Cell 并发上限" hint={hintFor('limit', cell.limit, limitEditable, '0 表示沿用 Host 上限。')} error={errors.limit}>
      <input type="number" min="0" step="1" value={limit} readOnly={!limitEditable} disabled={action.pending} placeholder="未知"
        onChange={event => { setLimit(event.target.value); clearError('limit'); }} /></Field>
    {timeoutFields.map(({ key, label, hint }) => {
      const current = key === 'step_timeout' ? cell.stepTimeout : cell.stallWindow;
      const editable = Boolean(onSaveTimeout) && current !== undefined;
      return <Field key={key} label={label} hint={hintFor(key, current, editable, hint)} error={errors[key]}>
        <input value={timeouts[key]} placeholder={current === undefined ? '未知' : '沿用 pf 默认值'} readOnly={!editable}
          disabled={action.pending} spellCheck={false} autoComplete="off" onChange={event => {
            const value = event.target.value;
            setTimeouts(drafts => ({ ...drafts, [key]: value }));
            clearError(key);
          }} /></Field>;
    })}
  </Dialog>;
}

const timeoutFields = [
  { key: 'step_timeout', label: '单步超时', hint: '一个步骤累计运行的上限，填写正时长，例如 45m 或 1h30m。留空沿用 pf 默认值。' },
  { key: 'stall_window', label: '停滞／空闲超时', hint: '步骤之间无进展超过此时长判定停滞，例如 10m。负值关闭停滞检测，不能填 0。留空沿用 pf 默认值。' },
] as const;

/** pf cell remove: the Host stops the Cell (refused while it holds work), pf deletes its file, and its state dir stays. */
function RemoveCell({ cell, run, onRemoved }: { cell: SettingsCell; run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void }) {
  const action = useSettingsAction();
  const [confirming, setConfirming] = useState(false);
  return <section className="pf-settings-group" aria-label="移除 Cell">
    <SectionHead title="移除 Cell" actions={<Button disabled={!run || action.pending} onClick={() => { action.clearError(); setConfirming(true); }}>
      {action.pending ? '正在移除…' : '移除 Cell'}</Button>} />
    <p className="pf-settings-muted">停止这个 Cell 并删除它的本机配置文件。它仍有工单、排队提交或运行中的任务时，pf 会拒绝移除。</p>
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    {/* danger: owner 待定删除类确认是否用红色按钮；回退时去掉 danger 即可。 */}
    {confirming && <ConfirmDialog title={`移除 Cell ${cell.id}？`} confirmLabel="确认移除" danger onCancel={() => setConfirming(false)} onConfirm={() => {
      setConfirming(false);
      if (run) void action.run(async () => {
        await run({ id: cell.id });
        onRemoved(cell.id);
      });
    }} message={
      <ul className="pf-settings-remove-cell">
        <li>工作站 Host 停止这个 Cell，并删除它的本机配置文件{cell.configPath ? <> <code>{cell.configPath}</code></> : ''}：其中的 AIHub 地址、Token 和这个 Cell 的全部工作空间映射一并移除。</li>
        <li>它的状态目录（历史与身份记录）保留在本机。彻底删除需在命令行运行 <code>pf cell cleanup {cell.id} --confirm {cell.id}</code>。</li>
        <li>它仍有工单、排队提交或运行中的任务时，pf 会拒绝移除，不做任何更改。</li>
      </ul>
    } />}
  </section>;
}

const rotateText: Record<SettingsRotateStatus, string> = {
  'pending-drain': '新 Token 已校验并写入。Cell 暂停接新工单，空闲后自动切换。',
  applied: '新 Token 已生效。',
  unchanged: 'Cell 已在使用这个 Token，没有变化。',
  saved: '新 Token 已写入，工作站 Host 下次启动时生效。',
  overridden: '新 Token 已写入，但 daemon 启动参数固定了 Token，当前不会生效。',
};

/** pf cell rotate-key: the AIHub verifies the new token before pf writes it; the field clears on submit. */
function RotateTokenDialog({ cell, run, onClose, onRotated }: {
  cell: SettingsCell; run: SettingsViewProps['onRotateCellKey']; onClose: () => void; onRotated: (result: SettingsRotateResult) => void;
}) {
  const secret = useRef<HTMLInputElement>(null);
  const action = useSettingsAction();
  return <Dialog title={`更换 Cell ${cell.id} 的 Token`} onClose={onClose} onSubmit={() => {
    const input = secret.current;
    if (!run || !input || action.pending) return;
    const apiKey = input.value;
    input.value = '';
    void action.run(async () => {
      if (!apiKey.trim() || apiKey.length > 512 || /\s/.test(apiKey.trim())) throw new Error('请输入新的 AIHub Token。');
      onRotated(await run({ id: cell.id, apiKey: apiKey.trim() }));
    });
  }} footer={<>
    <Button disabled={action.pending} onClick={onClose}>取消</Button>
    <Button kind="primary" type="submit" disabled={!run || action.pending}>{action.pending ? '正在校验…' : '更换 Token'}</Button>
  </>}>
    <p className="pf-settings-muted">新 Token 先由这个 Cell 的 AIHub 校验，属于同一用户才会写入；旧 Token 在切换前继续使用。</p>
    <Field label="新的 AIHub Token"><input ref={secret} type="password" autoComplete="new-password" spellCheck={false} disabled={!run || action.pending} /></Field>
    {action.error && <p className="desktop-form-error" role="alert">{action.error}</p>}
  </Dialog>;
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
