import { useId, useLayoutEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useSettingsFeedback } from './feedback.tsx';
import type { SettingsCell, SettingsCellTimeout, SettingsRotateResult, SettingsRotateStatus, SettingsValidation, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, Select, useSettingsAction } from './ui.tsx';
import { WorkflowGraph } from './WorkflowGraph.tsx';
import { UnregisteredMappings, WorkspaceDetail, WorkspaceNav } from './SettingsWorkspaces.tsx';

export function SettingsPolyforge({ props, tab, selectTab, focusWorkspace }: {
  props: SettingsViewProps;
  tab: 'cells' | 'workflow';
  selectTab: (tab: 'cells' | 'workflow') => void;
  /** Opens the Cells page on this workspace's projects. */
  focusWorkspace?: string;
}) {
  return <>
    <nav className="pf-settings-segments pf-settings-poly-tabs" aria-label="Polyforge 配置">
      <button type="button" aria-pressed={tab === 'cells'} onClick={() => selectTab('cells')}><Icon name="grid" /> Cells</button>
      <button type="button" aria-pressed={tab === 'workflow'} onClick={() => selectTab('workflow')}><Icon name="flow" /> Workflow</button>
    </nav>
    {tab === 'workflow' ? <Workflow props={props} /> : <Cells props={props} focusWorkspace={focusWorkspace} />}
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
          <Button kind="soft" disabled={!onValidateWorkflow || action.pending || !workstation?.connected || read.loading || Boolean(read.error)}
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

function Cells({ props, focusWorkspace }: { props: SettingsViewProps; focusWorkspace?: string }) {
  const [id, select] = useState<string>();
  // A workspace path or 'unregistered' shows that detail instead of a Cell's.
  const [workspace, selectWorkspace] = useState(focusWorkspace);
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
  return <>
    <PageHead title="Cells" description="查看工作站 Host 当前注册的 Cell 及其生效配置。" actions={
      <Button kind="primary" icon="plus" disabled={Boolean(blocked) || adding} onClick={() => { setAdded(false); setRemoved(undefined); setAdding(true); }}>新增 Cell</Button>
    } />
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
      <div className="pf-settings-cell-column">
      <nav aria-label="Cell 列表">
        {cells?.map(cell => <button type="button" key={cell.id} className="pf-settings-list-row" aria-pressed={!adding && !workspace && selected?.id === cell.id}
          disabled={adding} onClick={() => { select(cell.id); selectWorkspace(undefined); setAdded(false); setRemoved(undefined); }}>
          <span className="pf-settings-grow">{cell.id === 'default' ? 'default（默认 Cell）' : cell.name}
            {cell.server && <small className="pf-settings-cell-url">{cell.server}</small>}</span>
          <small>{cell.state && (states[cell.state] ?? cell.state)}</small>
        </button>)}
        {cells?.length === 0 && <Empty>当前工作站没有 Cell。</Empty>}
      </nav>
      <WorkspaceNav props={props} selected={adding ? undefined : workspace} onSelect={path => { if (!adding) selectWorkspace(path); }} />
      </div>
      {adding ? <section className="pf-settings-detail" aria-label="Cell 详情"><CellAddForm onAdd={blocked ? undefined : onAddCell}
        onRefresh={onRefreshSettings} onCancel={() => setAdding(false)}
        onAdded={id => { select(id); selectWorkspace(undefined); setAdding(false); setAdded(true); }} /></section>
        : workspace ? <section className="pf-settings-detail" aria-label="工作空间详情">
          {workspace === 'unregistered' ? <UnregisteredMappings props={props} />
            : <WorkspaceDetail key={workspace} props={props} path={workspace} onOpenCell={profile => { select(profile); selectWorkspace(undefined); }} />}
        </section>
        : <section className="pf-settings-detail" aria-label="Cell 详情">{selected && <CellDetails key={selected.id} cell={selected}
          onSave={workstation?.connected && (selected.state === 'serving' || selected.state === 'degraded') ? onSetCellLimit : undefined}
          onSaveTimeout={workstation?.connected && (selected.state === 'serving' || selected.state === 'degraded') ? props.onSetCellTimeout : undefined}
          rotate={workstation?.connected && selected.state !== 'invalid' ? { run: props.onRotateCellKey } : undefined}
          remove={workstation?.connected && selected.id !== 'default' && selected.state !== 'removed' ? {
            run: props.onRemoveCell, onRemoved: removedId => { select(undefined); setAdded(false); setRemoved(removedId); },
          } : undefined} />}</section>}
    </div>
  </>;
}

function CellAddForm({ onAdd, onAdded, onCancel, onRefresh }: {
  onAdd: SettingsViewProps['onAddCell'];
  onAdded: (id: string) => void;
  onCancel: () => void;
  onRefresh: SettingsViewProps['onRefreshSettings'];
}) {
  const [id, setId] = useState('');
  const [server, setServer] = useState('');
  const secret = useRef<HTMLInputElement>(null);
  const action = useSettingsAction();

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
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

  return <form className="pf-settings-station-form" aria-label="新增 Cell" autoComplete="off" onSubmit={submit}>
    <div className="pf-settings-station-body">
      <label className="pf-settings-field">Cell ID<input autoFocus value={id} placeholder="例如 team-dev" spellCheck={false}
        disabled={!onAdd || action.pending} required onChange={event => setId(event.target.value)} /></label>
      <label className="pf-settings-field">AIHub 地址<input value={server} placeholder="https://hub.example.com" inputMode="url" spellCheck={false}
        disabled={!onAdd || action.pending} required onChange={event => setServer(event.target.value)} /></label>
      <label className="pf-settings-field">AIHub 密钥 / 密码<input ref={secret} type="password" autoComplete="new-password"
        disabled={!onAdd || action.pending} required /></label>
      <p className="pf-settings-muted">重试时需重新输入密钥。{server.trim().toLowerCase().startsWith('http://') && '此地址使用 HTTP，工作站到 AIHub 的连接不加密。'}</p>
      {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    </div>
    <div className="pf-settings-footer pf-settings-station-footer">
      <Button disabled={action.pending} onClick={onCancel}>取消</Button>
      {action.error && onRefresh && <Button icon="refresh" disabled={!onAdd || action.pending} onClick={() => void onRefresh()}>刷新 Cell 列表</Button>}
      <Button kind="primary" type="submit" disabled={!onAdd || action.pending}>{action.pending ? '正在新增…' : '确认新增'}</Button>
    </div>
  </form>;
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

function CellDetails({ cell, onSave, onSaveTimeout, rotate, remove }: {
  cell: SettingsCell; onSave: SettingsViewProps['onSetCellLimit']; onSaveTimeout: SettingsViewProps['onSetCellTimeout'];
  /** Present for a connected workstation's valid Cell; run is missing while settings reload. */
  rotate?: { run: SettingsViewProps['onRotateCellKey'] };
  /** Present for a connected workstation's Cell other than default that is not removed yet; run is missing while settings reload. */
  remove?: { run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void };
}) {
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const [draft, setDraft] = useState<string>();
  const configured = cell.limit;
  const value = draft ?? String(configured ?? '');
  const parsed = value ? Number(value) : NaN;
  const valid = configured !== undefined && Number.isSafeInteger(parsed) && parsed >= 0 && parsed !== configured;
  return <>
    <PageHead title={cell.name} description={cell.description} />
    <dl className="pf-settings-info">
      <dt>状态</dt><dd>{cell.state ? states[cell.state] ?? cell.state : '未知'}{cell.draining && ' · 等待排空'}</dd>
      <dt>AIHub 地址</dt><dd><code>{cell.server ?? '未提供'}</code></dd>
      <dt>机器 ID</dt><dd><code>{cell.machineId ?? '未知'}</code></dd>
      <dt>最近心跳</dt><dd>{cell.heartbeat === 'ok' ? '正常' : cell.heartbeat === 'error' ? '异常' : '未知'}</dd>
      <dt>工作区</dt><dd>{cell.workspaces?.length ? cell.workspaces.map(path => <div key={path}><code>{path}</code></div>) : cell.workspaces ? '未配置' : '未知'}</dd>
      <dt>运行中 / 等待</dt><dd>{cell.running ?? '未知'} / {cell.pending ?? '未知'}</dd>
      <dt>执行面</dt><dd>{cell.executionDisabled === undefined ? '未知' : cell.executionDisabled ? '已禁用' : '未标记为禁用'}</dd>
      <dt>有效并发上限</dt><dd>{cell.effectiveLimit === 0 ? '沿用 Host' : cell.effectiveLimit ?? '未知'}</dd>
    </dl>
    <form className="pf-settings-inline-form" onSubmit={event => {
      event.preventDefault();
      if (!onSave || !valid || configured === undefined) return;
      void action.run(async () => {
        await onSave({ id: cell.id, limit: parsed, expected: configured });
        setDraft(undefined);
        notify('Cell 并发上限已保存');
      });
    }}>
      <label className="pf-settings-field">Cell 并发上限<input type="number" min="0" step="1" value={value} readOnly={!onSave} disabled={action.pending}
        placeholder="未知" onChange={event => setDraft(event.target.value)} /></label>
      <Button kind="primary" type="submit" disabled={!onSave || action.pending || !valid}>保存</Button>
    </form>
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    <p className="pf-settings-muted">0 表示沿用 Host 上限。{!onSave && '此配置目前为只读。'}</p>
    <section className="pf-settings-group" aria-label="超时">
      <h3>超时</h3>
      <CellTimeout cell={cell} timeoutKey="step_timeout" label="单步超时" hint="一个步骤累计运行的上限，填写正时长，例如 45m 或 1h30m。"
        onSave={onSaveTimeout} />
      <CellTimeout cell={cell} timeoutKey="stall_window" label="停滞／空闲超时" hint="步骤之间无进展超过此时长判定停滞，例如 10m。负值关闭停滞检测，不能填 0。"
        onSave={onSaveTimeout} />
    </section>
    {rotate && <RotateToken cell={cell} run={rotate.run} />}
    {cell.configPath && <details className="pf-settings-config"><summary>查看配置位置</summary><code>{cell.configPath}</code></details>}
    {remove && <RemoveCell cell={cell} run={remove.run} onRemoved={remove.onRemoved} />}
  </>;
}

/** pf cell remove: the Host stops the Cell (refused while it holds work), pf deletes its file, and its state dir stays. */
function RemoveCell({ cell, run, onRemoved }: { cell: SettingsCell; run: SettingsViewProps['onRemoveCell']; onRemoved: (id: string) => void }) {
  const action = useSettingsAction();
  const [confirming, setConfirming] = useState(false);
  return <section className="pf-settings-group" aria-label="移除 Cell">
    <h3>移除 Cell</h3>
    <p className="pf-settings-muted">停止这个 Cell 并删除它的本机配置文件。它仍有工单、排队提交或运行中的任务时，pf 会拒绝移除。</p>
    <div className="pf-settings-inline-form">
      <Button disabled={!run || action.pending} onClick={() => { action.clearError(); setConfirming(true); }}>
        {action.pending ? '正在移除…' : '移除 Cell'}</Button>
    </div>
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
    {confirming && <RemoveCellDialog cell={cell} onCancel={() => setConfirming(false)} onConfirm={() => {
      setConfirming(false);
      if (run) void action.run(async () => {
        await run({ id: cell.id });
        onRemoved(cell.id);
      });
    }} />}
  </section>;
}

function RemoveCellDialog({ cell, onCancel, onConfirm }: { cell: SettingsCell; onCancel: () => void; onConfirm: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  return <dialog ref={dialog} className="pf-settings-confirm pf-settings-remove-cell" aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); onCancel(); }}>
    <h3 id={titleId}>移除 Cell {cell.id}？</h3>
    <ul>
      <li>工作站 Host 停止这个 Cell，并删除它的本机配置文件{cell.configPath ? <> <code>{cell.configPath}</code></> : ''}：其中的 AIHub 地址、Token 和这个 Cell 的全部工作空间映射一并移除。</li>
      <li>它的状态目录（历史与身份记录）保留在本机。彻底删除需在命令行运行 <code>pf cell cleanup {cell.id} --confirm {cell.id}</code>。</li>
      <li>它仍有工单、排队提交或运行中的任务时，pf 会拒绝移除，不做任何更改。</li>
    </ul>
    <div className="pf-settings-actions">
      <Button autoFocus onClick={onCancel}>取消</Button>
      <Button kind="primary" onClick={onConfirm}>确认移除</Button>
    </div>
  </dialog>;
}

const rotateText: Record<SettingsRotateStatus, string> = {
  'pending-drain': '新 Token 已校验并写入。Cell 暂停接新工单，空闲后自动切换。',
  applied: '新 Token 已生效。',
  unchanged: 'Cell 已在使用这个 Token，没有变化。',
  saved: '新 Token 已写入，工作站 Host 下次启动时生效。',
  overridden: '新 Token 已写入，但 daemon 启动参数固定了 Token，当前不会生效。',
};

/** pf cell rotate-key: the AIHub verifies the new token before pf writes it; the field clears on submit. */
function RotateToken({ cell, run }: { cell: SettingsCell; run: SettingsViewProps['onRotateCellKey'] }) {
  const secret = useRef<HTMLInputElement>(null);
  const action = useSettingsAction();
  const [result, setResult] = useState<SettingsRotateResult>();
  return <form className="pf-settings-group pf-settings-rotate" aria-label="更换 Token" autoComplete="off" onSubmit={event => {
    event.preventDefault();
    const input = secret.current;
    if (!run || !input || action.pending) return;
    const apiKey = input.value;
    input.value = '';
    setResult(undefined);
    void action.run(async () => {
      if (!apiKey.trim() || apiKey.length > 512 || /\s/.test(apiKey.trim())) throw new Error('请输入新的 AIHub Token。');
      setResult(await run({ id: cell.id, apiKey: apiKey.trim() }));
    });
  }}>
    <h3>更换 Token</h3>
    <p className="pf-settings-muted">新 Token 先由这个 Cell 的 AIHub 校验，属于同一用户才会写入；旧 Token 在切换前继续使用。</p>
    <div className="pf-settings-inline-form">
      <label className="pf-settings-field">新的 AIHub Token<input ref={secret} type="password" autoComplete="new-password"
        spellCheck={false} disabled={!run || action.pending} /></label>
      <Button kind="primary" type="submit" disabled={!run || action.pending}>{action.pending ? '正在校验…' : '更换 Token'}</Button>
    </div>
    {result && <p className="pf-settings-muted" role="status">{rotateText[result.status]}</p>}
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
  </form>;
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

function CellTimeout({ cell, timeoutKey, label, hint, onSave }: {
  cell: SettingsCell; timeoutKey: SettingsCellTimeout['key']; label: string; hint: string; onSave: SettingsViewProps['onSetCellTimeout'];
}) {
  const action = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const current = timeoutKey === 'step_timeout' ? cell.stepTimeout : cell.stallWindow;
  const [draft, setDraft] = useState<string>();
  const value = draft ?? (current ? shortDuration(current) : '');
  const id = `pf-cell-${cell.id}-${timeoutKey}`;
  const editable = Boolean(onSave) && current !== undefined;
  // 90m and 1h30m0s are one duration; only a different length is a change.
  const typedNs = durationNs(value.trim());
  const unchanged = Boolean(current) && typedNs !== undefined && typedNs === durationNs(current ?? '');

  function save(next: string | null) {
    if (!onSave || current === undefined) return;
    void action.run(async () => {
      if (next !== null) {
        const nonzero = goDuration.test(next) && /[1-9]/.test(next);
        if (!nonzero || (timeoutKey === 'step_timeout' && next.startsWith('-'))) {
          throw new Error(timeoutKey === 'step_timeout' ? '单步超时须为正时长，例如 45m。' : '停滞／空闲超时须为非零时长，例如 10m。');
        }
      }
      await onSave({ id: cell.id, key: timeoutKey, value: next, expected: current });
      setDraft(undefined);
      notify(`${label}已保存`);
    });
  }

  return <form className="pf-settings-inline-form" aria-label={label} onSubmit={event => { event.preventDefault(); if (!unchanged) save(value.trim()); }}>
    <label className="pf-settings-field" htmlFor={id}>{label}
      <input id={id} value={value} placeholder={current === null ? '沿用 pf 默认值' : '未知'} readOnly={!editable} disabled={action.pending}
        spellCheck={false} aria-describedby={`${id}-hint`} onChange={event => setDraft(event.target.value)} /></label>
    <Button kind="primary" type="submit" disabled={!editable || action.pending || !value.trim() || unchanged}>
      {`保存${label}`}</Button>
    {current && <Button disabled={!editable || action.pending} onClick={() => save(null)}>恢复默认</Button>}
    <small id={`${id}-hint`} className="pf-settings-muted">{current === undefined ? '工作站未报告此设置。' : hint}</small>
    {action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
  </form>;
}
