import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SettingsCapacity, SettingsCatalogModel, SettingsCell, SettingsCellInput, SettingsComponentsCheck, SettingsHarnessChange, SettingsHarnessDefaults,
  SettingsFailures, SettingsHarnessCatalogs, SettingsPiAuthorization, SettingsRotateResult, SettingsRotateStatus, SettingsServerStatus, SettingsSnapshot, SettingsTier,
  SettingsHostInfo, SettingsViewProps } from './types.ts';
import { connectionLost, HostError, hostJson, hostText } from '../host-login.ts';
import { useReadAgain } from '../after-outage.ts';
import type { Method } from '../../shared/pi-web.ts';
import type { PermissionChoice, PermissionPreset } from '../../shared/contract.ts';
import { object } from '../../shared/wire.ts';
import { recordBundleCheck, storageKey } from '../update-watch.ts';

/**
 * A refusal is a HostError; its body's `source` is 'pf' when the workstation passes a pf refusal on as is. A refusal worded
 * for the page keeps pf's own words as `detail` for the 「详情」 fold (useSettingsAction).
 */
const request = (path: string, signal?: AbortSignal, method: Method = 'GET', body?: unknown) => hostJson(path, { signal, method, body });


function nonempty(value: unknown): value is string {
  return typeof value === 'string' && Boolean(value.trim());
}

function nonnegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function readHarnessCatalogs(value: unknown): SettingsHarnessCatalogs | undefined {
  if (value === undefined) return;
  const catalogs = object(value);
  if (!catalogs) throw new Error('主机返回了无效的 Harness 模型目录。');
  const result: SettingsHarnessCatalogs = {};
  for (const harness of ['pi', 'claude'] as const) {
    const rows = catalogs[harness];
    if (rows === undefined) continue;
    if (!Array.isArray(rows)) throw new Error('主机返回了无效的 Harness 模型目录。');
    result[harness] = rows.map((item: unknown): SettingsCatalogModel => {
      const { id, name, provider, providerName, reasoning, efforts, contextTokens, imageInput, inputPrice, outputPrice } = object(item) ?? {};
      if (!nonempty(id) || !nonempty(name) || (provider !== undefined && !nonempty(provider)) || (providerName !== undefined && !nonempty(providerName))) {
        throw new Error('主机返回了无效的 Harness 模型目录。');
      }
      return {
        id, name, provider,
        ...(providerName !== undefined && { providerName }),
        ...(typeof reasoning === 'boolean' && { reasoning }),
        ...(Array.isArray(efforts) && efforts.every(nonempty) && { efforts: [...new Set(efforts)] }),
        ...(nonnegativeNumber(contextTokens) && { contextTokens }),
        ...(typeof imageInput === 'boolean' && { imageInput }),
        ...(nonnegativeNumber(inputPrice) && { inputPrice }),
        ...(nonnegativeNumber(outputPrice) && { outputPrice }),
      };
    });
  }
  return result;
}

function readPiAuthorizations(value: unknown): SettingsPiAuthorization[] | undefined {
  if (value === undefined) return;
  if (!Array.isArray(value)) throw new Error('主机返回了无效的 Pi 授权状态。');
  return value.map((item: unknown) => {
    const { provider, method } = object(item) ?? {};
    if (!nonempty(provider) || (method !== 'api-key' && method !== 'oauth' && method !== 'unknown')) {
      throw new Error('主机返回了无效的 Pi 授权状态。');
    }
    return { provider, method };
  });
}

const capacityKeys = new Set<unknown>(['max_concurrent_jobs', 'max_concurrent_bars', 'bar_load_threshold']);
const positive = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value > 0;

/** The Host capacity as the page shows it; undefined when the host sent none or an unreadable one (the section says so). */
function readCapacity(value: unknown): SettingsCapacity | undefined {
  const { cpus, memoryMiB, rows } = object(value) ?? {};
  if (!positive(cpus) || !positive(memoryMiB) || !Array.isArray(rows)) return;
  const read = rows.map((item: unknown) => {
    const { key, value: set, default: fallback } = object(item) ?? {};
    return capacityKeys.has(key) && (set === null || positive(set)) && positive(fallback)
      ? { key: key as SettingsCapacity['rows'][number]['key'], value: set as number | null, default: fallback } : undefined;
  });
  if (read.some(row => !row) || new Set(read.map(row => row!.key)).size !== capacityKeys.size || read.length !== capacityKeys.size) return;
  return { cpus, memoryMiB, rows: read as SettingsCapacity['rows'] };
}

async function readSettings(signal: AbortSignal): Promise<SettingsSnapshot> {
  const row = await request('/api/settings', signal);
  const lists = ['harnessDefaults', 'cells', 'tiers'] as const;
  for (const field of lists) {
    if (row[field] !== undefined && !Array.isArray(row[field])) throw new Error('主机返回了无效的设置列表。');
  }
  const { bundleVersion, bundlePreviousVersion } = row;
  if (bundleVersion !== undefined && (typeof bundleVersion !== 'string' || !bundleVersion.trim())) {
    throw new Error('主机返回了无效的版本号。');
  }
  if (bundlePreviousVersion !== undefined) {
    if (!bundleVersion || (bundlePreviousVersion !== null && (typeof bundlePreviousVersion !== 'string' || !bundlePreviousVersion.trim()))) {
      throw new Error('主机返回了无效的上一版版本号。');
    }
  }
  const harnessCatalogs = readHarnessCatalogs(row.harnessCatalogs);
  const piAuthorizations = readPiAuthorizations(row.piAuthorizations);
  if (!lists.some(field => Object.hasOwn(row, field)) && !harnessCatalogs && !piAuthorizations && !row.issues && !row.version && !bundleVersion) {
    throw new Error('主机未返回设置数据。');
  }
  if (row.canAddCells !== undefined && typeof row.canAddCells !== 'boolean') throw new Error('主机返回了无效的添加 AIHub 权限。');
  const capacity = readCapacity(row.capacity);
  return { ...row as SettingsSnapshot, capacity, canWriteCapacity: Boolean(capacity && row.canWriteCapacity === true), harnessCatalogs,
    piAuthorizations, failures: readFailures(row.failures) };
}

const failureAreas = new Set(['cells', 'tiers', 'version']);

/** Each area's failure with pf's cause; anything else is left out. */
function readFailures(value: unknown): SettingsFailures | undefined {
  const entries = Object.entries(object(value) ?? {}).flatMap(([area, item]) => {
    const { reason, detail } = object(item) ?? {};
    return failureAreas.has(area) && nonempty(reason) ? [[area, { reason, ...(nonempty(detail) ? { detail } : {}) }] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function cellAddFailure(status: number) {
  if (status === 403) return '当前账号无权添加 AIHub。';
  if (status === 400 || status === 422) return '主机拒绝了此配置，请检查 AIHub ID、地址和密钥。';
  if (status === 409) return 'AIHub 配置冲突或无法确认写入，请刷新列表核对。';
  return '无法确认是否已添加 AIHub，请刷新列表核对。';
}

async function addCell({ id, server, apiKey }: SettingsCellInput): Promise<SettingsCell> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-add', id, server, apiKey });
  } catch (error) {
    // This request carries a credential. Never render the route's error text or a fetch exception; a lost login says the
    // renewal's reason (the login check answers before the route runs).
    const status = error instanceof HostError && error.outcome !== 'unknown' ? error.status : undefined;
    throw new Error(status === undefined ? hostText.unknown : status === 401 ? (error as HostError).message : cellAddFailure(status));
  }
  const cell = result.cell as SettingsCell | undefined;
  if (result.kind !== 'cell-add' || cell?.id !== id || typeof cell.name !== 'string' || !cell.name) {
    throw new Error('无法确认是否已添加 AIHub，请刷新列表核对。');
  }
  // Keep only the public projection, even if the receipt contains extra fields.
  const { name, state, server: address, description, configPath, workspaces, machineId, running, pending, limit,
    effectiveLimit, draining, executionDisabled, executionDisabledReason, heartbeat } = cell;
  return { id, name, state, server: address, description, configPath, workspaces, machineId, running, pending, limit,
    effectiveLimit, draining, executionDisabled, executionDisabledReason, heartbeat };
}

const rotateStatuses = new Set<unknown>(['pending-drain', 'applied', 'unchanged', 'saved', 'overridden'] satisfies SettingsRotateStatus[]);

/** No answer, or a lost login: its own sentence. pf never echoes the key; a reply that does is not shown. */
function rotateFailure(error: unknown, apiKey: string) {
  if (!(error instanceof HostError) || error.status === undefined || error.outcome === 'unknown' || error.status === 401) {
    return new Error(error instanceof HostError ? error.message : hostText.unknown, { cause: error });
  }
  if (error.status === 503) return new Error('Polyforge 服务未运行，无法校验新密钥，未做更改。');
  const text = error.message.includes(apiKey) ? '' : error.message;
  if (error.status === 409) return error.reworded('新密钥未通过校验，未做更改。', text);
  return new Error(text || hostText.failed(error.status));
}

/** pf cell rotate-key verifies the key against the Cell's Hub before writing it (polyforge#289). */
async function rotateCellKey({ id, apiKey }: { id: string; apiKey: string }): Promise<SettingsRotateResult> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-rotate-key', id, apiKey });
  } catch (error) {
    throw rotateFailure(error, apiKey);
  }
  if (result.kind !== 'cell-rotate-key' || result.id !== id || !rotateStatuses.has(result.status)) {
    throw new Error('无法确认密钥是否已更换，请刷新列表核对。');
  }
  const detail = typeof result.detail === 'string' && !result.detail.includes(apiKey) ? result.detail.slice(0, 500) : '';
  return { status: result.status as SettingsRotateStatus, ...(detail ? { detail } : {}) };
}

const serverStatuses = new Set<unknown>(['switched', 'pending', 'unchanged', 'saved'] satisfies SettingsServerStatus[]);

/** pf cell set-server: the host checks the new address before pf writes it; its refusal reads as pf's detail. */
async function setCellServer({ id, server }: { id: string; server: string }): Promise<{ status: SettingsServerStatus }> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-server', id, server });
  } catch (error) {
    if (error instanceof HostError && error.status === 503) throw new Error('Polyforge 服务未运行，无法校验新地址，未做更改。', { cause: error });
    throw error instanceof HostError && error.outcome !== 'unknown' && error.status === 409
      ? error.reworded('新地址未通过校验，未做更改。', error.message) : error;
  }
  if (result.kind !== 'cell-server' || result.id !== id || !serverStatuses.has(result.status)) {
    throw new Error('无法确认地址是否已修改，请刷新列表核对。');
  }
  return { status: result.status as SettingsServerStatus };
}

/** pf cell remove: the workstation refuses the default Cell itself; pf refuses a Cell that still holds work. */
async function removeCell({ id }: { id: string }): Promise<void> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-remove', id });
  } catch (error) {
    // pf's own refusal reads as its detail under the page's sentence.
    throw error instanceof HostError && error.outcome !== 'unknown' && error.body.source === 'pf'
      ? error.reworded('无法移除 AIHub，未做更改。', error.message) : error;
  }
  if (result.kind !== 'cell-remove' || result.id !== id) throw new Error('无法确认 AIHub 是否已移除，请刷新列表核对。');
}

let channelRevision = 0;

const roomOf = (value: unknown) => {
  const { needBytes, availableBytes } = object(value) ?? {};
  return Number.isSafeInteger(needBytes) && Number.isSafeInteger(availableBytes) && (needBytes as number) > 0 && (availableBytes as number) >= 0
    ? { needBytes: needBytes as number, availableBytes: availableBytes as number } : undefined;
};

/**
 * The host's Bundle against its channels: GET /api/settings/components answers the host's last check (the background
 * read, update-watch.ts; the popover opening), POST has it check now (`now`, the popover's 「检查更新」).
 */
export async function checkComponents(signal: AbortSignal, now = false): Promise<SettingsComponentsCheck> {
  const revision = channelRevision;
  const { current, latest, previous, kind, upgradable, blocked, requiredBase, blockedMessage, channel, staged, space } =
    await request('/api/settings/components', signal, now ? 'POST' : 'GET', now ? {} : undefined);
  if (revision !== channelRevision) throw new Error('更新频道已变更，请重新检查。');
  if (typeof current !== 'string' || typeof latest !== 'string' || !current || !latest ||
      (previous !== undefined && previous !== null && typeof previous !== 'string')) {
    throw new Error('主机未返回有效的组件版本。');
  }
  if (kind !== 'bundle' || typeof upgradable !== 'boolean') throw new Error('主机未返回有效的组件更新状态。');
  // A host before M names none of these; a blocked release is never upgradable.
  const refused = !upgradable && typeof blocked === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(blocked) ? {
    blocked,
    ...(Number.isSafeInteger(requiredBase) && (requiredBase as number) > 0 && { requiredBase: requiredBase as number }),
    ...(typeof blockedMessage === 'string' && blockedMessage && blockedMessage.length <= 2000 && { blockedMessage }),
  } : {};
  return { current, latest, previous, kind, upgradable, ...refused,
    ...(typeof channel === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(channel) && { channel }),
    ...(upgradable && (staged === 'downloading' || staged === 'ready') && { staged }),
    ...(upgradable && roomOf(space) && { space: roomOf(space) }) };
}

function hostInfoFrom(value: unknown): SettingsHostInfo {
  const { dev, channel, choices } = object(value) ?? {};
  const name = (item: unknown) => typeof item === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(item);
  if (!(dev === null || typeof dev === 'boolean') || !(channel === null || name(channel)) || !Array.isArray(choices) || !choices.every(name)) {
    throw new Error('主机返回了无效的更新频道。');
  }
  return { dev: dev as boolean | null, channel: channel as string | null, choices: choices as string[] };
}

/** The host's 开发版 and update channel (设置 › 主机 › 此主机). */
export async function readHostInfo(signal?: AbortSignal): Promise<SettingsHostInfo> {
  return hostInfoFrom(await request('/api/settings/host-info', signal));
}

/** Changes 开发版 or the channel the host's checks start from; it installs nothing, the host checks again at once. */
export async function saveHostInfo(change: { dev?: boolean; channel?: string }): Promise<SettingsHostInfo> {
  const saved = hostInfoFrom(await request('/api/settings/host-info', undefined, 'POST', change));
  // A successful change makes the old channel's background answer stale in this tab and its sibling tabs.
  channelRevision++;
  try { localStorage.removeItem(storageKey); } catch { /* storage may be unavailable */ }
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new StorageEvent('storage', { key: storageKey }));
    window.dispatchEvent(new CustomEvent('pf-host-update-channel-changed', { detail: saved.channel }));
  }
  return saved;
}

const terminalsPath = '/api/workstation/terminals';

/** The terminals running on this page's workstation, every login's: an update closes them. */
export async function runningTerminals(): Promise<number> {
  const { running } = await request(terminalsPath);
  if (typeof running !== 'number' || !Number.isSafeInteger(running) || running < 0) throw new Error('主机未返回有效的终端数量。');
  return running;
}

/** Closes every terminal on this page's workstation, once its user confirmed an update; resolves when they are gone. */
export async function closeTerminals(): Promise<void> {
  await request(terminalsPath, undefined, 'DELETE');
}

const sessionDefaultsPath = '/api/settings/session-defaults';
const defaultFields = ['model', 'effort'] as const;

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
function isChoice(value: unknown): value is PermissionChoice {
  const row = object(value);
  return Boolean(row) && isText(row!.id) && isText(row!.label) && (row!.tag === undefined || isText(row!.tag)) &&
    typeof row!.description === 'string' && Boolean(object(row!.access));
}
/** A row's new-session point (session-defaults.ts): the requested point and the preset table; absent on an older host. */
function validPermission(value: unknown): boolean {
  const row = object(value);
  if (value === undefined) return true;
  return Boolean(row) && isChoice(row!.requested) && (row!.description === undefined || typeof row!.description === 'string') &&
    Array.isArray(row!.presets) && row!.presets.every(preset => isChoice(preset) && typeof (preset as PermissionPreset).available === 'boolean');
}

function sessionDefaultsFrom(value: unknown): SettingsHarnessDefaults[] {
  const validChoice = (candidate: unknown): candidate is { value: string; label: string } => {
    if (!candidate || typeof candidate !== 'object') return false;
    return 'value' in candidate && typeof candidate.value === 'string' &&
      'label' in candidate && typeof candidate.label === 'string' && Boolean(candidate.label);
  };
  const validRow = (candidate: unknown): candidate is SettingsHarnessDefaults => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const row = candidate as Record<string, unknown>;
    return (row.harness === 'pi' || row.harness === 'claude') && validPermission(row.permission) &&
      (row.effortDescription === undefined || typeof row.effortDescription === 'string') && defaultFields.every(field => {
        const selected = row[field];
        const options = row[`${field}Options`];
        return typeof selected === 'string' && Array.isArray(options) && options.every(validChoice) &&
          new Set(options.map(option => option.value)).size === options.length &&
          (selected === '' || options.some(option => option.value === selected));
      });
  };
  if (!Array.isArray(value) || value.length !== 2 || !value.every(validRow) || value[0].harness === value[1].harness) {
    throw new Error('主机未返回有效的会话默认值。');
  }
  return value;
}

export async function readWorkstationSessionDefaults(signal?: AbortSignal): Promise<SettingsHarnessDefaults[]> {
  return sessionDefaultsFrom((await request(sessionDefaultsPath, signal)).harnessDefaults);
}

export async function saveWorkstationSessionDefault(input: SettingsHarnessChange): Promise<SettingsHarnessDefaults[]> {
  const result = await request(sessionDefaultsPath, undefined, 'POST', input);
  const rows = sessionDefaultsFrom(result.harnessDefaults);
  const saved = object(result.saved);
  const row = rows.find(candidate => candidate.harness === input.harness);
  // The host echoes what it saved: the field's value, or the point (compared as the host's JSON of it).
  const confirmed = 'access' in input
    ? saved?.harness === input.harness && JSON.stringify(saved.access) === JSON.stringify(input.access) &&
      JSON.stringify(row?.permission?.requested.access) === JSON.stringify(input.access)
    : saved?.harness === input.harness && saved.field === input.field && saved.value === input.value && row?.[input.field] === input.value;
  if (!confirmed) throw new Error('无法确认会话默认值保存结果。');
  return rows;
}

/** A scope's reads and writes: `epoch` counts its writes, so a read that started before one is not shown. */
type ReadScope = { epoch: number };
type ScopedLoad<T, F> = { scope: ReadScope; revision: number; data?: T; failure?: F };

/**
 * One host read kept per scope (pass a changed scope on reconnect), read while `active` and again on refresh(). A
 * write (`wrote`) ends the reads already running: an answer from before it is dropped and read again, so it never
 * shows over the write; `project` updates what is shown meanwhile. A failed read keeps what this scope read before.
 */
function useScopedRead<T, F>(scope: string | undefined, active: boolean, read: (signal: AbortSignal) => Promise<T>,
  failed: (error: unknown) => F) {
  const generation = useMemo<ReadScope | undefined>(() => scope ? { epoch: 0 } : undefined, [scope]);
  const [load, setLoad] = useState<ScopedLoad<T, F>>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  // No answer leaves the read running as far as the page shows (the connection bar says why); it goes again once back.
  const lost = useReadAgain(refresh);
  useEffect(() => {
    if (!generation) { setLoad(undefined); return; }
    if (!active) return;
    const controller = new AbortController();
    const epoch = generation.epoch;
    function finish(commit: () => void) {
      if (controller.signal.aborted) return;
      if (epoch !== generation!.epoch) refresh();
      else commit();
    }
    read(controller.signal).then(data => finish(() => setLoad({ scope: generation, revision, data })),
      error => finish(() => connectionLost(error) ? lost() : setLoad(previous => ({ scope: generation, revision,
        data: previous?.scope === generation ? previous.data : undefined, failure: failed(error) }))));
    return () => controller.abort();
  }, [generation, active, revision, refresh, read, failed, lost]);
  const current = generation && load?.scope === generation ? load : undefined;
  const loading = Boolean(active && generation && current?.revision !== revision);
  function wrote(project?: (data: T) => T) {
    if (!generation) return;
    generation.epoch++;
    if (project) setLoad(previous => previous?.scope === generation && previous.data ? { ...previous, data: project(previous.data) } : previous);
  }
  return { current, loading, refresh, wrote };
}

const sessionDefaultsFailure = (error: unknown) => error instanceof Error ? error.message : '当前无法读取会话默认值。';
const settingsFailure = (error: unknown) => ({ message: error instanceof Error ? error.message : '当前无法读取主机设置。',
  status: error instanceof HostError ? error.status : undefined });

/** Pass a changed scope on reconnect. Load only while the browser is authenticated. */
export function useWorkstationSessionDefaults(scope: string | undefined, active: boolean) {
  const { current, loading, refresh, wrote } = useScopedRead(scope, active, readWorkstationSessionDefaults, sessionDefaultsFailure);
  // The scope's last save; the next one starts after it (the host applies them one at a time too).
  const queue = useMemo(() => scope ? { saving: Promise.resolve() } : undefined, [scope]);
  const onChangeHarnessDefault: SettingsViewProps['onChangeHarnessDefault'] = queue && current?.data && !current.failure && active && !loading ? async input => {
    // Each default applies on change (settings/inline.tsx): one changed while another saves waits its turn instead of
    // being refused, so a quick model-then-Effort change keeps both.
    const save = queue.saving.then(async () => {
      const rows = await saveWorkstationSessionDefault(input);
      wrote(() => rows);
    });
    queue.saving = save.catch(() => undefined);
    return save;
  } : undefined;
  return {
    harnessDefaults: current?.data,
    onChangeHarnessDefault,
    sessionDefaultsLoading: loading,
    sessionDefaultsError: loading ? undefined : current?.failure,
    onRefreshSessionDefaults: scope ? refresh : undefined,
  };
}

/** Pass a changed scope on reconnect. Load only while the browser is authenticated. */
export function useWorkstationSettings(scope: string | undefined, active: boolean) {
  const { current: load, loading, refresh, wrote } = useScopedRead(scope, active, readSettings, settingsFailure);
  const current = load && { snapshot: load.data, error: load.failure?.message, status: load.failure?.status };
  const error = loading ? undefined : current?.error;
  const update = (project: (snapshot: SettingsSnapshot) => SettingsSnapshot) => wrote(project);
  const onSaveTier: SettingsViewProps['onSaveTier'] = current?.snapshot?.canWriteTiers ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'tier', ...input });
    const tier = result.tier as SettingsTier | undefined;
    if (result.kind !== 'tier' || tier?.id !== input.id || !Array.isArray(tier.candidates) ||
        tier.candidates.length !== input.candidates.length || tier.candidates.some((item, index) => item !== input.candidates[index])) {
      throw new Error('无法确认主机默认回退链的写入结果。');
    }
    // The host default chain is the one row listed (polyforge#316); emptied, it reads 未配置 again.
    const candidates = [...input.candidates];
    update(snapshot => ({ ...snapshot,
      tiers: (snapshot.tiers ?? []).map(item => item.id === input.id ? { ...item, candidates } : item) }));
  } : undefined;
  const onSetHostCapacity: SettingsViewProps['onSetHostCapacity'] = current?.snapshot?.canWriteCapacity ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'host-capacity', ...input });
    const capacity = result.kind === 'host-capacity' ? readCapacity(result.capacity) : undefined;
    if (!capacity || capacity.rows.find(row => row.key === input.key)?.value !== input.value) throw new Error('无法确认运行容量的写入结果。');
    update(snapshot => ({ ...snapshot, capacity }));
  } : undefined;
  const onSetCellLimit: SettingsViewProps['onSetCellLimit'] = current?.snapshot?.canWriteCells ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-limit', ...input });
    const cell = result.cell as SettingsCell | undefined;
    if (result.kind !== 'cell-limit' || cell?.id !== input.id || cell.limit !== input.limit) throw new Error('无法确认 AIHub 写入结果。');
    // The limit receipt carries no timeouts; keep the ones already read.
    update(snapshot => ({ ...snapshot, cells: snapshot.cells?.map(row => row.id === cell.id ? { ...row, ...cell } : row) }));
  } : undefined;
  const onSetCellTimeout: SettingsViewProps['onSetCellTimeout'] = current?.snapshot?.canWriteCells ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-timeout', ...input });
    const field = input.key === 'step_timeout' ? 'stepTimeout' : 'stallWindow';
    const value = result.value;
    if (result.kind !== 'cell-timeout' || result.id !== input.id || result.key !== input.key ||
        (value !== null && typeof value !== 'string') || (value === null) !== (input.value === null)) {
      throw new Error('无法确认 AIHub 超时设置写入结果。');
    }
    update(snapshot => ({ ...snapshot, cells: snapshot.cells?.map(row => row.id === input.id ? { ...row, [field]: value } : row) }));
  } : undefined;
  const onAddCell: SettingsViewProps['onAddCell'] = active && !loading && !error && current?.snapshot?.canAddCells === true ? async input => {
    const cell = await addCell(input);
    update(snapshot => ({ ...snapshot, cells: [...(snapshot.cells ?? []).filter(row => row.id !== cell.id), cell] }));
  } : undefined;
  const onRotateCellKey: SettingsViewProps['onRotateCellKey'] = active && !loading && !error && current?.snapshot ? async input => {
    const result = await rotateCellKey(input);
    refresh();
    return result;
  } : undefined;
  const onSetCellServer: SettingsViewProps['onSetCellServer'] = active && !loading && !error && current?.snapshot ? async input => {
    const result = await setCellServer(input);
    refresh();
    return result;
  } : undefined;
  const onRemoveCell: SettingsViewProps['onRemoveCell'] = active && !loading && !error && current?.snapshot ? async input => {
    await removeCell(input);
    refresh();
  } : undefined;
  const snapshot = current?.snapshot;
  return {
    ...snapshot,
    // The whole settings are read again after a check only when it found other installed versions than the snapshot's
    // (or failed, so it found none): that read spawns 5+N pf processes, and the popover waits for it.
    checkComponents: active && (snapshot?.bundleVersion || snapshot?.version) ? async (signal: AbortSignal, now?: boolean) => {
      let report: SettingsComponentsCheck | undefined;
      // The brand's newer-version mark follows each answer (update-watch.ts).
      try { return report = recordBundleCheck(await checkComponents(signal, now)); }
      finally {
        const same = report && report.current === snapshot.bundleVersion &&
          (report.previous === undefined || report.previous === snapshot.bundlePreviousVersion);
        if (!signal.aborted && !same) refresh();
      }
    } : undefined,
    polyforgeSettingsRead: { loading, error, status: loading ? undefined : current?.status },
    settingsLoading: loading,
    settingsError: error,
    onRefreshSettings: scope ? refresh : undefined,
    onSaveTier,
    onSetHostCapacity,
    onAddCell,
    onSetCellLimit,
    onSetCellTimeout,
    onRotateCellKey,
    onSetCellServer,
    onRemoveCell,
  };
}
