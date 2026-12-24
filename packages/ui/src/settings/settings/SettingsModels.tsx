import { Fragment, useEffect, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { ReactNode } from 'react';
import { useNow } from '../../kit/session-time.ts';
import { ErrorDetail } from '../../kit/ui/index.ts';
import { installationLabels } from '../../kit/useHarnessSetup.ts';
import { internalProvider } from '../../kit/model-label.ts';
import { candidateHarnesses, errorText, harnessFacts, harnessLabel } from '@polyforge/contract';
import { effortLabel } from '@polyforge/contract';
import type { Harness, PermissionChoice, PiExtensionsState } from '@polyforge/contract';
import { AddConnection, AddProviderKey, ConnectionCard, ConnectionModelPicker } from './ConnectionForm.tsx';
import { isEditableConnection, providerLabel } from '../../kit/settings/connection-types.ts';
import type { EditableConnection } from '../../kit/settings/connection-types.ts';
import { GroupField, GroupSelect, InlineField, InlineGroup, InlineSecret, InlineSelect, InlineStatus, InlineSwitch, useInlineGroup,
  useInstant } from '../../kit/settings/inline.tsx';
import { SETTINGS_TERMS } from '../../kit/settings/terms.ts';
import type { SettingsCatalogModel, SettingsModel } from '../../kit/model-label.ts';
import type { SettingsHarnessChange, SettingsHarnessDefaults, SettingsModelConnection,
  SettingsModelMetadata, SettingsTarget, SettingsViewProps } from '../../kit/settings/types.ts';
import { Button, Empty, Icon, ObjectPage, StatusBadge, TabPanel, useDetailLevel, usePageTab, useSettingsAction } from '../../kit/settings/ui.tsx';
import { FoldRow, HelpTip, InlineChecks, InlineRadio, reveal, ScrollList, SettingBlock, SettingRow, SettingsSection, useFold } from '@polyforge/ui/kit/components';
import { contextText } from '../../kit/model-picker.tsx';
import type { PageTab } from '../../kit/settings/ui.tsx';
import { invalidateSessionOptions } from '../../kit/useSessionOptions.ts';
import { usePhone } from '../../kit/mobile-shell.ts';
import { HarnessEnv } from './HarnessEnv.tsx';
import { HarnessInstructions } from './HarnessInstructions.tsx';
import { HarnessSubagents } from './SettingsSubagents.tsx';

export const harnesses: readonly Harness[] = candidateHarnesses;
const piAuthMethods = { 'api-key': 'API Key', oauth: 'OAuth 登录', unknown: '授权方式未知' };
const piEffortOrder = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
const imageOptions = [{ value: '', label: '未知' }, { value: 'true', label: '支持' }, { value: 'false', label: '不支持' }];

/*
 * 设置 › Harness: one Harness's page, its sections in tabs on a desktop (harnessTabs),
 * each a Section of ui.tsx that openSettings('models', { harness, section }) can open at (its tab shows): 'install'
 * 安装状态, 'auth' 授权状态（登录）, 'models' 模型列表管理, 'defaults' 默认值, 'subagents' 子代理 and 'types' 可用类型
 * (SettingsSubagents.tsx, read while its tab shows; on a phone while a Harness shows). One 「刷新」 at the page's
 * head reads everything the page shows again (the installs, Claude Code's login, the host's settings with the catalogs,
 * the connections and the defaults): those are one read on the host, so no section has a refresh of its own. On a
 * phone Pi and Claude Code are a list, each row its install, and the one picked shows a level deeper
 * under its name; the page's head and its 「刷新」 are the list's.
 */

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

/**
 * Where a refusal says a model is still used (S10): the host's sentences name 「默认值」 when a new session's default is
 * the model, and 「主机默认回退链」 among the references (station/src/model-connections.ts refuseDefaultModel,
 * refuseReferencedModel; settings-service.ts modelReferencesFrom). A lane step that uses it has no settings page.
 */
function referenceJumps(message: string) {
  return { defaults: message.includes('「默认值」'), chain: /仍被引用：.*主机默认回退链/.test(message) };
}

/** The links under a refusal because a model is in use: 「去默认值 ›」 and 「去主机默认回退链 ›」; nothing for any other refusal. */
function ReferenceLinks({ message, onDefaults, onChain }: { message?: string; onDefaults: () => void; onChain: () => void }) {
  const jumps = message ? referenceJumps(message) : undefined;
  if (!jumps?.defaults && !jumps?.chain) return null;
  return <p className="pf-settings-jumps">
    {jumps.defaults && <button type="button" className="pf-settings-jump" onClick={onDefaults}>去默认值 ›</button>}
    {jumps.chain && <button type="button" className="pf-settings-jump" onClick={onChain}>去主机默认回退链 ›</button>}
  </p>;
}

/** Seconds since `startedAt`, ticking each second while there is one. */
function useElapsed(startedAt?: number) {
  const now = useNow(1_000, startedAt !== undefined);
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
 * address in use in its tooltip, and is disabled while an install or update runs (`busy`). `below` goes under that
 * line: 「自定义地址…」's address field — it saves nothing until Enter; ×, Esc or leaving it closes it — and a refused
 * choice.
 */
function useNpmRegistry(setup: SettingsViewProps['harnessSetup'], connected: boolean, busy: boolean, enabled = true): { select?: ReactNode; below?: ReactNode } {
  const registry = setup?.registry;
  const write = setup?.setRegistry;
  const [editing, setEditing] = useState(false);
  const select = useRef<HTMLSelectElement>(null);
  // Only a named registry saves on change; 「自定义地址…」 never reaches it, so no check shows before a save.
  const choice = useInstant<string | undefined>(registry?.choice, write && (async next => { await write(next ?? ''); }));
  const phone = usePhone();
  useEffect(() => setEditing(false), [registry?.choice, registry?.url]);
  if (!enabled || !registry || !write) return {};
  const hint = `当前：${registry.url}。两个 Harness 共用。`;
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
        title={hint}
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
      {/* A phone has no hover: the select's hint is a line under it. */}
      {phone && <p className="pf-settings-muted" role="note">{hint}</p>}
      {open && <InlineField layout="stack" adding autoFocus label="自定义 npm 源地址" value={registry.choice === 'custom' ? registry.url : ''}
        type="url" inputMode="url" mono placeholder="https://npm.example.com/"
        validate={value => /^https:\/\/\S+$/i.test(value) ? undefined : '请填写 https 开头的 npm 源地址（不含用户名和密码）。'}
        onSave={connected ? async value => { await write(value); setEditing(false); } : undefined}
        onCancel={left => { setEditing(false); if (!left) select.current?.focus(); }} />}
      {choice.error && <p className="pf-settings-error" role="alert">{choice.error}</p>}
    </>,
  };
}

/** Harness's value in 设置's list on a phone (nav.tsx summary): how many are installed, once the installs are read. */
export function harnessSummary(props: SettingsViewProps) {
  if (!props.harnessSetup?.rows) return;
  const ready = harnesses.filter(harness => installationState(props.harnessSetup, harness).state === 'ready').length;
  return ready ? `已安装 ${ready} 个` : installationLabels.missing;
}

/**
 * Why an install or update failed, in the host's one line; under 「详情」 the rest it reported (the failed step, its error
 * and the end of npm's output, credentials masked) with 「复制」: what the owner sends when asking why.
 */
function InstallFailure({ reason, detail, alert }: { reason?: string; detail?: string; alert?: boolean }) {
  return reason ? <ErrorDetail className="pf-settings-error pf-settings-failure" detail={detail} role={alert ? 'alert' : 'note'}>{reason}</ErrorDetail> : null;
}

/**
 * `active`: the Harness page is the one shown (Settings keeps it mounted while another page is). `claudePanel`: Claude
 * Code's login, kept mounted while Claude Code is installed and hidden unless it is `shown`; a new `revision` (the
 * page's 「刷新」) reads its state again.
 */
/**
 * A desktop's tabs of a Harness: its install and login, its models, its defaults, its subagents, its
 * environment variables, its global instructions file.
 */
const harnessTabs = [
  { id: 'setup', label: '安装与登录', sections: ['install', 'auth'] }, { id: 'models', label: '模型', sections: ['models'] },
  { id: 'defaults', label: '默认值', sections: ['defaults'] }, { id: 'subagents', label: '子代理', sections: ['subagents', 'types'] },
  { id: 'env', label: '环境变量', sections: ['env'] }, { id: 'instructions', label: 'AGENTS.md', sections: ['instructions'] },
] as const satisfies readonly PageTab<string>[];
type HarnessTab = typeof harnessTabs[number]['id'];

export function SettingsModels({ props, active, harness: initial, place, claudePanel, agyPanel, onOpenDefaultChain }: {
  props: SettingsViewProps; active: boolean;
  claudePanel: (onAuthenticated: () => void, shown: boolean, revision: number) => ReactNode;
  agyPanel?: (onAuthenticated: () => void, shown: boolean, revision: number) => ReactNode;
  /** The Harness it opens on (openSettings' `harness`). */
  harness?: Harness;
  /** The place it opens at (openSettings' `section`): a desktop shows the tab holding it. */
  place?: SettingsTarget;
  /** Opens the host default chain on 主机 › 此主机. */
  onOpenDefaultChain?: () => void;
}) {
  const [harness, setHarness] = useState<Harness>(initial ?? 'pi');
  const subagents = harnessFacts[harness].features.subagents;
  const tabs = harnessTabs.map(row => ({ ...row, hidden: row.id === 'subagents' && !subagents }));
  const [tab, setTab] = usePageTab<HarnessTab>('harness', tabs, place);
  const phone = usePhone();
  // The saved connection whose 「选择模型」 picker is open.
  const [picking, setPicking] = useState<string>();
  // A desktop's 模型 tab: the connection shown, by its ID, or by its name until the host's list has the one just added.
  const [source, setSource] = useState<string>();
  const fold = useFold();
  const [testing, setTesting] = useState<string>();
  // Counts the page's 「刷新」: Claude Code's login reads its state again on each.
  const [revision, setRevision] = useState(0);
  const detailId = useId();
  const page = useRef<HTMLDivElement>(null);
  const test = useSettingsAction();
  // A desktop menu row changes the selected Harness in place; the page stays mounted so a login keeps running.
  useEffect(() => {
    if (initial === undefined || initial === harness) return;
    setHarness(initial);
    setPicking(undefined);
    setSource(undefined);
    test.clearError();
  }, [initial]); // eslint-disable-line react-hooks/exhaustive-deps
  const { workstation, harnessSetup: setup, onAddConnection, onEditConnection, onRemoveConnection, onTestConnection, onSetProviderKey, onProbeModels,
    onSetModels, onSetModelEnabled, onSetModelMetadata, onChangeHarnessDefault, onRefreshSettings, sessionDefaultsRead } = props;
  const label = harnessLabel(harness);
  // On a phone, Pi and Claude Code are a list; one shows a level deeper under its name (ui.tsx useDetailLevel).
  const level = useDetailLevel(label);
  const { state, updating } = installationState(setup, harness);
  const claudeReady = installationState(setup, 'claude').state === 'ready';
  const agyReady = installationState(setup, 'antigravity').state === 'ready';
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
  const anti = harness === 'antigravity';
  const hasGateway = harness === 'claude' && authRows.length > 0;
  const catalog = props.harnessCatalogs?.[harness];
  const { configuredGroups, nativeGroups } = groupModels(harness, catalog ?? [], rows);
  const modelCount = [...configuredGroups, ...nativeGroups].reduce((total, group) => total + group.models.length, 0);
  const nativeCount = nativeGroups.reduce((total, group) => total + group.models.length, 0);
  const modelRead = props.polyforgeSettingsRead;
  const modelsLoading = modelRead?.loading;
  const modelsIssue = harness === 'pi' ? props.issues?.models : harness === 'claude' ? props.issues?.claudeModels : props.issues?.agyModels;
  const modelsError = modelRead?.error;
  const defaults = props.harnessDefaults?.find(row => row.harness === harness);
  const disabled = !workstation?.connected;
  const refreshing = Boolean(modelRead?.loading || props.settingsLoading);

  function selectHarness(next: Harness) {
    if (next === harness) return;
    setHarness(next);
    setPicking(undefined);
    test.clearError();
  }

  /** The page's 「刷新」: every read the page shows, the installs and Claude Code's login included. */
  function refreshAll() {
    invalidateSessionOptions();
    setup?.refresh?.();
    void onRefreshSettings?.();
    setRevision(value => value + 1);
  }

  /** After a write: the catalog and every session's model choice are read again. */
  function refreshModels() {
    invalidateSessionOptions();
    void onRefreshSettings?.();
  }

  /** 「去默认值 ›」: that section of the 默认值 tab, its first control focused. */
  function goToDefaults() {
    flushSync(() => setTab('defaults'));
    const section = page.current?.querySelector<HTMLElement>('[data-settings-section="defaults"]');
    section?.scrollIntoView({ block: 'start' });
    section?.querySelector<HTMLElement>('select, button')?.focus({ preventScroll: true });
  }
  const links = (message?: string) => <ReferenceLinks message={message} onDefaults={goToDefaults} onChain={() => onOpenDefaultChain?.()} />;

  /** A write through the host: on success the catalog and every session's model choice are read again. */
  function saved<T>(write: ((input: T) => void | Promise<void>) | undefined) {
    return write && (async (input: T) => {
      await write(input);
      refreshModels();
    });
  }

  function runTest(connection: EditableConnection) {
    if (!onTestConnection) return;
    setTesting(connection.id);
    void test.run(async () => {
      await onTestConnection({ id: connection.id, version: connection.version });
    });
  }

  const addConnection = saved(onAddConnection);
  const editConnection = saved(onEditConnection);
  const removeConnection = saved(onRemoveConnection);
  const setProviderKey = saved(onSetProviderKey);
  const connectionCards = harness === 'antigravity' ? [] : authRows.map(connection => <ConnectionCard key={connection.id} connection={connection} harness={harness} disabled={disabled}
    fold={phone ? undefined : fold(connection.id)} badge={connection.status && <StatusBadge label={connection.status.label} tone={connection.status.tone} />} onEdit={editConnection}
    onRemove={removeConnection && (() => removeConnection({ id: connection.id, version: connection.version }))} links={links} test={{
      pending: test.pending && testing === connection.id, error: testing === connection.id ? test.error : undefined,
      detail: testing === connection.id ? test.detail : undefined, run: onTestConnection && (() => runTest(connection)) }} />);
  const addConnectionForm = harness !== 'antigravity' && <AddConnection key={harness} harness={harness} disabled={disabled} onAdd={addConnection} onProbe={onProbeModels}
    onAdded={harness === 'pi' ? name => { setTab('models'); setSource(name); setPicking(name); } : undefined} />;
  const piKeys = harness === 'pi' && <PiAuthorizations authorizations={props.piAuthorizations} loading={modelRead?.loading || (!phone && authRows.length > 0)}
    onUpdate={!disabled ? setProviderKey : undefined} />;
  const addKey = harness === 'pi' && <AddProviderKey disabled={disabled} authorizations={props.piAuthorizations} onSave={setProviderKey} />;
  // A desktop shows one connection's models at a time, the harness's own catalog after them.
  const groups = [...configuredGroups.map(({ connection, managedPi, models }) => ({ id: connection.id, name: connection.name, managedPi, models: models as DesktopModel[] })),
    ...nativeGroups.length ? [{ id: '', name: '内置', managedPi: undefined, models: nativeGroups.flatMap(({ title, models }) => models.map((model): DesktopModel => ({ ...model, providerName: title }))) }] : []];
  const group = groups.find(row => row.id === source || row.name === source) ?? groups[0];
  const picked = group && (picking === group.id || picking === group.name);
  const modelPicker = (connection: EditableConnection) => <ConnectionModelPicker key={connection.id} connection={connection} disabled={disabled} onProbe={onProbeModels}
    onSetModels={onSetModels} onSaved={refreshModels} links={links} />;
  function modelRow(model: DesktopModel, managedPi?: EditableConnection, folded?: ReturnType<typeof fold>) {
    const ref = managedPi && { id: managedPi.id, version: managedPi.version, modelId: model.id };
    return <ModelRow key={`${model.providerName}/${model.id}`} model={model} harness={harness} disabled={disabled} links={links} fold={folded}
      saveMetadata={ref && onSetModelMetadata && model.enabled !== false ? saved(async (metadata: SettingsModelMetadata) =>
        onSetModelMetadata({ ...ref, ...metadata })) : undefined}
      setEnabled={ref && onSetModelEnabled ? saved(async (next: boolean) => onSetModelEnabled({ ...ref, enabled: next })) : undefined} />;
  }
  const version = setup?.rows?.find(row => row.id === harness)?.version;
  // Not installed: a desktop shows its install card alone.
  const bare = !phone && Boolean(state && state !== 'ready');
  const badge = updating ? '更新中…' : state === 'ready' ? version : state && installationLabels[state];
  return <div ref={page}><ObjectPage title={!phone ? label : level.detail ? undefined : 'Harness'} badge={!phone && badge ? { label: badge } : undefined}
      tabs={bare ? undefined : tabs} tab={bare ? 'setup' : tab} onTab={setTab} actions={<><HelpTip>改的是 Pi / Claude Code / Antigravity 自己的配置，直接使用它们时也生效。</HelpTip>
        {onRefreshSettings && <Button icon={<Icon name="refresh" />} disabled={disabled || refreshing}
          aria-busy={refreshing || undefined} onClick={refreshAll}>刷新</Button>}</>}>
    {!level.detail && props.issues?.skill && <p className="pf-settings-muted" role="note">{props.issues.skill}</p>}
    <div className={phone ? 'pf-settings-split pf-settings-harness-split' : undefined}>
    {phone && <nav className="pf-settings-harness-list" aria-label="Harness 列表" hidden={level.detail}>
      {harnesses.map(id => {
        const { state: status, updating } = installationState(setup, id);
        const name = harnessLabel(id);
        const note = updating ? '更新中…' : status && (level.list || status !== 'ready') ? installationLabels[status] : undefined;
        return <button key={id} type="button" aria-label={name} aria-controls={detailId} aria-pressed={harness === id}
          onClick={() => { selectHarness(id); level.open(); }}>{name}{note && <small>{note}</small>}</button>;
      })}
    </nav>}
    <div id={detailId} role="region" className="pf-settings-harness-detail" aria-label="Harness 详情" data-harness={harness} hidden={level.list}>
      <TabPanel id="setup">
      <SettingsSection id="install" title="安装状态" className="pf-set-untitled">
        <SettingBlock>
          <HarnessInstallation harness={harness} setup={setup} connected={Boolean(workstation?.connected)}
            device={Boolean(props.device)} extensions={harness === 'pi' ? setup?.piExtensions : undefined} />
        </SettingBlock>
      </SettingsSection>
      {!bare && <SettingsSection id="auth" title="授权状态（登录）">
        {claudeReady && <div className="pf-set-block" hidden={harness !== 'claude'}>{claudePanel(refreshModels, harness === 'claude', revision)}</div>}
        {agyReady && agyPanel && <div className="pf-set-block" hidden={harness !== 'antigravity'}>{agyPanel(refreshModels, anti, revision)}</div>}
        {blocked ? <SettingBlock><Empty>{waiting ? '正在检查安装状态…' : `安装 ${label} 后可${harness === 'pi' ? '配置 API Key' : anti ? '登录' : '登录或配置网关'}`}</Empty></SettingBlock>
          : phone ? <>
            {piKeys}{addKey && <SettingBlock>{addKey}</SettingBlock>}
            {connectionCards.map(card => <SettingBlock key={card.key}>{card}</SettingBlock>)}
            {!anti && !hasGateway && <SettingBlock>{addConnectionForm}</SettingBlock>}
          </> : !anti && <>
            {(piKeys || hasGateway) && <ScrollList>{piKeys}{connectionCards}</ScrollList>}
            {!hasGateway && <div className="pf-add-bar">{addKey}{addConnectionForm}</div>}
          </>}
      </SettingsSection>}
      </TabPanel>
      <TabPanel id="models">
      {!phone && !blocked && (harness === 'pi' || groups.length > 1) && <div className="pf-add-bar pf-models-bar">
        {groups.length > 0 && <InlineRadio layout="bare" label="连接" value={group.id} options={groups.map(({ id, name }) => ({ value: id, label: name }))}
          onChange={id => { setSource(id); setPicking(undefined); return false; }} />}
        {harness === 'pi' && addConnectionForm}
      </div>}
      <SettingsSection id="models" title="模型列表管理" className="pf-set-untitled">
        {blocked ? <SettingBlock><Empty>{waiting ? '正在检查安装状态…' : '安装后可管理模型'}</Empty></SettingBlock> : <>
          {phone && (catalog || configuredGroups.length > 0) && <SettingBlock>
            <p className="pf-settings-muted" role="note">{modelCount} 个模型 · {configuredGroups.length} 个已配置连接</p>
          </SettingBlock>}
          {modelsLoading && <SettingBlock><p className="pf-settings-muted" role="status">正在读取模型目录…</p></SettingBlock>}
          {props.modelConnectionsError && <SettingBlock>
            <ErrorDetail className="pf-settings-error" detail={props.modelConnectionsError}>无法读取已配置连接。</ErrorDetail>
          </SettingBlock>}
          {!modelsLoading && (modelsError ? <SettingBlock>
              <ErrorDetail className="pf-settings-error" detail={modelsError}>无法读取 {label} 模型目录。</ErrorDetail>
            </SettingBlock> : <>
            {modelsIssue && <SettingBlock><p className="pf-settings-muted" role="note">{modelsIssue}</p></SettingBlock>}
            {phone && harness === 'claude' && Boolean(catalog?.length) && <SettingBlock>
              <p className="pf-settings-muted" role="note">Claude Code 的模型参数只读；默认{SETTINGS_TERMS.effort}在「默认值」设。</p>
            </SettingBlock>}
            {(phone || !group) && catalog?.length === 0 && (!modelsIssue || harness === 'pi') && <SettingBlock><Empty>暂无 {label} 原生模型</Empty></SettingBlock>}
            {(phone || !group) && !catalog && !modelsIssue && <SettingBlock><Empty>主机未返回 {label} 原生模型目录。</Empty></SettingBlock>}
          </>)}
          {!phone && group && <section className="pf-models" aria-label={group.managedPi ? `已配置连接 · ${group.name}` : group.name}>
            {group.models.length ? <ScrollList tall>{group.models.map(model => modelRow(model, group.managedPi, fold(`${model.providerName}/${model.id}`)))}</ScrollList>
              : <SettingBlock><Empty>暂无模型</Empty></SettingBlock>}
            {group.managedPi && onSetModels && <SettingBlock><div ref={picked ? reveal : undefined}>
              <button type="button" className="pf-set-link" aria-expanded={picked} disabled={disabled}
                onClick={() => setPicking(picked ? undefined : group.id)}>{picked ? '完成' : '选择模型'}</button>
              {picked && modelPicker(group.managedPi)}
            </div></SettingBlock>}
          </section>}
          {phone && configuredGroups.map(({ connection, managedPi, models }) => {
            const open = Boolean(managedPi) && picking === connection.id;
            return <section key={connection.id} className="pf-set-block pf-settings-model-group" aria-label={`已配置连接 · ${connection.name}`}>
              <div className="pf-settings-model-group-head">
                <strong className="pf-settings-grow">{connection.name}</strong>
                <small>{models.length} 个模型</small>
                {managedPi && onSetModels && <Button size="small" icon={<Icon name={open ? 'chevron' : 'plus'} />} aria-expanded={open}
                  disabled={disabled} onClick={() => setPicking(open ? undefined : connection.id)}>选择模型</Button>}
              </div>
              {open && managedPi && modelPicker(managedPi)}
              {models.length ? models.map(model => modelRow(model, managedPi)) : <Empty>暂无模型</Empty>}
            </section>;
          })}
          {/* The native catalog only reads (it may list every provider Pi knows): folded until asked for (owner Q8). */}
          {phone && nativeGroups.length > 0 && <SettingBlock><details className="pf-settings-native-catalog">
            <summary><Icon name="chevron" />{label} 原生目录 · {nativeCount} 个模型</summary>
            {nativeGroups.map(({ provider, title, models }) => <section key={provider ?? ''} className="pf-settings-native-group"
              aria-label={`${label} 原生目录 · ${title ?? label}`}>
              <div className="pf-settings-model-group-head"><span className="pf-settings-grow">{title ?? label}</span><small>{models.length} 个模型</small></div>
              {models.map(model => <ModelRow key={model.id} model={model} harness={harness} disabled={disabled} />)}
            </section>)}
          </details></SettingBlock>}
        </>}
      </SettingsSection>
      </TabPanel>
      <TabPanel id="defaults">
      <SettingsSection id="defaults" title="默认值" className="pf-settings-harness-defaults pf-set-untitled">
        {blocked ? <SettingBlock><Empty>{waiting ? '正在检查安装状态…' : '安装后可设置新会话默认值'}</Empty></SettingBlock> : <>
          {sessionDefaultsRead?.loading && <SettingBlock><p className="pf-settings-muted" role="status">正在读取会话默认值…</p></SettingBlock>}
          {sessionDefaultsRead?.error && <SettingBlock>
            <ErrorDetail className="pf-settings-error" detail={sessionDefaultsRead.error}>无法读取会话默认值。</ErrorDetail>
          </SettingBlock>}
          {defaults ? <HarnessDefaults values={defaults}
            disabled={disabled || Boolean(sessionDefaultsRead?.loading || sessionDefaultsRead?.error)}
            onChange={onChangeHarnessDefault && (async change => {
              await onChangeHarnessDefault(change);
              invalidateSessionOptions();
            })} /> :
            !sessionDefaultsRead?.loading && <SettingBlock><Empty>默认值未加载</Empty></SettingBlock>}
        </>}
      </SettingsSection>
      </TabPanel>
      {subagents && <TabPanel id="subagents">
        <HarnessSubagents props={props} harness={harness} active={active && (phone ? !level.list : tab === 'subagents')}
          onOpenDefaultChain={onOpenDefaultChain} />
      </TabPanel>}
      <TabPanel id="env">
        <HarnessEnv harness={harness} disabled={disabled} active={active && (phone ? !level.list : tab === 'env')} />
      </TabPanel>
      <TabPanel id="instructions">
        <HarnessInstructions harness={harness} disabled={disabled} active={active && (phone ? !level.list : tab === 'instructions')} />
      </TabPanel>
    </div>
    </div>
  </ObjectPage></div>;
}

const extensionStates = { enabled: '已启用', pending: '尚未检测（第一个 Pi 会话启动时检测）' };

/** The line under a ready Pi: whether its native sessions load the host's bundled extensions, and why not. */
function extensionLine(extensions: PiExtensionsState) {
  return `子代理、后台任务 · ${extensions.state === 'degraded' ? `降级：${extensions.reason}` : extensionStates[extensions.state]}`;
}

/** `extensions`: whether Pi's native sessions load its bundled extensions (the host's piExtensions), Pi only. */
function HarnessInstallation({ harness, setup, connected, device, extensions }: {
  harness: Harness; setup: SettingsViewProps['harnessSetup']; connected: boolean; device: boolean; extensions?: PiExtensionsState;
}) {
  const phone = usePhone();
  const anti = harness === 'antigravity';
  const label = harnessLabel(harness);
  const { state, updating, version, error, detail, startedAt } = installationState(setup, harness);
  const elapsed = useElapsed(startedAt);
  const external = setup?.rows?.find(row => row.id === harness)?.source === 'external';
  const update = state === 'ready' && !external ? setup?.update : undefined;
  const feedback = setup?.updateFeedback?.[harness];
  const install = !external && !updating && (state === 'missing' || state === 'failed') ? setup?.install : undefined;
  // Status tones as the design's pills: failed is red, a missing install needs the owner (amber).
  const tone = updating ? undefined : state === 'ready' ? 'green' : state === 'failed' ? 'red' : state === 'missing' ? 'amber' : undefined;
  // The registry is the host's: an install or update of either harness holds it.
  const registry = useNpmRegistry(setup, connected,
    harnesses.filter(id => id !== 'antigravity').some(id => installationState(setup, id).state === 'installing') || Boolean(setup?.updating?.length), !anti);
  const localInstall = !(anti && device);
  return <>
    <div className="pf-settings-harness-line">
      <div className="pf-settings-harness-install-copy">
        <span className="pf-settings-badge" data-tone={tone} role="status">{updating ? '更新中…' : state ? installationLabels[state] : setup?.loading ? '正在检查安装状态…' : '暂无安装状态'}
          {(state === 'ready' || updating) && version ? ` · ${version}` : ''}</span>
        {phone && state === 'ready' && !updating && <span className="pf-settings-muted">{harness === 'pi' ? '多服务商 API 与兼容网关' : anti ? 'Antigravity 登录与模型' : 'Anthropic 订阅登录与兼容网关'}</span>}
        {external && <span className="pf-settings-muted"> · 外部安装（不受主机管理）</span>}
        {phone && state === 'missing' && <span className="pf-settings-muted">未检测到 {label}。</span>}
        {elapsed !== undefined && <span className="pf-settings-muted pf-settings-elapsed">
          {updating ? '正在更新' : '正在安装'}… 已用 {elapsed} 秒
        </span>}
      </div>
      {/* The registry right before the button that downloads from it, the two kept on one line. */}
      {localInstall && (registry.select || update || updating || install) && <div className="pf-settings-actions pf-settings-harness-actions">
        <span className="pf-settings-harness-download">
          {registry.select}
          {(update || updating) && <Button icon={<Icon name="download" />} disabled={!connected || updating || setup?.checking} onClick={() => update?.(harness)}>
            更新到最新版
          </Button>}
          {install && <Button kind="primary" disabled={!connected} onClick={() => install(harness)}>
            {state === 'failed' ? `重试安装 ${label}` : `初始化 ${label}`}
          </Button>}
        </span>
      </div>}
    </div>
    {registry.below}
    {/* The host bundles Pi's sub-agent and background-task extensions and checks them at the first native Pi session; a
        failed self-check or start leaves them off, and says why. */}
    {harness === 'pi' && state === 'ready' && !updating && extensions && <p role="note"
      className={`pf-settings-pi-extensions ${extensions.state === 'degraded' ? 'pf-settings-error' : 'pf-settings-muted'}`}>
      {extensionLine(extensions)}</p>}
    {setup?.readError && <ErrorDetail className="pf-settings-error" detail={setup.readError}>无法读取 Harness 安装状态。</ErrorDetail>}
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

/** Pi's own authorizations, a row each: a stored API key is replaced in place (a new value and Enter); OAuth stays in Pi. */
function PiAuthorizations({ authorizations, loading, onUpdate }: {
  authorizations: SettingsViewProps['piAuthorizations']; loading?: boolean;
  onUpdate?: (input: { provider: string; apiKey: string }) => Promise<void>;
}) {
  const phone = usePhone();
  return <div className="pf-settings-pi-authorizations">
    {phone && <SettingBlock><p className="pf-settings-muted" role="note">OAuth 登录在 Pi 中管理。</p></SettingBlock>}
    {authorizations?.length ? authorizations.map(({ provider, method }) => <div key={provider} className="pf-settings-pi-authorization"
      data-provider={provider}>
      {method === 'api-key' ? <SettingRow label={`${providerLabel(provider)} API Key`}>
        <InlineSecret layout="bare" label={`${providerLabel(provider)} API Key`} configured
          validate={value => !value ? '请输入新的 API Key。' : /\s/.test(value) ? '请输入有效的 API Key。' : undefined}
          onSave={onUpdate && (apiKey => onUpdate({ provider, apiKey }))} />
      </SettingRow>
        : <SettingRow label={providerLabel(provider)}><StatusBadge label={piAuthMethods[method]} /></SettingRow>}
    </div>) : !loading && <SettingBlock><Empty>{authorizations ? '暂无服务商授权' : '主机未返回 Pi 原生授权状态。'}</Empty></SettingBlock>}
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
  return provider && !internalProvider(provider) ? `${id} · ${provider}` : id;
}

/** New sessions' defaults; each applies on change, and a refusal goes back with the host's reason. */
function HarnessDefaults({ values, disabled, onChange }: {
  values: SettingsHarnessDefaults;
  disabled: boolean;
  onChange?: (change: SettingsHarnessChange) => Promise<void>;
}) {
  const phone = usePhone();
  // The host's labels name a managed connection's models by the connection (session-defaults.ts, settings-service.ts).
  const fields = [
    { field: 'model', label: phone ? '新会话默认模型' : '模型', options: values.modelOptions, description: undefined, unavailable: '目录未报告可用模型。' },
    ...(harnessFacts[values.harness].efforts.length ? [{ field: 'effort' as const, label: phone ? `新会话默认${SETTINGS_TERMS.effort}` : '思考',
      options: values.effortOptions, description: values.effortDescription, unavailable: `所选模型没有可用的${SETTINGS_TERMS.effort}。` }] : []),
  ] as const;
  const [modelField, effortField] = fields.map(({ field, label, options, description, unavailable }) => {
      const value = values[field];
      if (!options?.length) return <Fragment key={field}>
        <SettingRow className="pf-settings-default-readonly" label={label}>
          {value && <span className="pf-set-value">{field === 'effort' ? effortLabel(value) : field === 'model' ? modelValueLabel(value) : value}</span>}
        </SettingRow>
        <SettingBlock><p className="pf-settings-muted" role="note">{description ?? unavailable}</p></SettingBlock>
      </Fragment>;
      const hasAlternative = options.some(option => option.value !== value);
      return <Fragment key={field}>
        <SettingRow label={label} htmlFor={`harness-default-${field}`} help={phone && description}>
          <InlineSelect layout="bare" label={label} value={value} options={options} disabled={disabled || !hasAlternative}
            onChange={onChange && (next => onChange({ harness: values.harness, field, value: next }))} />
        </SettingRow>
        {phone && !hasAlternative && onChange && <SettingBlock><p className="pf-settings-muted" role="note">仅此一项可用。</p></SettingBlock>}
      </Fragment>;
  });
  return <>
    {modelField}
    <DefaultPermission harness={values.harness} permission={values.permission} disabled={disabled} onChange={onChange} />
    {effortField}
    {/* An older host reads its defaults with the settings and has no route to write them (App's harnessDefaults). */}
    {!onChange && !disabled && <SettingBlock>
      <p className="pf-settings-muted" role="note">只读：此主机版本不支持在这里修改默认值。</p>
    </SettingBlock>}
  </>;
}

/** A point's name as the host words it: its label, then its strength tag (none on 全部放行). */
const permissionCaption = (choice: PermissionChoice) => choice.tag ? `${choice.label} · ${choice.tag}` : choice.label;

/**
 * 新会话默认权限: the host's five presets for this harness, the same table as a session's chip (SessionPermissions.tsx),
 * worded by the host; a preset this host cannot start stays listed, not choosable, with the host's reason under the field.
 * A saved point that is no preset (Pi 按需确认) shows as 自定义 until another is chosen.
 */
function DefaultPermission({ harness, permission, disabled, onChange }: {
  harness: Harness;
  permission: SettingsHarnessDefaults['permission'];
  disabled: boolean;
  onChange?: (change: SettingsHarnessChange) => Promise<void>;
}) {
  const phone = usePhone();
  const label = phone ? '新会话默认权限' : '权限';
  if (!permission?.presets.length) return <>
    <SettingRow className="pf-settings-default-readonly" label={label} help={permission?.description}>
      {permission && <span className="pf-set-value">{permissionCaption(permission.requested)}</span>}
    </SettingRow>
    {!permission?.description && <SettingBlock>
      <p className="pf-settings-muted" role="note">当前运行时未报告可选的权限。</p>
    </SettingBlock>}
  </>;
  const { requested, presets } = permission;
  const listed = presets.some(preset => preset.id === requested.id);
  const options = [
    ...(listed ? [] : [{ value: requested.id, label: permissionCaption(requested), disabled: true }]),
    ...presets.map(preset => ({ value: preset.id, label: preset.available ? permissionCaption(preset) : `${permissionCaption(preset)}（本机不可用）`,
      disabled: !preset.available })),
  ];
  const refused = presets.filter(preset => !preset.available).map(preset => `${preset.label}：${preset.reason ?? '主机未说明原因。'}`);
  const explanation = [requested.description, permission.description].filter(Boolean).join(' ');
  const unavailable = refused.length ? `本机不可用——${refused.join(' ')}` : undefined;
  return <>
    <SettingRow label={label} htmlFor="harness-default-permission" help={phone ? explanation : `${explanation}${unavailable ?? ''}`}>
      <InlineSelect layout="bare" label={label} value={requested.id} options={options}
        disabled={disabled || !presets.some(preset => preset.available && preset.id !== requested.id)}
        onChange={onChange && (async id => {
          const preset = presets.find(row => row.id === id);
          if (preset?.available) await onChange({ harness, access: preset.access });
        })} />
    </SettingRow>
    {phone && unavailable && <SettingBlock><p className="pf-settings-muted" role="note">{unavailable}</p></SettingBlock>}
  </>;
}

/**
 * The summary badge reads the model's thinking setting (the reasoning switch and levels in Pi's models.json),
 * not whether the model itself can reason: off, the configured level range, or the runtime's default.
 * Claude Code has no such setting: a session picks its level among the model's levels (its Effort).
 */
function thinkingLabel(model: SettingsModel, harness: Harness) {
  if (!harnessFacts[harness].effortFlag) return '思考档位随模型变体';
  if (harness === 'claude') return model.efforts?.length ? '思考档位按会话选择' : model.efforts ? '不支持思考档位' : '未报告思考档位';
  if (model.reasoning === undefined) return `思考：${harnessLabel(harness)} 默认`;
  if (!model.reasoning) return '未开启思考';
  const levels = [...piEffortOrder.filter(level => model.efforts?.includes(level)), ...(model.efforts ?? []).filter(level => !piEffortOrder.includes(level))]
    .filter(level => level !== 'off').map(level => effortLabel(level));
  return !levels.length ? '已开启思考' : `思考 ${levels.length === 1 ? levels[0] : `${levels[0]}–${levels.at(-1)}`}`;
}

type DesktopModel = SettingsModel & { configured?: SettingsModel; providerName?: string };

/** What a desktop's row says under a model's name: only what is known, in the order its values open in. */
function modelNote(model: DesktopModel, harness: Harness) {
  const levels = model.reasoning === false ? [] : (model.efforts ?? []).filter(level => level !== 'off');
  return [model.providerName, model.contextTokens && contextText(model.contextTokens), model.imageInput && '图片',
    !harnessFacts[harness].effortFlag ? thinkingLabel(model, harness) : levels.length > 0 && `思考 ${levels.map(effortLabel).join('/')}`].filter(Boolean).join(' · ');
}

function ModelRow({ model, harness, disabled, setEnabled, saveMetadata, links, fold }: {
  model: DesktopModel;
  /** A desktop's row: its name opens its values. */
  fold?: { open: boolean; onToggle: () => void };
  /** The harness whose default applies when the model sets no reasoning, e.g. Pi. */
  harness: Harness;
  disabled: boolean;
  setEnabled?: (enabled: boolean) => Promise<void>;
  saveMetadata?: (metadata: SettingsModelMetadata) => Promise<void>;
  /** The jumps under a refusal because the model is in use (S10). */
  links?: (message?: string) => ReactNode;
}) {
  // A refused 停用 keeps its sentence under the switch (InlineSwitch); the links to where the model is used follow it.
  const [refusal, setRefusal] = useState<string>();
  const runtime = harnessLabel(harness);
  const thinking = thinkingLabel(model, harness);
  // Claude Code's catalog may report nothing more about a model (a gateway's own ID): then there is no list at all.
  const showsEfforts = harnessFacts[harness].effortFlag !== null && (harness !== 'claude' || model.efforts !== undefined);
  const reported = showsEfforts || [model.contextTokens, model.imageInput, model.inputPrice, model.outputPrice].some(value => value !== undefined);
  const reportedEfforts = model.reasoning === false ? undefined : model.efforts;
  const toggle = setEnabled && (async (next: boolean) => {
    setRefusal(undefined);
    try { await setEnabled(next); } catch (failure) {
      setRefusal(errorText(failure));
      throw failure;
    }
  });
  const facts = !reported ? <p className="pf-settings-muted">{runtime} 未报告此模型的参数。</p> : <dl className="pf-settings-model-fields">
          {/* A read-only row lists what the catalog reports; a value it does not report has no row. */}
          {model.contextTokens !== undefined && <div><dt>上下文长度（tokens）</dt><dd>{model.contextTokens.toLocaleString('zh-CN')}</dd></div>}
          {model.imageInput !== undefined && <div><dt>图片输入</dt><dd>{model.imageInput ? '支持' : '不支持'}</dd></div>}
          {model.inputPrice !== undefined && <div><dt>输入价格（USD／百万 tokens）</dt><dd>{model.inputPrice}</dd></div>}
          {model.outputPrice !== undefined && <div><dt>输出价格（USD／百万 tokens）</dt><dd>{model.outputPrice}</dd></div>}
          {showsEfforts && <div className="pf-settings-efforts"><dt>支持的思考档位</dt><dd>
            {reportedEfforts?.length ? <ul aria-label="目录报告的思考档位">{reportedEfforts.map(level =>
              <li key={level} className="pf-settings-badge" data-tone="blue">{effortLabel(level)}</li>)}</ul> :
              harness === 'claude' ? '不支持。' : model.reasoning === false ? '未开启思考。' : reportedEfforts ? '目录未报告可用档位。'
                : model.reasoning === undefined ? `沿用 ${runtime} 默认。` : '档位未知。'}
          </dd></div>}
        </dl>;
  const enable = toggle && <InlineSwitch layout="bare" label={`启用 ${model.name}`}
      checked={model.enabled !== false} disabled={disabled} onChange={toggle} />;
  if (fold) return <>
    <FoldRow {...fold} role="group" aria-label={model.name} name={<span title={model.id}>{model.name}</span>} note={modelNote(model, harness)} control={enable}>
      {saveMetadata && model.configured ? <ModelValues model={model} configured={model.configured} disabled={disabled} onSave={saveMetadata} />
        : <SettingBlock>{facts}</SettingBlock>}
    </FoldRow>
    {refusal && links?.(refusal)}
  </>;
  return <div className="pf-settings-model-row" data-enabled={model.enabled !== false}>
    <details>
      <summary>
        <Icon name="chevron" />
        <span className="pf-settings-model-name"><strong>{model.name}</strong>{model.id !== model.name && <small><code>{model.id}</code></small>}</span>
        <StatusBadge label={thinking} tone={model.reasoning === true || (harness === 'claude' && model.efforts?.length) ? 'blue' : undefined} />
        {model.enabled === false && <StatusBadge label="已停用" tone="amber" />}
      </summary>
      <div className="pf-settings-model-metadata">
        {saveMetadata && model.configured ? <ModelMetadata model={model} configured={model.configured}
          onSave={disabled ? undefined : saveMetadata} /> : facts}
        {model.enabled === false && <p className="pf-settings-muted">已停用：不出现在模型选择和默认值中，启用后可改参数。</p>}
      </div>
    </details>
    {toggle && <div className="pf-settings-model-toggle">{enable}</div>}
    {refusal && links?.(refusal)}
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

/** A desktop's rows of a managed Pi model's values: each saves by itself; empty and 默认 fall back to Pi's defaults. */
function ModelValues({ model, configured, disabled, onSave }: {
  model: SettingsModel; configured: SettingsModel; disabled: boolean; onSave: (metadata: SettingsModelMetadata) => Promise<void>;
}) {
  // A level is written with the connection's version, which the one before it changes: one at a time.
  const [saving, setSaving] = useState(false);
  const number = (field: MetadataNumber, label: string, placeholder = '未知') => <InlineField layout="bare" label={label} placeholder={placeholder}
    value={configured[field]?.toString() ?? ''} inputMode="decimal" validate={numberCheck(field)}
    onSave={disabled ? undefined : value => onSave({ [field]: value === '' ? null : Number(value) })} />;
  const levels = configured.reasoning === undefined ? ['default'] : piEffortOrder.filter(level => configured.efforts?.includes(level));
  return <>
    <SettingRow label="上下文长度">{number('contextTokens', '上下文长度', model.contextTokens && `Pi 当前 ${model.contextTokens.toLocaleString('zh-CN')}` || undefined)}</SettingRow>
    <SettingRow label="图片"><InlineRadio layout="bare" label="图片" options={imageOptions} disabled={disabled}
      value={configured.imageInput === undefined ? '' : String(configured.imageInput)} onChange={value => onSave({ imageInput: value ? value === 'true' : null })} /></SettingRow>
    <SettingRow label="思考档位" help="先确认网关支持思考参数。"><InlineChecks className="pf-levels" label="思考档位" values={levels} disabled={disabled || saving}
      options={[{ value: 'default', label: '默认' }, ...piEffortOrder.map(value => ({ value, label: effortLabel(value) }))]}
      onChange={async next => {
        setSaving(true);
        try { await onSave({ efforts: next.includes('default') && levels[0] !== 'default' ? null : next.filter(level => level !== 'default') }); } finally { setSaving(false); }
      }} /></SettingRow>
    <SettingRow label="价格（美元／百万 tokens）"><span className="pf-set-value">输入</span>{number('inputPrice', '输入价格')}
      <span className="pf-set-value">输出</span>{number('outputPrice', '输出价格')}</SettingRow>
  </>;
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
      {effortLabel(level)}</label>)}
    <small id={`${id}-efforts`}>先确认网关支持思考参数；极高、最高按档位名发给服务商。</small>
  </fieldset>;
}
