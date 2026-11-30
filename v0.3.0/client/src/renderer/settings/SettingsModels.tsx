import { useId, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { useSettingsDraft, useSettingsFeedback } from './feedback.tsx';
import { ProviderKeyForm, providerLabel } from './ProviderKeyForm.tsx';
import { installationLabels } from '../useHarnessSetup.ts';
import { harnessLabel } from '../../shared/contract.ts';
import type { Harness } from '../../shared/contract.ts';
import { ConnectionForm, isEditableConnection, protocolLabels } from './ConnectionForm.tsx';
import type { ConnectionDraft, ConnectionProtocol, EditableConnection } from './ConnectionForm.tsx';
import type { SettingsCatalogModel, SettingsHarnessChange, SettingsHarnessDefaults, SettingsModel, SettingsModelConnection,
  SettingsModelMetadata, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, Row, Select, useSettingsAction } from './ui.tsx';

const harnesses: readonly Harness[] = ['pi', 'claude'];
const protocols: Record<Harness, ConnectionProtocol> = { pi: 'openai-completions', claude: 'anthropic-messages' };
const authLabels = { 'third-party': '第三方 API', 'provider-key': '预设服务商 API Key' };
const piAuthMethods = { 'api-key': 'API Key', oauth: 'OAuth 登录', unknown: '授权方式未知' };
const effortLabels = new Map(Object.entries({ off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }));
const piEffortOrder = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const imageOptions = [{ value: '', label: '未知' }, { value: 'true', label: '支持' }, { value: 'false', label: '不支持' }];
const generatedProviderInLabel = / · (polyforge-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?![\w-])/g;
const modelIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,159}$/;

type ActionSection = 'auth' | 'models' | 'defaults';
type ConnectionEditor = { kind: 'choose' } | { kind: 'third-party'; current?: EditableConnection } | { kind: 'provider-key'; provider?: string };
type ConfiguredModel = SettingsModel & { configured: SettingsModel };

function isConfiguredConnection(row: SettingsModelConnection): row is SettingsModelConnection & { authentication: keyof typeof authLabels } {
  return row.authentication === 'third-party' || row.authentication === 'provider-key';
}

function configuredModel(model: SettingsModel, entry?: SettingsCatalogModel): SettingsModel {
  if (!entry) return model;
  const reasoning = model.reasoning ?? entry.reasoning;
  const sameCapability = entry.reasoning === undefined || entry.reasoning === reasoning;
  return {
    ...model,
    name: model.name !== model.id ? model.name : entry.name,
    reasoning,
    efforts: (sameCapability ? entry.efforts : undefined) ?? model.efforts,
    contextTokens: entry.contextTokens ?? model.contextTokens,
    imageInput: entry.imageInput ?? model.imageInput,
    inputPrice: entry.inputPrice ?? model.inputPrice,
    outputPrice: entry.outputPrice ?? model.outputPrice,
  };
}

function groupModels(harness: Harness, catalog: readonly SettingsCatalogModel[], rows: readonly SettingsModelConnection[]) {
  const byProvider = new Map<string | undefined, Map<string, SettingsCatalogModel>>();
  for (const model of catalog) {
    const entries = byProvider.get(model.provider) ?? new Map<string, SettingsCatalogModel>();
    entries.set(model.id, model);
    byProvider.set(model.provider, entries);
  }
  const nativeDetails = new Map(rows.filter(row => !isConfiguredConnection(row))
    .map(row => [row.id, new Map(row.models?.map(model => [model.id, model]))]));
  const configuredGroups = rows.filter(isConfiguredConnection).flatMap(connection => {
    const managedPi = harness === 'pi' && isEditableConnection(connection) && connection.protocol === 'openai-completions' ? connection : undefined;
    const entries = byProvider.get(connection.id);
    const models = connection.models?.map(model => {
      const entry = entries?.get(model.id);
      entries?.delete(model.id);
      return { ...configuredModel(model, entry), configured: model };
    }) ?? [];
    return managedPi || models.length ? [{ connection, managedPi, models }] : [];
  });
  const nativeGroups = [...byProvider].flatMap(([provider, entries]) => {
    const details = provider === undefined ? undefined : nativeDetails.get(`${harness}:${provider}`);
    const models = [...entries.values()].map(entry => ({ ...details?.get(entry.id), ...entry }));
    return models.length ? [{ provider, models }] : [];
  });
  return { configuredGroups, nativeGroups };
}

function installationState(setup: SettingsViewProps['harnessSetup'], harness: Harness) {
  const row = setup?.rows?.find(item => item.id === harness);
  const error = setup?.installErrors?.[harness];
  const state = setup?.pending?.includes(harness) ? 'installing' : error ? 'failed' : row?.state;
  return { state, version: row?.version, error: error ?? row?.error };
}

export function SettingsModels({ props, claudePanel }: { props: SettingsViewProps; claudePanel: (onAuthenticated: () => void) => ReactNode }) {
  const [harness, setHarness] = useState<Harness>('pi');
  const [editor, setEditor] = useState<ConnectionEditor>();
  const [modelEditorId, setModelEditorId] = useState<string>();
  const [actionSection, setActionSection] = useState<ActionSection>();
  const [modelTarget, setModelTarget] = useState<string>();
  const detailId = useId();
  const action = useSettingsAction();
  const modelRefresh = useSettingsAction();
  const { notify, confirmLeave } = useSettingsFeedback();
  const { workstation, harnessSetup: setup, onAddConnection, onEditConnection, onTestConnection, onSetProviderKey,
    onAddModel, onSetModelEnabled, onSetModelMetadata, onChangeHarnessDefault, onRefreshSettings, sessionDefaultsRead } = props;
  const label = harnessLabel(harness);
  const { state } = installationState(setup, harness);
  const waiting = Boolean(!state && setup?.loading);
  const blocked = waiting || Boolean(state && state !== 'ready');
  const rows = props.connections?.filter(row => row.harness === harness) ?? [];
  const authRows = rows.filter(isConfiguredConnection);
  const hasGateway = harness === 'claude' && authRows.length > 0;
  const catalog = props.harnessCatalogs?.[harness];
  const { configuredGroups, nativeGroups } = groupModels(harness, catalog ?? [], rows);
  const modelCount = [...configuredGroups, ...nativeGroups].reduce((total, group) => total + group.models.length, 0);
  const modelEditor = configuredGroups.find(({ managedPi }) => managedPi && managedPi.id === modelEditorId)?.managedPi;
  const editing = Boolean(editor || modelEditor);
  const modelRead = props.polyforgeSettingsRead ?? { loading: props.settingsLoading, error: props.settingsError };
  const modelsLoading = modelRead.loading || modelRefresh.pending;
  const modelsIssue = harness === 'pi' ? props.issues?.models : props.issues?.claudeModels;
  const modelsError = modelRead.error || modelRefresh.error;
  const defaults = props.harnessDefaults?.find(row => row.harness === harness);
  const disabled = !workstation?.connected || action.pending;

  function selectHarness(next: Harness) {
    if (next === harness) return;
    confirmLeave(() => {
      setHarness(next);
      setEditor(undefined);
      setModelEditorId(undefined);
      action.clearError();
    });
  }

  function run(section: ActionSection, operation: () => void | Promise<void>, target?: string, done?: string) {
    setActionSection(section);
    setModelTarget(target);
    void action.run(async () => {
      await operation();
      if (done) notify(done);
    });
  }

  function openEditor(next: ConnectionEditor) {
    setEditor(next);
    action.clearError();
  }

  function refreshModels() {
    if (onRefreshSettings) void modelRefresh.run(onRefreshSettings);
  }

  function saveConnection(input: ConnectionDraft) {
    if (editor?.kind !== 'third-party') return;
    const current = editor.current;
    const save = current ? onEditConnection && (() => onEditConnection({ id: current.id, version: current.version, ...input }))
      : onAddConnection && (() => onAddConnection(input));
    if (!save) return;
    run('auth', async () => {
      await save();
      setEditor(undefined);
      refreshModels();
    }, undefined, current ? '连接已保存' : '连接已添加');
  }

  function saveProviderKey(input: { provider: string; apiKey: string }) {
    if (!onSetProviderKey) return;
    run('auth', async () => {
      await onSetProviderKey(input);
      setEditor(undefined);
      refreshModels();
    }, undefined, `${providerLabel(input.provider)} API Key 已保存`);
  }

  function saveModel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !modelEditor || !onAddModel) return;
    const modelId = String(new FormData(event.currentTarget).get('modelId') ?? '').trim();
    const { id, version } = modelEditor;
    run('models', async () => {
      if (!modelIdPattern.test(modelId)) throw new Error('请输入有效的模型 ID（最多 160 个字符）。');
      await onAddModel({ id, version, modelId });
      setModelEditorId(undefined);
      refreshModels();
    }, undefined, '模型已添加');
  }

  return <>
    <PageHead title="Harness" />
    <div className="pf-settings-split pf-settings-harness-split">
      <nav className="pf-settings-harness-list" aria-label="Harness 列表">
        {harnesses.map(id => {
          const { state: status } = installationState(setup, id);
          const name = harnessLabel(id);
          return <button key={id} type="button" className="pf-settings-list-row" aria-label={name}
            aria-controls={detailId} aria-pressed={harness === id} disabled={action.pending} onClick={() => selectHarness(id)}>
            <span className="pf-settings-tile"><Icon name={id === 'pi' ? 'terminal' : 'spark'} /></span>
            <span className="pf-settings-grow">{name}{status && status !== 'ready' && <small>{installationLabels[status]}</small>}</span>
          </button>;
        })}
      </nav>
      <section id={detailId} className="pf-settings-harness-detail" aria-label="Harness 详情" data-harness={harness}>
        <HarnessSection title="安装状态">
          <HarnessInstallation harness={harness} setup={setup} connected={Boolean(workstation?.connected)} />
        </HarnessSection>
        <HarnessSection title="授权状态（登录）" actions={!blocked && !hasGateway && !editor &&
          <Button icon="plus" disabled={!(onAddConnection || (harness === 'pi' && onSetProviderKey)) || disabled || editing}
            onClick={() => openEditor(harness === 'pi' ? { kind: 'choose' } : { kind: 'third-party' })}>添加连接</Button>}>
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : `安装 ${label} 后可${harness === 'pi' ? '配置 API Key' : '登录订阅账号或配置兼容网关'}。`}</Empty> : <>
            {harness === 'claude' ? claudePanel(refreshModels) : <PiAuthorizations authorizations={props.piAuthorizations} loading={modelRead.loading}
              onUpdate={onSetProviderKey && !disabled && !editing ? provider => openEditor({ kind: 'provider-key', provider }) : undefined} />}
            {editor?.kind === 'choose' && <section className="pf-settings-connection-editor" aria-label="选择连接方式">
              <PageHead title="添加连接" description="选择 Pi 使用的授权方式。" />
              <div className="pf-settings-choices">
                <button type="button" className="pf-settings-choice" disabled={!onAddConnection} onClick={() => openEditor({ kind: 'third-party' })}>
                  <Icon name="link" /><span><strong>第三方 API</strong><small>自填接口地址 · OpenAI 兼容</small></span><Icon name="arrow" />
                </button>
                <button type="button" className="pf-settings-choice" disabled={!onSetProviderKey} onClick={() => openEditor({ kind: 'provider-key' })}>
                  <Icon name="key" /><span><strong>预设服务商 API Key</strong><small>地址和协议已预设，使用自己的 API Key</small></span><Icon name="arrow" />
                </button>
              </div>
              <div className="pf-settings-connection-form-actions"><Button onClick={() => setEditor(undefined)}>取消</Button></div>
            </section>}
            {authRows.map(connection => {
              const editable = isEditableConnection(connection) ? connection : undefined;
              return <div className="pf-settings-harness-line" key={connection.id}>
                <div className="pf-settings-grow">
                  <div className="pf-settings-harness-connection-name">{connection.name}{connection.status && <Badge status={connection.status} />}</div>
                  <p className="pf-settings-muted">{editable ? protocolLabels[editable.protocol] : authLabels[connection.authentication]}
                    {editable?.protocol === 'anthropic-messages' && <> · <code>settings.json</code></>}
                    {connection.address && <> · <code>{connection.address}</code></>}
                    {editable && ` · ${editable.hasApiKey ? '已配置 API Key' : '待配置 API Key'}`}</p>
                  {connection.lastCheck && <small>最近核验：{new Date(connection.lastCheck).toLocaleString('zh-CN')}</small>}
                </div>
                {editable && <div className="pf-settings-actions">
                  <Button icon="refresh" disabled={!onTestConnection || disabled || editing}
                    onClick={() => onTestConnection && run('auth', () => onTestConnection({ id: editable.id, version: editable.version }), undefined, '连接配置已核验')}>核验配置</Button>
                  <Button disabled={!onEditConnection || disabled || editing} onClick={() => openEditor({ kind: 'third-party', current: editable })}>编辑连接</Button>
                </div>}
              </div>;
            })}
            {editor?.kind === 'third-party' && <ConnectionForm key={editor.current?.id ?? 'new'} current={editor.current} defaultProtocol={protocols[harness]}
              workstation={workstation?.name} disabled={disabled || !(editor.current ? onEditConnection : onAddConnection)} pending={action.pending}
              error={actionSection === 'auth' ? action.error : ''} onSave={saveConnection}
              onCancel={() => { setEditor(undefined); action.clearError(); }} />}
            {editor?.kind === 'provider-key' && <ProviderKeyForm key={editor.provider ?? 'new'} provider={editor.provider}
              authorizations={props.piAuthorizations} disabled={disabled || !onSetProviderKey} pending={action.pending}
              error={actionSection === 'auth' ? action.error : ''} onSave={saveProviderKey}
              onCancel={() => { setEditor(undefined); action.clearError(); }} />}
            {(!editor || editor.kind === 'choose') && actionSection === 'auth' && action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
          </>}
        </HarnessSection>
        <HarnessSection title="模型列表管理" className="pf-settings-models" description={!blocked && (catalog || configuredGroups.length) ?
          `${modelCount} 个模型 · ${configuredGroups.length} 个已配置连接` : undefined} actions={!blocked && onRefreshSettings &&
          <Button icon="refresh" disabled={disabled || modelsLoading} onClick={refreshModels}>刷新模型列表</Button>}>
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : '安装后可查看和管理模型。'}</Empty> : <>
            {modelsLoading && <p className="pf-settings-muted" role="status">正在读取模型目录…</p>}
            {props.modelConnectionsError && <p className="pf-settings-error" role="alert">无法读取已配置连接。{props.modelConnectionsError}</p>}
            {!modelsLoading && (modelsError ? <p className="pf-settings-error" role="alert">无法读取 {label} 模型目录。{modelsError}</p> : <>
              {modelsIssue && <p className="pf-settings-muted">{modelsIssue}</p>}
              {catalog?.length === 0 && (!modelsIssue || harness === 'pi') && <Empty>{label} 未返回可用的原生模型。</Empty>}
              {!catalog && !modelsIssue && <Empty>工作站未返回 {label} 原生模型目录。</Empty>}
            </>)}
            {configuredGroups.map(({ connection, managedPi, models }) => {
              const addingModel = managedPi && managedPi === modelEditor;
              return <ModelGroup key={connection.id} title={connection.name} scope="已配置连接" count={models.length} managed
                actions={managedPi && onAddModel && !addingModel && <Button icon="plus" disabled={disabled || editing}
                  onClick={() => { setModelEditorId(managedPi.id); action.clearError(); }}>添加模型</Button>}>
                {models.length ? models.map(model => {
                  const target = JSON.stringify([connection.id, model.id]);
                  const enabled = model.enabled !== false;
                  return <ModelRow key={model.id} model={model} disabled={disabled || editing}
                    error={actionSection === 'models' && modelTarget === target ? action.error : undefined}
                    saveMetadata={managedPi && onSetModelMetadata && enabled ? (metadata, onSaved) => run('models', async () => {
                      await onSetModelMetadata({ id: managedPi.id, version: managedPi.version, modelId: model.id, ...metadata });
                      onSaved();
                      refreshModels();
                    }, target, `${model.name} 的参数已保存`) : undefined}
                    toggle={managedPi && onSetModelEnabled ? () => run('models', async () => {
                      await onSetModelEnabled({ id: managedPi.id, version: managedPi.version, modelId: model.id, enabled: !enabled });
                      refreshModels();
                    }, target, enabled ? `已停用 ${model.name}` : `已启用 ${model.name}`) : undefined} />;
                }) : <Empty>此连接尚未添加模型。</Empty>}
                {addingModel && <form className="pf-settings-connection-editor" aria-label="添加模型" onSubmit={saveModel}>
                  <label>模型 ID<input name="modelId" required maxLength={160} disabled={disabled || !onAddModel}
                    placeholder="例如 team-chat" autoFocus /></label>
                  {actionSection === 'models' && action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
                  <div className="pf-settings-connection-form-actions">
                    <Button disabled={action.pending} onClick={() => { setModelEditorId(undefined); action.clearError(); }}>取消</Button>
                    <Button type="submit" kind="primary" disabled={disabled || !onAddModel}>添加模型</Button>
                  </div>
                </form>}
              </ModelGroup>;
            })}
            {nativeGroups.map(({ provider, models }) => <ModelGroup key={provider ?? ''} title={provider} scope={`${label} 原生目录`} count={models.length}>
              {models.map(model => <ModelRow key={model.id} model={model} disabled={disabled} />)}
            </ModelGroup>)}
            {!modelEditor && !modelTarget && actionSection === 'models' && action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
          </>}
        </HarnessSection>
        <HarnessSection title="默认值" className="pf-settings-harness-defaults">
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : '安装后可设置新会话的模型、权限和 Effort。'}</Empty> : <>
            {sessionDefaultsRead?.loading && <p className="pf-settings-muted" role="status">正在读取会话默认值…</p>}
            {sessionDefaultsRead?.error && <p className="pf-settings-error" role="alert">无法读取会话默认值。{sessionDefaultsRead.error}</p>}
            {defaults ? <HarnessDefaults values={defaults} connections={authRows}
              disabled={disabled || editing || Boolean(sessionDefaultsRead?.loading || sessionDefaultsRead?.error)}
              onChange={onChangeHarnessDefault && (change => run('defaults', () => onChangeHarnessDefault(change), undefined, '默认值已保存'))} /> :
              !sessionDefaultsRead?.loading && <Empty>默认模型、权限与 Effort 尚未加载。</Empty>}
          </>}
          {actionSection === 'defaults' && action.error && <p className="pf-settings-error" role="alert">{action.error}</p>}
        </HarnessSection>
      </section>
    </div>
  </>;
}

function HarnessSection({ title, description, actions, children, className }: {
  title: string; description?: string; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  const titleId = useId();
  return <section className={className} aria-labelledby={titleId}>
    <div className="pf-settings-section-head">
      <div><h3 id={titleId}>{title}</h3>{description && <p className="pf-settings-muted">{description}</p>}</div>
      {actions}
    </div>
    {children}
  </section>;
}

function HarnessInstallation({ harness, setup, connected }: { harness: Harness; setup: SettingsViewProps['harnessSetup']; connected: boolean }) {
  const label = harnessLabel(harness);
  const { state, version, error } = installationState(setup, harness);
  const update = state === 'ready' ? setup?.update : undefined;
  const updating = setup?.updating?.includes(harness);
  const feedback = setup?.updateFeedback?.[harness];
  const refresh = !update && !updating && (setup?.rows?.length || setup?.loading || setup?.readError) ? setup.refresh : undefined;
  const install = !updating && (state === 'missing' || state === 'failed') ? setup?.install : undefined;
  const tone = state === 'ready' ? 'green' : state === 'missing' || state === 'failed' ? 'amber' : undefined;
  return <>
    <div className="pf-settings-harness-line">
      <div className="pf-settings-harness-install-copy">
        <span className="pf-settings-badge" data-tone={tone} role="status">{updating ? '更新中…' : state ? installationLabels[state] : setup?.loading ? '正在检查安装状态…' : '暂无安装状态'}
          {(state === 'ready' || updating) && version ? ` · ${version}` : ''}</span>
        {state === 'ready' && <p className="pf-settings-muted">{harness === 'pi' ? '多服务商 API 与兼容网关' : 'Anthropic 订阅登录与兼容网关'}</p>}
        {state === 'missing' && <p className="pf-settings-muted">当前工作站未检测到 {label}。</p>}
      </div>
      {(update || updating || refresh || install) && <div className="pf-settings-actions">
        {(update || updating) && <Button icon="refresh" disabled={!connected || updating || setup?.checking} onClick={() => update?.(harness)}>
          更新
        </Button>}
        {refresh && <Button icon="refresh" disabled={!connected || setup?.checking} onClick={refresh}>
          {setup?.checking ? '正在检查…' : '检查安装状态'}
        </Button>}
        {install && <Button kind="primary" disabled={!connected} onClick={() => install(harness)}>
          {state === 'failed' ? `重试安装 ${label}` : `初始化 ${label}`}
        </Button>}
      </div>}
    </div>
    {setup?.readError && <p className="pf-settings-error" role="alert">无法检查 Harness 安装状态。{setup.readError}</p>}
    {feedback?.kind === 'failed' && <p className="pf-settings-error" role="alert">
      {state === 'ready' ? '更新失败，当前版本仍可用。' : '更新失败。'}{feedback.error}
    </p>}
    {feedback?.kind === 'unknown' && <p className="pf-settings-error" role="alert">无法确认更新结果。{feedback.error}</p>}
    <div aria-live="polite">
      {feedback?.kind === 'updated' && <p className="pf-settings-muted">更新完成。</p>}
      {feedback?.kind === 'up-to-date' && <p className="pf-settings-muted">没有可用更新。</p>}
    </div>
    {state === 'failed' && error && feedback?.kind !== 'failed' && <p className="pf-settings-error" role="alert">{error}</p>}
  </>;
}

function Badge({ status }: { status: NonNullable<SettingsModelConnection['status']> }) {
  return <span className="pf-settings-badge" data-tone={status.tone}>{status.label}</span>;
}

function PiAuthorizations({ authorizations, loading, onUpdate }: {
  authorizations: SettingsViewProps['piAuthorizations']; loading?: boolean; onUpdate?: (provider: string) => void;
}) {
  return <div>
    <p className="pf-settings-muted">Pi 原生服务商授权记录在 <code>auth.json</code>。OAuth 登录由 Pi 管理。</p>
    {authorizations?.length ? authorizations.map(({ provider, method }) => <div key={provider} className="pf-settings-harness-line">
      <div className="pf-settings-grow pf-settings-harness-connection-name">{providerLabel(provider)}<Badge status={{ label: piAuthMethods[method] }} /></div>
      {method === 'api-key' && onUpdate && <div className="pf-settings-actions">
        <Button aria-label={`更新 ${providerLabel(provider)} API Key`} onClick={() => onUpdate(provider)}>更新 API Key</Button>
      </div>}
    </div>) : !loading && <Empty>{authorizations ? 'Pi 尚未记录原生服务商授权。' : '工作站未返回 Pi 原生授权状态。'}</Empty>}
  </div>;
}

function HarnessDefaults({ values, connections, disabled, onChange }: {
  values: SettingsHarnessDefaults;
  connections: readonly SettingsModelConnection[];
  disabled: boolean;
  onChange?: (change: SettingsHarnessChange) => void;
}) {
  const connectionNames = new Map(connections.map(row => [row.id, row.name]));
  const modelOptions = values.modelOptions?.map(option => ({
    ...option, label: option.label.replace(generatedProviderInLabel, (_, id: string) => ` · ${connectionNames.get(id) ?? '已配置连接'}`),
  }));
  const fields = [
    { field: 'model', label: '新会话默认模型', options: modelOptions, description: undefined, unavailable: '目录未报告可用模型。' },
    { field: 'permission', label: '新会话默认权限', options: values.permissionOptions, description: values.permissionDescription,
      unavailable: '当前运行时未报告可选的权限档。' },
    { field: 'effort', label: '新会话默认 Effort', options: values.effortOptions, description: values.effortDescription,
      unavailable: '所选模型没有可用的 Effort 档位。' },
  ] as const;
  return <div className="pf-settings-default-fields">
    {fields.map(({ field, label, options, description, unavailable }) => {
      const value = values[field];
      if (!options?.length) return <div key={field} className="pf-settings-default-readonly">
        <div>{label}{value && <span>{field === 'effort' ? effortLabels.get(value) ?? value : value}</span>}</div>
        <p className="pf-settings-muted">{description ?? unavailable}</p>
      </div>;
      const hasAlternative = options.some(option => option.value !== value);
      return <Row key={field} label={label} description={description ?? (!hasAlternative && onChange ? '当前只有这一项可用。' : undefined)}>
        <Select label={label} value={value} options={options} disabled={disabled || !hasAlternative}
          onChange={onChange && (next => onChange({ harness: values.harness, field, value: next }))} />
      </Row>;
    })}
    {!onChange && !disabled && <p className="pf-settings-muted">此处显示原生运行时报告的默认值。当前工作站需要通过 Harness 配置修改。</p>}
  </div>;
}

function ModelGroup({ title, scope, count, managed, actions, children }: {
  title?: string; scope: string; count: number; managed?: boolean; actions?: ReactNode; children: ReactNode;
}) {
  return <section className="pf-settings-model-group" data-managed={managed || undefined} aria-label={title ? `${scope} · ${title}` : scope}>
    <header className="pf-settings-model-group-head">
      <span className="pf-settings-tile"><Icon name={managed ? 'link' : 'grid'} /></span>
      <div className="pf-settings-model-group-title">
        {title && <p>{scope}</p>}
        <h4>{title ?? scope}</h4>
      </div>
      <span className="pf-settings-model-count">{count} 个模型</span>
      {actions && <div className="pf-settings-model-group-actions">{actions}</div>}
    </header>
    <div className="pf-settings-model-list">{children}</div>
  </section>;
}

function ModelRow({ model, disabled, toggle, saveMetadata, error }: {
  model: SettingsModel & { configured?: SettingsModel };
  disabled: boolean;
  toggle?: () => void;
  saveMetadata?: (metadata: SettingsModelMetadata, onSaved: () => void) => void;
  error?: string;
}) {
  const reasoning = model.reasoning === true ? '支持推理' : model.reasoning === false ? '不支持推理' : '推理能力未知';
  const reportedEfforts = model.reasoning === false ? undefined : model.efforts;
  const toggleLabel = model.enabled === false ? '启用' : '停用';
  return <div className="pf-settings-model-row" data-enabled={model.enabled !== false}>
    <details>
      <summary>
        <Icon name="chevron" />
        <span className="pf-settings-model-name"><strong>{model.name}</strong>{model.id !== model.name && <small><code>{model.id}</code></small>}</span>
        <Badge status={{ label: reasoning, tone: model.reasoning === true ? 'blue' : undefined }} />
        {model.enabled === false && <Badge status={{ label: '已停用', tone: 'amber' }} />}
      </summary>
      <div className="pf-settings-model-metadata">
        {saveMetadata && model.configured ? <ModelMetadataForm key={JSON.stringify(model.configured)} model={model} configured={model.configured}
          disabled={disabled} onSave={saveMetadata} /> : <dl className="pf-settings-model-fields">
          <div><dt>上下文长度（tokens）</dt><dd>{model.contextTokens?.toLocaleString('zh-CN') ?? '未知'}</dd></div>
          <div><dt>图片输入</dt><dd>{model.imageInput === true ? '支持' : model.imageInput === false ? '不支持' : '未知'}</dd></div>
          {(model.inputPrice !== undefined || model.outputPrice !== undefined) && <>
            <div><dt>输入价格（USD／百万 tokens）</dt><dd>{model.inputPrice ?? '未知'}</dd></div>
            <div><dt>输出价格（USD／百万 tokens）</dt><dd>{model.outputPrice ?? '未知'}</dd></div>
          </>}
          <div className="pf-settings-efforts"><dt>思考档位</dt><dd>
            {reportedEfforts?.length ? <ul aria-label="目录报告的思考档位">{reportedEfforts.map(level =>
              <li key={level} className="pf-settings-badge" data-tone="blue">{effortLabels.get(level) ?? level}</li>)}</ul> :
              model.reasoning === false ? '此模型不支持推理。' : reportedEfforts ? '目录未报告可用档位。' : '档位未知。'}
          </dd></div>
        </dl>}
        {model.enabled === false && <p className="pf-settings-muted">已停用的模型不会出现在会话模型选择和默认值中。启用后可修改参数。</p>}
      </div>
    </details>
    {toggle && <Button disabled={disabled} aria-label={`${toggleLabel} ${model.name}`} onClick={toggle}>{toggleLabel}</Button>}
    {error && <p className="pf-settings-error pf-settings-model-error" role="alert">{error}</p>}
  </div>;
}

const metadataNumbers = {
  contextTokens: { label: '上下文长度（tokens）', min: 1, step: '1', max: 100_000_000, error: '上下文长度须为正整数，或留空。' },
  inputPrice: { label: '输入价格（USD／百万 tokens）', min: 0, step: 'any', max: 1_000_000, error: '输入价格须为非负数，或留空。' },
  outputPrice: { label: '输出价格（USD／百万 tokens）', min: 0, step: 'any', max: 1_000_000, error: '输出价格须为非负数，或留空。' },
} as const;
type MetadataNumber = keyof typeof metadataNumbers;

/** Edits the values written in Pi's models.json. Empty fields and efforts null fall back to Pi's defaults. */
function ModelMetadataForm({ model, configured, disabled, onSave }: {
  model: SettingsModel;
  configured: SettingsModel;
  disabled: boolean;
  onSave: (metadata: SettingsModelMetadata, onSaved: () => void) => void;
}) {
  const initial = {
    contextTokens: configured.contextTokens?.toString() ?? '', inputPrice: configured.inputPrice?.toString() ?? '',
    outputPrice: configured.outputPrice?.toString() ?? '', imageInput: configured.imageInput === undefined ? '' : String(configured.imageInput),
    // null: models.json sets no reasoning, so Pi's default applies. reasoning false is the empty list.
    efforts: configured.reasoning === undefined ? null : [...configured.efforts ?? []] as readonly string[] | null,
  };
  const [draft, setDraft] = useState(initial);
  const [problem, setProblem] = useState('');
  const id = useId();
  const sameEfforts = draft.efforts === null || initial.efforts === null ? draft.efforts === initial.efforts :
    draft.efforts.length === initial.efforts.length && draft.efforts.every(level => initial.efforts?.includes(level));
  const changed = (Object.keys(metadataNumbers) as MetadataNumber[]).some(field => draft[field].trim() !== initial[field]) ||
    draft.imageInput !== initial.imageInput || !sameEfforts;

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled || !changed) return;
    const patch: SettingsModelMetadata = {};
    for (const field of Object.keys(metadataNumbers) as MetadataNumber[]) {
      const raw = draft[field].trim();
      if (raw === initial[field]) continue;
      const { min, max, step, error } = metadataNumbers[field];
      const value = raw === '' ? null : Number(raw);
      if (value !== null && (!Number.isFinite(value) || value < min || value > max || (step === '1' && !Number.isSafeInteger(value)))) {
        setProblem(error);
        return;
      }
      patch[field] = value;
    }
    if (draft.imageInput !== initial.imageInput) patch.imageInput = draft.imageInput ? draft.imageInput === 'true' : null;
    if (!sameEfforts) patch.efforts = draft.efforts && piEffortOrder.filter(level => draft.efforts?.includes(level));
    setProblem('');
    onSave(patch, () => setDraft(initial));
  }

  return <form className="pf-settings-model-form" aria-label={`${model.name} · 模型参数`} noValidate onSubmit={submit}>
    <div className="pf-settings-model-fields">
      {(['contextTokens', 'imageInput', 'inputPrice', 'outputPrice'] as const).map(field => {
        if (field === 'imageInput') return <label key={field} className="pf-settings-field">图片输入<Select label="图片输入"
          value={draft.imageInput} options={imageOptions} disabled={disabled} onChange={imageInput => setDraft({ ...draft, imageInput })} /></label>;
        const { label, min, step } = metadataNumbers[field];
        const fallback = field === 'contextTokens' && model.contextTokens && !configured.contextTokens ? `Pi 当前 ${model.contextTokens.toLocaleString('zh-CN')}` : '未知';
        return <label key={field} className="pf-settings-field">{label}<input type="number" min={min} step={step} inputMode="decimal"
          value={draft[field]} placeholder={fallback} disabled={disabled} onChange={event => setDraft({ ...draft, [field]: event.target.value })} /></label>;
      })}
    </div>
    <fieldset className="pf-settings-effort-options" disabled={disabled} aria-describedby={`${id}-efforts`}>
      <legend>思考档位 <small>全不选表示不支持推理</small></legend>
      <label className="pf-settings-effort-default"><input type="checkbox" checked={draft.efforts === null}
        onChange={event => setDraft({ ...draft, efforts: event.target.checked ? null : [] })} />沿用 Pi 默认</label>
      {piEffortOrder.map(level => <label key={level}><input type="checkbox" checked={draft.efforts?.includes(level) ?? false}
        onChange={event => setDraft({ ...draft, efforts: event.target.checked ? [...draft.efforts ?? [], level] : (draft.efforts ?? []).filter(item => item !== level) })} />
        {effortLabels.get(level) ?? level}</label>)}
      <small id={`${id}-efforts`}>写入 Pi 的 <code>reasoning</code> 与 <code>thinkingLevelMap</code>；沿用 Pi 默认时两项都不写。极高、最高以档位名发送给服务商。</small>
    </fieldset>
    {problem && <p className="pf-settings-error" role="alert">{problem}</p>}
    <div className="pf-settings-connection-form-actions">
      {changed && <Button disabled={disabled} onClick={() => { setDraft(initial); setProblem(''); }}>还原</Button>}
      <Button type="submit" kind="primary" disabled={disabled || !changed}>保存模型参数</Button>
    </div>
  </form>;
}
