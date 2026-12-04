import { useEffect, useId, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { ErrorDetail } from '../ui/index.ts';
import { useSettingsFeedback } from './feedback.tsx';
import { installationLabels } from '../useHarnessSetup.ts';
import { FailureReason } from '../ReadFailure.tsx';
import { harnessLabel } from '../../shared/contract.ts';
import type { Harness, PiExtensionsState } from '../../shared/contract.ts';
import { AddConnection, ConnectionCard, ConnectionModelPicker } from './ConnectionForm.tsx';
import { isEditableConnection, providerLabel } from './connection-types.ts';
import type { EditableConnection } from './connection-types.ts';
import { GroupField, GroupSelect, InlineField, InlineGroup, InlineSecret, InlineSelect, InlineStatus, InlineSwitch, useInlineGroup,
  useInstant } from './inline.tsx';
import type { SettingsCatalogModel, SettingsHarnessChange, SettingsHarnessDefaults, SettingsModel, SettingsModelConnection,
  SettingsModelMetadata, SettingsViewProps } from './types.ts';
import { Button, Empty, Icon, PageHead, useSettingsAction } from './ui.tsx';
import { invalidateSessionOptions } from '../useSessionOptions.ts';
import { SettingsSubagents } from './SettingsSubagents.tsx';

export const harnesses: readonly Harness[] = ['pi', 'claude'];
const piAuthMethods = { 'api-key': 'API Key', oauth: 'OAuth 登录', unknown: '授权方式未知' };
export const effortLabels = new Map(Object.entries({ off: '关闭', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高', max: '最高' }));
const piEffortOrder = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const imageOptions = [{ value: '', label: '未知' }, { value: 'true', label: '支持' }, { value: 'false', label: '不支持' }];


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
  // Every saved third-party connection is editable: the host's connection list holds no other (workstation-connections-client.ts).
  const configuredGroups = rows.filter(isEditableConnection).flatMap(connection => {
    const managedPi = harness === 'pi' ? connection : undefined;
    const entries = byProvider.get(connection.id);
    const models = connection.models?.map(model => {
      const entry = entries?.get(model.id);
      entries?.delete(model.id);
      return { ...configuredModel(model, entry), configured: model };
    }) ?? [];
    return managedPi || models.length ? [{ connection, managedPi, models }] : [];
  });
  const nativeGroups = [...byProvider].flatMap(([provider, entries]) => {
    const models = [...entries.values()];
    return models.length ? [{ provider, title: models[0].providerName ?? provider, models }] : [];
  });
  return { configuredGroups, nativeGroups };
}

/**
 * A harness's install as the pages show it. The host reports an update in progress as `installing` (harnesses.ts):
 * the installed version stays usable meanwhile, so it reads `ready` with `updating`.
 */
export function installationState(setup: SettingsViewProps['harnessSetup'], harness: Harness) {
  const row = setup?.rows?.find(item => item.id === harness);
  const error = setup?.installErrors?.[harness];
  const updating = Boolean(setup?.updating?.includes(harness));
  const state = setup?.pending?.includes(harness) ? 'installing' : error ? 'failed' : updating ? 'ready' : row?.state;
  return { state, updating, version: row?.version, error: error ?? row?.error, detail: error ? undefined : row?.detail,
    startedAt: row?.state === 'installing' ? row.startedAt : undefined };
}

/** Seconds since `startedAt`, ticking each second while there is one. */
function useElapsed(startedAt?: number) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);
  return startedAt === undefined ? undefined : Math.max(0, Math.floor((now - startedAt) / 1000));
}

/** The npm registry select's 「自定义地址…」: it opens the address field and is never a saved choice. */
const newRegistryAddress = 'new-address';

function registryHost(url: string) {
  try { return new URL(url).host || url; } catch { return url; }
}

/**
 * The host's npm registry for installing and updating Pi and Claude Code: one for the host, so both harness pages show
 * it. npmmirror by default, the official registry, or an https address of the owner's; the host checks each harness's
 * own package against the official registry either way. `select` sits in the install line left of its button, the
 * address in use in its tooltip and description, and is disabled while an install or update runs (`busy`). `below` goes
 * under that line: 「自定义地址…」's address field — it saves nothing until Enter; ×, Esc or leaving it closes it — and
 * a refused choice.
 */
function useNpmRegistry(setup: SettingsViewProps['harnessSetup'], connected: boolean, busy: boolean): { select?: ReactNode; below?: ReactNode } {
  const registry = setup?.registry;
  const write = setup?.setRegistry;
  const [editing, setEditing] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  // Only a named registry saves on change; 「自定义地址…」 never reaches it, so no check shows before a save.
  const choice = useInstant<string | undefined>(registry?.choice, write && (async next => { await write(next ?? ''); }));
  useEffect(() => setEditing(false), [registry?.choice, registry?.url]);
  if (!registry || !write) return {};
  const open = editing && !busy;
  const options = [
    { value: 'npmmirror', label: 'npmmirror 国内镜像（默认）' },
    { value: 'npmjs', label: '官方 registry.npmjs.org' },
    ...registry.choice === 'custom' ? [{ value: 'custom', label: `自定义：${registryHost(registry.url)}` }] : [],
    { value: newRegistryAddress, label: '自定义地址…' },
  ];
  return {
    select: <span className="pf-inline-control pf-inline-instant pf-settings-npm-registry">
      <InlineStatus phase={choice.phase} />
      <select ref={select} className="pf-inline-select" aria-label="npm 源" value={open ? newRegistryAddress : choice.value}
        title={`当前：${registry.url}（主机共用：Pi 和 Claude Code 从这里安装和更新，主包会与官方源核对）`}
        disabled={!connected || busy} onChange={event => {
          const next = event.target.value;
          choice.clearError();
          setEditing(next === newRegistryAddress);
          // 'custom' is the saved address itself: nothing to save.
          if (next !== newRegistryAddress && next !== 'custom') choice.change(next);
        }}>
        {options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
      </select>
    </span>,
    below: <>
      {open && <InlineField adding autoFocus label="自定义 npm 源地址" value={registry.choice === 'custom' ? registry.url : ''}
        type="url" inputMode="url" mono placeholder="https://npm.example.com/"
        validate={value => /^https:\/\/\S+$/i.test(value) ? undefined : '请填写 https 开头的 npm 源地址（不含用户名和密码）。'}
        onSave={connected ? async value => { await write(value); setEditing(false); } : undefined}
        onCancel={left => { setEditing(false); if (!left) select.current?.focus(); }} />}
      {choice.error && <p className="pf-settings-error" role="alert">{choice.error}</p>}
    </>,
  };
}

/**
 * Why an install or update failed, in the host's one line, and 「复制详情」 for the rest it reported (the failed step, its
 * error and the end of npm's output, credentials masked): what the owner sends when asking why.
 */
function InstallFailure({ reason, detail, alert }: { reason?: string; detail?: string; alert?: boolean }) {
  return <FailureReason failure={reason ? { reason, detail } : undefined} className="pf-settings-failure" alert={alert} />;
}

/**
 * `active`: the Harness page is the one shown (Settings keeps it mounted while another page is). `claudePanel`: Claude
 * Code's login, kept mounted while Claude Code is installed and hidden unless it is `shown`.
 */
export function SettingsModels({ props, active, claudePanel }: {
  props: SettingsViewProps; active: boolean; claudePanel: (onAuthenticated: () => void, shown: boolean) => ReactNode;
}) {
  const [harness, setHarness] = useState<Harness>('pi');
  // The saved connection whose 「添加模型」 picker is open.
  const [picking, setPicking] = useState<string>();
  const [testing, setTesting] = useState<string>();
  const detailId = useId();
  const test = useSettingsAction();
  const modelRefresh = useSettingsAction();
  const { notify } = useSettingsFeedback();
  const { workstation, harnessSetup: setup, onAddConnection, onEditConnection, onRemoveConnection, onTestConnection, onSetProviderKey, onProbeModels,
    onSetModels, onSetModelEnabled, onSetModelMetadata, onChangeHarnessDefault, onRefreshSettings, sessionDefaultsRead } = props;
  const label = harnessLabel(harness);
  const { state } = installationState(setup, harness);
  const claudeReady = installationState(setup, 'claude').state === 'ready';
  // The installs are read again on entering this page, and whenever the window gets the focus back (say after installing
  // in a terminal); an install in progress polls by itself (useHarnessSetup). The settings dialog is modal: focus never
  // comes back into it from the page.
  const refreshSetup = useRef(setup?.refresh);
  refreshSetup.current = setup?.refresh;
  useEffect(() => {
    if (!active) return;
    const refresh = () => refreshSetup.current?.();
    refresh();
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [active]);
  const waiting = Boolean(!state && setup?.loading);
  const blocked = waiting || Boolean(state && state !== 'ready');
  const rows = props.connections?.filter(row => row.harness === harness) ?? [];
  const authRows = rows.filter(isEditableConnection);
  const hasGateway = harness === 'claude' && authRows.length > 0;
  const catalog = props.harnessCatalogs?.[harness];
  const { configuredGroups, nativeGroups } = groupModels(harness, catalog ?? [], rows);
  const modelCount = [...configuredGroups, ...nativeGroups].reduce((total, group) => total + group.models.length, 0);
  const modelRead = props.polyforgeSettingsRead;
  const modelsLoading = modelRead?.loading || modelRefresh.pending;
  const modelsIssue = harness === 'pi' ? props.issues?.models : props.issues?.claudeModels;
  const modelsError = modelRead?.error || modelRefresh.error;
  const defaults = props.harnessDefaults?.find(row => row.harness === harness);
  const disabled = !workstation?.connected;

  function selectHarness(next: Harness) {
    if (next === harness) return;
    setHarness(next);
    setPicking(undefined);
    test.clearError();
  }

  function refreshModels() {
    invalidateSessionOptions();
    if (onRefreshSettings) void modelRefresh.run(onRefreshSettings);
  }

  /** A write through the host: on success the catalog and every session's model choice are read again, and the footer says so. */
  function saved<T>(write: ((input: T) => void | Promise<void>) | undefined, done: (input: T) => string) {
    return write && (async (input: T) => {
      await write(input);
      refreshModels();
      notify(done(input));
    });
  }

  function runTest(connection: EditableConnection) {
    if (!onTestConnection) return;
    setTesting(connection.id);
    void test.run(async () => {
      await onTestConnection({ id: connection.id, version: connection.version });
      notify('连接配置已核验');
    });
  }

  const addConnection = saved(onAddConnection, () => '连接已添加');
  const editConnection = saved(onEditConnection, () => '连接已保存');
  const removeConnection = saved(onRemoveConnection, () => '连接已删除');
  const setProviderKey = saved(onSetProviderKey, input => `${providerLabel(input.provider)} API Key 已保存`);
  return <>
    <PageHead title="Harness" description="安装、登录与模型写在此主机上 Pi / Claude Code 自己的配置里，不经 Polyforge 直接使用它们时也生效。" />
    <div className="pf-settings-split pf-settings-harness-split">
      <nav className="pf-settings-harness-list" aria-label="Harness 列表">
        {harnesses.map(id => {
          const { state: status, updating } = installationState(setup, id);
          const name = harnessLabel(id);
          return <button key={id} type="button" className="pf-settings-list-row" aria-label={name}
            aria-controls={detailId} aria-pressed={harness === id} onClick={() => selectHarness(id)}>
            <span className="pf-settings-tile"><Icon name={id === 'pi' ? 'terminal' : 'spark'} /></span>
            <span className="pf-settings-grow">{name}{updating ? <small>更新中…</small>
              : status && status !== 'ready' && <small>{installationLabels[status]}</small>}</span>
          </button>;
        })}
      </nav>
      <section id={detailId} className="pf-settings-harness-detail" aria-label="Harness 详情" data-harness={harness}>
        <HarnessSection title="安装状态">
          <HarnessInstallation harness={harness} setup={setup} connected={Boolean(workstation?.connected)}
            extensions={harness === 'pi' ? setup?.piExtensions : undefined} />
        </HarnessSection>
        <HarnessSection title="授权状态（登录）">
          {claudeReady && claudePanel(refreshModels, harness === 'claude')}
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : `安装 ${label} 后可${harness === 'pi' ? '配置 API Key' : '登录或配置网关'}`}</Empty> : <>
            {harness === 'pi' && <PiAuthorizations authorizations={props.piAuthorizations} loading={modelRead?.loading}
              onUpdate={!disabled ? setProviderKey : undefined} />}
            {authRows.map(connection => <ConnectionCard key={connection.id} connection={connection} harness={harness} disabled={disabled}
              badge={connection.status && <Badge status={connection.status} />} onEdit={editConnection}
              onRemove={removeConnection && (() => removeConnection({ id: connection.id, version: connection.version }))} test={{
                pending: test.pending && testing === connection.id, error: testing === connection.id ? test.error : undefined,
                run: onTestConnection && (() => runTest(connection)) }} />)}
            {!hasGateway && <AddConnection key={harness} harness={harness} disabled={disabled} authorizations={props.piAuthorizations}
              onAdd={addConnection} onSetProviderKey={harness === 'pi' ? setProviderKey : undefined} onProbe={onProbeModels} />}
          </>}
        </HarnessSection>
        <HarnessSection title="模型列表管理" className="pf-settings-models" description={!blocked && (catalog || configuredGroups.length) ?
          `${modelCount} 个模型 · ${configuredGroups.length} 个已配置连接` : undefined} actions={!blocked && onRefreshSettings &&
          <Button icon={<Icon name="refresh" />} disabled={disabled || modelsLoading} onClick={refreshModels}>刷新模型列表</Button>}>
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : '安装后可管理模型'}</Empty> : <>
            {modelsLoading && <p className="pf-settings-muted" role="status">正在读取模型目录…</p>}
            {props.modelConnectionsError && <ErrorDetail className="pf-settings-error" detail={props.modelConnectionsError}>无法读取已配置连接，请刷新模型列表。</ErrorDetail>}
            {!modelsLoading && (modelsError ? <ErrorDetail className="pf-settings-error" detail={modelsError}>无法读取 {label} 模型目录，请刷新模型列表。</ErrorDetail> : <>
              {modelsIssue && <p className="pf-settings-muted">{modelsIssue}</p>}
              {harness === 'claude' && Boolean(catalog?.length) && <p className="pf-settings-muted">
                Claude Code 的模型参数由它自己决定，此处只读；思考档位在会话中选择，新会话的默认档位在下方「默认值」中设置。</p>}
              {catalog?.length === 0 && (!modelsIssue || harness === 'pi') && <Empty>暂无 {label} 原生模型</Empty>}
              {!catalog && !modelsIssue && <Empty>主机未返回 {label} 原生模型目录。</Empty>}
            </>)}
            {configuredGroups.map(({ connection, managedPi, models }) => {
              const open = Boolean(managedPi) && picking === connection.id;
              return <ModelGroup key={connection.id} title={connection.name} scope="已配置连接" count={models.length} managed
                actions={managedPi && onSetModels && <Button icon={<Icon name={open ? 'chevron' : 'plus'} />} aria-expanded={open}
                  disabled={disabled} onClick={() => setPicking(open ? undefined : connection.id)}>添加模型</Button>}>
                {open && managedPi && <ConnectionModelPicker connection={managedPi} disabled={disabled} onProbe={onProbeModels}
                  onSetModels={onSetModels} onSaved={message => { refreshModels(); notify(message); }} />}
                {models.length ? models.map(model => {
                  const enabled = model.enabled !== false;
                  const ref = managedPi && { id: managedPi.id, version: managedPi.version, modelId: model.id };
                  return <ModelRow key={model.id} model={model} harness={harness} disabled={disabled}
                    saveMetadata={ref && onSetModelMetadata && enabled ? saved(async (metadata: SettingsModelMetadata) =>
                      onSetModelMetadata({ ...ref, ...metadata }), () => `${model.name} 的参数已保存`) : undefined}
                    setEnabled={ref && onSetModelEnabled ? saved(async (next: boolean) => onSetModelEnabled({ ...ref, enabled: next }),
                      next => next ? `已启用 ${model.name}` : `已停用 ${model.name}`) : undefined} />;
                }) : <Empty>暂无模型</Empty>}
              </ModelGroup>;
            })}
            {nativeGroups.map(({ provider, title, models }) => <ModelGroup key={provider ?? ''} title={title} scope={`${label} 原生目录`} count={models.length}>
              {models.map(model => <ModelRow key={model.id} model={model} harness={harness} disabled={disabled} />)}
            </ModelGroup>)}
          </>}
        </HarnessSection>
        <HarnessSection title="默认值" className="pf-settings-harness-defaults">
          {blocked ? <Empty>{waiting ? '正在检查安装状态…' : '安装后可设置新会话默认值'}</Empty> : <>
            {sessionDefaultsRead?.loading && <p className="pf-settings-muted" role="status">正在读取会话默认值…</p>}
            {sessionDefaultsRead?.error && <ErrorDetail className="pf-settings-error" detail={sessionDefaultsRead.error}>无法读取会话默认值，请重试。</ErrorDetail>}
            {defaults ? <HarnessDefaults values={defaults}
              disabled={disabled || Boolean(sessionDefaultsRead?.loading || sessionDefaultsRead?.error)}
              onChange={onChangeHarnessDefault && (async change => {
                await onChangeHarnessDefault(change);
                invalidateSessionOptions();
                notify('默认值已保存');
              })} /> :
              !sessionDefaultsRead?.loading && <Empty>默认值未加载</Empty>}
          </>}
        </HarnessSection>
        <SettingsSubagents harness={harness} active={active} disabled={disabled}
          blocked={blocked ? waiting ? '正在检查安装状态…' : `安装 ${label} 后可设置子代理` : undefined} />
      </section>
    </div>
  </>;
}

function HarnessSection({ title, description, actions, children, className }: {
  title: string; description?: string; actions?: ReactNode; children: ReactNode; className?: string;
}) {
  const titleId = useId();
  return <section className={className ? `pf-settings-group ${className}` : 'pf-settings-group'} aria-labelledby={titleId}>
    <div className="pf-settings-section-head">
      <div><h3 id={titleId}>{title}</h3>{description && <p className="pf-settings-muted">{description}</p>}</div>
      {actions}
    </div>
    {children}
  </section>;
}

const extensionStates = { enabled: '已启用', pending: '尚未检测' };

/** The line under a ready Pi: whether its native sessions load the host's bundled extensions, and why not. */
function extensionLine(extensions: PiExtensionsState) {
  return `子代理、后台任务 · ${extensions.state === 'degraded' ? `降级：${extensions.reason}` : extensionStates[extensions.state]}`;
}

/** `extensions`: whether Pi's native sessions load its bundled extensions (the host's piExtensions), Pi only. */
function HarnessInstallation({ harness, setup, connected, extensions }: {
  harness: Harness; setup: SettingsViewProps['harnessSetup']; connected: boolean; extensions?: PiExtensionsState;
}) {
  const label = harnessLabel(harness);
  const { state, updating, version, error, detail, startedAt } = installationState(setup, harness);
  const elapsed = useElapsed(startedAt);
  const update = state === 'ready' ? setup?.update : undefined;
  const feedback = setup?.updateFeedback?.[harness];
  // 「检查安装状态」 only while the harness is not installed (missing, failed, or not the host's install): a ready one
  // updates with 「更新」, an install in progress polls by itself.
  const refresh = !update && !updating && state !== 'installing' && (setup?.rows?.length || setup?.loading || setup?.readError)
    ? setup.refresh : undefined;
  const install = !updating && (state === 'missing' || state === 'failed') ? setup?.install : undefined;
  // Status tones as the design's pills: failed is red, a missing install needs the owner (amber).
  const tone = updating ? undefined : state === 'ready' ? 'green' : state === 'failed' ? 'red' : state === 'missing' ? 'amber' : undefined;
  // The registry is the host's: an install or update of either harness holds it.
  const registry = useNpmRegistry(setup, connected,
    harnesses.some(id => installationState(setup, id).state === 'installing') || Boolean(setup?.updating?.length));
  return <>
    <div className="pf-settings-harness-line">
      <div className="pf-settings-harness-install-copy">
        <span className="pf-settings-badge" data-tone={tone} role="status">{updating ? '更新中…' : state ? installationLabels[state] : setup?.loading ? '正在检查安装状态…' : '暂无安装状态'}
          {(state === 'ready' || updating) && version ? ` · ${version}` : ''}</span>
        {state === 'ready' && !updating && <p className="pf-settings-muted">{harness === 'pi' ? '多服务商 API 与兼容网关' : 'Anthropic 订阅登录与兼容网关'}</p>}
        {state === 'missing' && <p className="pf-settings-muted">未检测到 {label}。</p>}
        {elapsed !== undefined && <p className="pf-settings-muted pf-settings-elapsed">
          {updating ? '正在更新' : '正在安装'}… 已用 {elapsed} 秒
        </p>}
      </div>
      {(registry.select || update || updating || refresh || install) && <div className="pf-settings-actions pf-settings-harness-actions">
        {refresh && <Button icon={<Icon name="refresh" />} disabled={!connected || setup?.checking} onClick={refresh}>
          {setup?.checking ? '正在检查…' : '检查安装状态'}
        </Button>}
        {/* The registry right before the button that downloads from it, the two kept on one line. */}
        {(registry.select || update || updating || install) && <span className="pf-settings-harness-download">
          {registry.select}
          {(update || updating) && <Button icon={<Icon name="refresh" />} disabled={!connected || updating || setup?.checking} onClick={() => update?.(harness)}>
            更新
          </Button>}
          {install && <Button kind="primary" disabled={!connected} onClick={() => install(harness)}>
            {state === 'failed' ? `重试安装 ${label}` : `初始化 ${label}`}
          </Button>}
        </span>}
      </div>}
    </div>
    {registry.below}
    {/* The host bundles Pi's sub-agent and background-task extensions and checks them at the first native Pi session; a
        failed self-check or start leaves them off, and says why. */}
    {harness === 'pi' && state === 'ready' && !updating && extensions && <p role="note"
      className={`pf-settings-pi-extensions ${extensions.state === 'degraded' ? 'pf-settings-error' : 'pf-settings-muted'}`}
      title={extensions.state === 'pending' ? '主机在启动第一个 Pi 会话时检测扩展。' : extensions.state === 'degraded' ? extensionLine(extensions) : undefined}>
      {extensionLine(extensions)}</p>}
    {setup?.readError && <ErrorDetail className="pf-settings-error" detail={setup.readError}>
      {refresh ? '无法检查 Harness 安装状态，请重试。' : '无法检查 Harness 安装状态，返回此页时会重新检测。'}
    </ErrorDetail>}
    {feedback?.kind === 'failed' && <>
      <p className="pf-settings-error" role="alert">{state === 'ready' ? '更新失败，当前版本仍可用。' : '更新失败，请重试。'}</p>
      <InstallFailure reason={feedback.error} detail={feedback.detail} />
    </>}
    {feedback?.kind === 'unknown' && <ErrorDetail className="pf-settings-error" detail={feedback.error}>
      无法确认更新结果，返回此页时会重新检测。
    </ErrorDetail>}
    <div aria-live="polite">
      {feedback?.kind === 'updated' && <p className="pf-settings-muted">更新完成。</p>}
      {feedback?.kind === 'up-to-date' && <p className="pf-settings-muted">没有可用更新。</p>}
    </div>
    {state === 'failed' && feedback?.kind !== 'failed' && <InstallFailure reason={error} detail={detail} alert />}
  </>;
}

function Badge({ status }: { status: NonNullable<SettingsModelConnection['status']> }) {
  return <span className="pf-settings-badge" data-tone={status.tone}>{status.label}</span>;
}

/** Pi's own authorizations: a stored API key is replaced in place (a new value and Enter); OAuth stays in Pi. */
function PiAuthorizations({ authorizations, loading, onUpdate }: {
  authorizations: SettingsViewProps['piAuthorizations']; loading?: boolean;
  onUpdate?: (input: { provider: string; apiKey: string }) => Promise<void>;
}) {
  return <div>
    <p className="pf-settings-muted">OAuth 登录在 Pi 中管理。</p>
    {authorizations?.length ? authorizations.map(({ provider, method }) => <div key={provider} className="pf-settings-pi-authorization">
      <div className="pf-settings-harness-connection-name">{providerLabel(provider)}<Badge status={{ label: piAuthMethods[method] }} /></div>
      {method === 'api-key' && <InlineSecret label={`${providerLabel(provider)} API Key`} configured
        validate={value => !value ? '请输入新的 API Key。' : /\s/.test(value) ? '请输入有效的 API Key。' : undefined}
        onSave={onUpdate && (apiKey => onUpdate({ provider, apiKey }))} />}
    </div>) : !loading && <Empty>{authorizations ? '暂无服务商授权' : '主机未返回 Pi 原生授权状态。'}</Empty>}
  </div>;
}

/**
 * A default model the host gave without options (no labels), in any shape hosts send: `[provider,id]` JSON
 * (session-defaults.ts), `provider / id` (settings-service.ts), `pi:provider/id` or a bare ID. Named by the model's ID and its
 * provider, except a managed connection's internal key (`polyforge-<uuid>`), which is never shown.
 */
function modelValueLabel(value: string) {
  let provider: string | undefined;
  let id = value;
  try {
    const parsed: unknown = JSON.parse(value);
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every(part => typeof part === 'string')) [provider, id] = parsed;
  } catch { /* not JSON */ }
  const split = provider === undefined && (/^(.+?) \/ (.+)$/.exec(value) ?? /^pi:([^/]+)\/(.+)$/.exec(value));
  if (split) [, provider, id] = split;
  return provider && !/^polyforge-[0-9a-f]{8}-/.test(provider) ? `${id} · ${provider}` : id;
}

/** New sessions' defaults; each applies on change, and a refusal goes back with the host's reason. */
function HarnessDefaults({ values, disabled, onChange }: {
  values: SettingsHarnessDefaults;
  disabled: boolean;
  onChange?: (change: SettingsHarnessChange) => Promise<void>;
}) {
  // The host's labels name a managed connection's models by the connection (session-defaults.ts, settings-service.ts).
  const fields = [
    { field: 'model', label: '新会话默认模型', options: values.modelOptions, description: undefined, unavailable: '目录未报告可用模型。' },
    { field: 'permission', label: '新会话默认权限', options: values.permissionOptions, description: values.permissionDescription,
      unavailable: '当前运行时未报告可选的权限档。' },
    { field: 'effort', label: '新会话默认 Effort', options: values.effortOptions, description: values.effortDescription,
      unavailable: '所选模型没有可用的 Effort 档位。' },
  ] as const;
  return <div className="pf-settings-default-fields">
    {fields.map(({ field, label, options, description, unavailable }) => {
      const value = values[field];
      if (!options?.length) return <div key={field} className="pf-settings-default-readonly">
        <div>{label}{value && <span>{field === 'effort' ? effortLabels.get(value) ?? value : field === 'model' ? modelValueLabel(value) : value}</span>}</div>
        <p className="pf-settings-muted">{description ?? unavailable}</p>
      </div>;
      const hasAlternative = options.some(option => option.value !== value);
      return <InlineSelect key={field} label={label} description={description ?? (!hasAlternative && onChange ? '仅此一项可用。' : undefined)}
        value={value} options={options} disabled={disabled || !hasAlternative}
        onChange={onChange && (next => onChange({ harness: values.harness, field, value: next }))} />;
    })}
    {!onChange && !disabled && <p className="pf-settings-muted">此为运行时报告的默认值，需在 Harness 配置中修改。</p>}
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

/**
 * The summary badge reads the model's thinking setting (the reasoning switch and levels in Pi's models.json),
 * not whether the model itself can reason: off, the configured level range, or the runtime's default.
 * Claude Code has no such setting: a session picks its level among the model's levels (its Effort).
 */
function thinkingLabel(model: SettingsModel, harness: Harness) {
  if (harness === 'claude') return model.efforts?.length ? '思考档位按会话选择' : model.efforts ? '不支持思考档位' : '未报告思考档位';
  if (model.reasoning === undefined) return `思考：${harnessLabel(harness)} 默认`;
  if (!model.reasoning) return '未开启思考';
  const levels = [...piEffortOrder.filter(level => model.efforts?.includes(level)), ...(model.efforts ?? []).filter(level => !piEffortOrder.includes(level))]
    .filter(level => level !== 'off').map(level => effortLabels.get(level) ?? level);
  return !levels.length ? '已开启思考' : `思考 ${levels.length === 1 ? levels[0] : `${levels[0]}–${levels.at(-1)}`}`;
}

function ModelRow({ model, harness, disabled, setEnabled, saveMetadata }: {
  model: SettingsModel & { configured?: SettingsModel };
  /** The harness whose default applies when the model sets no reasoning, e.g. Pi. */
  harness: Harness;
  disabled: boolean;
  setEnabled?: (enabled: boolean) => Promise<void>;
  saveMetadata?: (metadata: SettingsModelMetadata) => Promise<void>;
}) {
  const runtime = harnessLabel(harness);
  const thinking = thinkingLabel(model, harness);
  // Claude Code's catalog may report nothing more about a model (a gateway's own ID): then there is no list at all.
  const showsEfforts = harness !== 'claude' || model.efforts !== undefined;
  const reported = showsEfforts || [model.contextTokens, model.imageInput, model.inputPrice, model.outputPrice].some(value => value !== undefined);
  const reportedEfforts = model.reasoning === false ? undefined : model.efforts;
  return <div className="pf-settings-model-row" data-enabled={model.enabled !== false}>
    <details>
      <summary>
        <Icon name="chevron" />
        <span className="pf-settings-model-name"><strong>{model.name}</strong>{model.id !== model.name && <small><code>{model.id}</code></small>}</span>
        <Badge status={{ label: thinking, tone: model.reasoning === true || (harness === 'claude' && model.efforts?.length) ? 'blue' : undefined }} />
        {model.enabled === false && <Badge status={{ label: '已停用', tone: 'amber' }} />}
      </summary>
      <div className="pf-settings-model-metadata">
        {saveMetadata && model.configured ? <ModelMetadata model={model} configured={model.configured}
          onSave={disabled ? undefined : saveMetadata} /> : !reported ? <p className="pf-settings-muted">{runtime} 未报告此模型的参数。</p> : <dl className="pf-settings-model-fields">
          {/* A read-only row lists what the catalog reports; a value it does not report has no row. */}
          {model.contextTokens !== undefined && <div><dt>上下文长度（tokens）</dt><dd>{model.contextTokens.toLocaleString('zh-CN')}</dd></div>}
          {model.imageInput !== undefined && <div><dt>图片输入</dt><dd>{model.imageInput ? '支持' : '不支持'}</dd></div>}
          {model.inputPrice !== undefined && <div><dt>输入价格（USD／百万 tokens）</dt><dd>{model.inputPrice}</dd></div>}
          {model.outputPrice !== undefined && <div><dt>输出价格（USD／百万 tokens）</dt><dd>{model.outputPrice}</dd></div>}
          {showsEfforts && <div className="pf-settings-efforts"><dt>支持的思考档位</dt><dd>
            {reportedEfforts?.length ? <ul aria-label="目录报告的思考档位">{reportedEfforts.map(level =>
              <li key={level} className="pf-settings-badge" data-tone="blue">{effortLabels.get(level) ?? level}</li>)}</ul> :
              harness === 'claude' ? '不支持。' : model.reasoning === false ? '未开启思考。' : reportedEfforts ? '目录未报告可用档位。'
                : model.reasoning === undefined ? `沿用 ${runtime} 默认。` : '档位未知。'}
          </dd></div>}
        </dl>}
        {model.enabled === false && <p className="pf-settings-muted">已停用：不出现在模型选择和默认值中，启用后可改参数。</p>}
      </div>
    </details>
    {setEnabled && <div className="pf-settings-model-toggle"><InlineSwitch layout="bare" label={`启用 ${model.name}`}
      checked={model.enabled !== false} disabled={disabled} onChange={setEnabled} /></div>}
  </div>;
}

const metadataNumbers = {
  contextTokens: { label: '上下文长度（tokens）', min: 1, integer: true, max: 100_000_000, error: '上下文长度须为正整数，或留空。' },
  inputPrice: { label: '输入价格（USD／百万 tokens）', min: 0, integer: false, max: 1_000_000, error: '输入价格须为非负数，或留空。' },
  outputPrice: { label: '输出价格（USD／百万 tokens）', min: 0, integer: false, max: 1_000_000, error: '输出价格须为非负数，或留空。' },
} as const;
type MetadataNumber = keyof typeof metadataNumbers;
type MetadataDraft = Record<MetadataNumber | 'imageInput', string> & { efforts: readonly string[] | null };

function numberCheck(field: MetadataNumber) {
  const { min, max, integer, error } = metadataNumbers[field];
  return (raw: string) => {
    if (raw === '') return;
    const value = Number(raw);
    return !Number.isFinite(value) || value < min || value > max || (integer && !Number.isSafeInteger(value)) ? error : undefined;
  };
}

/** The values written in Pi's models.json, edited in place and saved as one group. Empty fields and efforts null fall back to Pi's defaults. */
function ModelMetadata({ model, configured, onSave }: {
  model: SettingsModel;
  configured: SettingsModel;
  onSave?: (metadata: SettingsModelMetadata) => Promise<void>;
}) {
  const values: MetadataDraft = {
    contextTokens: configured.contextTokens?.toString() ?? '', inputPrice: configured.inputPrice?.toString() ?? '',
    outputPrice: configured.outputPrice?.toString() ?? '', imageInput: configured.imageInput === undefined ? '' : String(configured.imageInput),
    // null: models.json sets no reasoning, so Pi's default applies. reasoning false is the empty list.
    efforts: configured.reasoning === undefined ? null : piEffortOrder.filter(level => configured.efforts?.includes(level)),
  };
  return <InlineGroup<MetadataDraft> label={`${model.name} · 模型参数`} values={values} className="pf-settings-model-form"
    onSave={onSave && ((draft, changed) => {
      const patch: SettingsModelMetadata = {};
      for (const field of changed) {
        if (field === 'imageInput') patch.imageInput = draft.imageInput ? draft.imageInput === 'true' : null;
        else if (field === 'efforts') patch.efforts = draft.efforts && piEffortOrder.filter(level => draft.efforts?.includes(level));
        else patch[field] = draft[field] === '' ? null : Number(draft[field]);
      }
      return onSave(patch);
    })}>
    <div className="pf-settings-model-fields">
      {(['contextTokens', 'imageInput', 'inputPrice', 'outputPrice'] as const).map(field => field === 'imageInput'
        ? <GroupSelect key={field} name="imageInput" label="图片输入" options={imageOptions} />
        : <GroupField key={field} name={field} label={metadataNumbers[field].label} inputMode="decimal" validate={numberCheck(field)}
          placeholder={field === 'contextTokens' && model.contextTokens && !configured.contextTokens ? `Pi 当前 ${model.contextTokens.toLocaleString('zh-CN')}` : '未知'} />)}
    </div>
    <EffortOptions />
  </InlineGroup>;
}

function EffortOptions() {
  const { draft, set, readOnly } = useInlineGroup<MetadataDraft>();
  const id = useId();
  const efforts = draft.efforts;
  return <fieldset className="pf-settings-effort-options" disabled={readOnly} aria-describedby={`${id}-efforts`}>
    <legend>思考档位 <small>全不选表示不开启思考</small></legend>
    <label className="pf-settings-effort-default"><input type="checkbox" checked={efforts === null}
      onChange={event => set('efforts', event.target.checked ? null : [])} />沿用 Pi 默认</label>
    {piEffortOrder.map(level => <label key={level}><input type="checkbox" checked={efforts?.includes(level) ?? false}
      onChange={event => set('efforts', piEffortOrder.filter(item => item === level ? event.target.checked : efforts?.includes(item)))} />
      {effortLabels.get(level) ?? level}</label>)}
    <small id={`${id}-efforts`}>开启前请确认网关支持思考参数；极高、最高按档位名发给服务商。</small>
  </fieldset>;
}
