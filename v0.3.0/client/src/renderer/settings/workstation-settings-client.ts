import { useCallback, useEffect, useMemo, useState } from 'react';
import type { SettingsCatalogModel, SettingsCell, SettingsCellInput, SettingsComponentsCheck, SettingsHarnessChange, SettingsHarnessDefaults,
  SettingsFailures, SettingsHarnessCatalogs, SettingsPiAuthorization, SettingsRotateResult, SettingsRotateStatus, SettingsSnapshot, SettingsTier, SettingsValidation,
  SettingsViewProps } from './types.ts';
import { fetchWithLogin } from '../host-login.ts';

/** `source` is the reply's own `source` field: 'pf' when the workstation passes a pf refusal on as is. */
class SettingsHttpError extends Error {
  readonly status: number;
  readonly source?: string;

  constructor(status: number, message: string, source?: string) {
    super(message);
    this.status = status;
    this.source = source;
  }
}

/** A refusal worded for the page; pf's own words ride along as `detail` for the 「详情」 fold (useSettingsAction). */
class DetailedError extends Error {
  readonly detail: string;

  constructor(message: string, detail: string) {
    super(message);
    this.detail = detail;
  }
}

async function request(path: string, signal?: AbortSignal, method = 'GET', body?: unknown,
  failureMessage?: (status: number) => string): Promise<Record<string, unknown>> {
  const response = await fetchWithLogin(path, { method, signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  if (!response.ok && failureMessage) throw new SettingsHttpError(response.status, failureMessage(response.status));
  const data: unknown = await response.json().catch(() => undefined);
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new SettingsHttpError(response.status, `主机未返回设置数据（HTTP ${response.status}）。`);
  }
  const row = data as Record<string, unknown>;
  if (!response.ok) throw new SettingsHttpError(response.status,
    typeof row.error === 'string' ? row.error : `主机请求失败（HTTP ${response.status}）。`, typeof row.source === 'string' ? row.source : undefined);
  return row;
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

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

async function readSettings(signal: AbortSignal): Promise<SettingsSnapshot> {
  const row = await request('/api/settings', signal);
  const lists = ['harnessDefaults', 'cells', 'tiers', 'workflows'] as const;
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
  return { ...row as SettingsSnapshot, harnessCatalogs, piAuthorizations, failures: readFailures(row.failures) };
}

const failureAreas = new Set(['cells', 'tiers', 'workflows', 'version']);

/** Each area's failure with pf's cause; anything else is left out. */
function readFailures(value: unknown): SettingsFailures | undefined {
  const entries = Object.entries(object(value) ?? {}).flatMap(([area, item]) => {
    const { reason, detail } = object(item) ?? {};
    return failureAreas.has(area) && nonempty(reason) ? [[area, { reason, ...(nonempty(detail) ? { detail } : {}) }] as const] : [];
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function cellAddFailure(status: number) {
  if (status === 401) return '主机登录已失效，请重新登录后重试。';
  if (status === 403) return '当前账号无权添加 AIHub。';
  if (status === 400 || status === 422) return '主机拒绝了此配置，请检查 AIHub ID、地址和密钥。';
  if (status === 409) return 'AIHub 配置冲突或无法确认写入，请刷新列表核对。';
  return '无法确认是否已添加 AIHub，请刷新列表核对。';
}

async function addCell({ id, server, apiKey }: SettingsCellInput): Promise<SettingsCell> {
  let result: Record<string, unknown>;
  try {
    // This request carries a credential. Never render response error text or a fetch exception.
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-add', id, server, apiKey }, cellAddFailure);
  } catch (error) {
    if (error instanceof SettingsHttpError && error.status >= 400) throw error;
    throw new Error(error instanceof SettingsHttpError ? '无法确认是否已添加 AIHub，请刷新列表核对。' :
      '无法连接主机，请稍后刷新列表核对是否已添加。');
  }
  const cell = result.cell as SettingsCell | undefined;
  if (result.kind !== 'cell-add' || cell?.id !== id || typeof cell.name !== 'string' || !cell.name) {
    throw new Error('无法确认是否已添加 AIHub，请刷新列表核对。');
  }
  // Keep only the public projection, even if the receipt contains extra fields.
  const { name, state, server: address, description, configPath, workspaces, machineId, running, pending, limit,
    effectiveLimit, draining, executionDisabled, heartbeat } = cell;
  return { id, name, state, server: address, description, configPath, workspaces, machineId, running, pending, limit,
    effectiveLimit, draining, executionDisabled, heartbeat };
}

const rotateStatuses = new Set<unknown>(['pending-drain', 'applied', 'unchanged', 'saved', 'overridden'] satisfies SettingsRotateStatus[]);

function rotateFailure(error: SettingsHttpError, apiKey: string) {
  if (error.status === 401) return new Error('主机登录已失效，请重新登录后重试。');
  if (error.status === 503) return new Error('Polyforge 服务未运行，无法校验新 Token，未做更改。');
  // pf never echoes the key; a reply that does is not shown.
  const text = error.message.includes(apiKey) ? '' : error.message;
  if (error.status === 409) return new DetailedError('新 Token 未通过校验，未做更改。', text);
  return new Error(text || `主机请求失败（HTTP ${error.status}）。`);
}

/** pf cell rotate-key verifies the key against the Cell's Hub before writing it (polyforge#289). */
async function rotateCellKey({ id, apiKey }: { id: string; apiKey: string }): Promise<SettingsRotateResult> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-rotate-key', id, apiKey });
  } catch (error) {
    throw error instanceof SettingsHttpError ? rotateFailure(error, apiKey) : new Error('无法连接主机，请稍后刷新列表核对 Token 是否已更换。');
  }
  if (result.kind !== 'cell-rotate-key' || result.id !== id || !rotateStatuses.has(result.status)) {
    throw new Error('无法确认 Token 是否已更换，请刷新列表核对。');
  }
  const detail = typeof result.detail === 'string' && !result.detail.includes(apiKey) ? result.detail.slice(0, 500) : '';
  return { status: result.status as SettingsRotateStatus, ...(detail ? { detail } : {}) };
}

/** pf cell remove: the workstation refuses the default Cell itself; pf refuses a Cell that still holds work. */
async function removeCell({ id }: { id: string }): Promise<void> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-remove', id });
  } catch (error) {
    if (!(error instanceof SettingsHttpError)) throw new Error('无法连接主机，请稍后刷新列表核对 AIHub 是否已移除。');
    if (error.status === 401) throw new Error('主机登录已失效，请重新登录后重试。');
    throw error.source === 'pf' ? new DetailedError('无法移除 AIHub，未做更改。', error.message) : new Error(error.message);
  }
  if (result.kind !== 'cell-remove' || result.id !== id) throw new Error('无法确认 AIHub 是否已移除，请刷新列表核对。');
}

async function validateWorkflow(): Promise<SettingsValidation> {
  const result = await request('/api/settings/workflows/validate', undefined, 'POST');
  if (typeof result.ok !== 'boolean' || !Number.isSafeInteger(result.contract) || !Array.isArray(result.lanes) || !result.lanes.length ||
      !result.lanes.every(lane => lane && typeof lane.name === 'string' && typeof lane.ok === 'boolean' &&
        Array.isArray(lane.errors) && lane.errors.every((error: { code?: unknown }) => typeof error?.code === 'string')) ||
      result.ok !== result.lanes.every(lane => lane.ok)) {
    throw new Error('主机未返回有效的工作流校验报告。');
  }
  return result as SettingsValidation;
}

async function checkComponents(signal: AbortSignal): Promise<SettingsComponentsCheck> {
  const { current, latest, previous, kind, upgradable, blocked, requiredBase, blockedMessage } = await request('/api/settings/components', signal);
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
  return { current, latest, previous, kind, upgradable, ...refused };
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
const defaultFields = ['model', 'effort', 'permission'] as const;

function sessionDefaultsFrom(value: unknown): SettingsHarnessDefaults[] {
  const validChoice = (candidate: unknown): candidate is { value: string; label: string } => {
    if (!candidate || typeof candidate !== 'object') return false;
    return 'value' in candidate && typeof candidate.value === 'string' &&
      'label' in candidate && typeof candidate.label === 'string' && Boolean(candidate.label);
  };
  const validRow = (candidate: unknown): candidate is SettingsHarnessDefaults => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) return false;
    const row = candidate as Record<string, unknown>;
    return (row.harness === 'pi' || row.harness === 'claude') &&
      (row.permissionDescription === undefined || typeof row.permissionDescription === 'string') &&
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
  const saved = result.saved as Partial<SettingsHarnessChange> | undefined;
  if (saved?.harness !== input.harness || saved.field !== input.field || saved.value !== input.value ||
      rows.find(row => row.harness === input.harness)?.[input.field] !== input.value) {
    throw new Error('无法确认会话默认值保存结果。');
  }
  return rows;
}

/** `saving`: the last save of this scope; the next one starts after it (the host applies them one at a time too). */
type DefaultsScope = { saveEpoch: number; saving: Promise<void> };
type SessionDefaultsLoad = { scope: DefaultsScope; revision: number; rows?: SettingsHarnessDefaults[]; error?: string };

/** Pass a changed scope on reconnect. Load only while the browser is authenticated. */
export function useWorkstationSessionDefaults(scope: string | undefined, active: boolean) {
  const generation = useMemo<DefaultsScope | undefined>(() => scope ? { saveEpoch: 0, saving: Promise.resolve() } : undefined, [scope]);
  const [load, setLoad] = useState<SessionDefaultsLoad>();
  const [revision, setRevision] = useState(0);
  const onRefreshSessionDefaults = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!generation) { setLoad(undefined); return; }
    if (!active) return;
    const controller = new AbortController();
    const scopeState = generation;
    const epoch = scopeState.saveEpoch;
    function finish(commit: () => void) {
      if (controller.signal.aborted) return;
      if (epoch !== scopeState.saveEpoch) onRefreshSessionDefaults();
      else commit();
    }
    readWorkstationSessionDefaults(controller.signal).then(rows => finish(() => setLoad({ scope: generation, revision, rows })),
      error => finish(() => setLoad(previous => ({ scope: generation, revision,
        rows: previous?.scope === generation ? previous.rows : undefined,
        error: error instanceof Error ? error.message : '当前无法读取会话默认值。',
      }))));
    return () => controller.abort();
  }, [generation, active, revision, onRefreshSessionDefaults]);

  const current = generation && load?.scope === generation ? load : undefined;
  const loading = Boolean(active && generation && current?.revision !== revision);
  const onChangeHarnessDefault: SettingsViewProps['onChangeHarnessDefault'] = generation && current?.rows && !current.error && active && !loading ? async input => {
    // Each default applies on change (settings/inline.tsx): one changed while another saves waits its turn instead of
    // being refused, so a quick model-then-Effort change keeps both.
    const save = generation.saving.then(async () => {
      const rows = await saveWorkstationSessionDefault(input);
      generation.saveEpoch++;
      setLoad(previous => previous?.scope === generation ? { ...previous, rows, error: undefined } : previous);
    });
    generation.saving = save.catch(() => undefined);
    return save;
  } : undefined;
  return {
    harnessDefaults: current?.rows,
    onChangeHarnessDefault,
    sessionDefaultsLoading: loading,
    sessionDefaultsError: loading ? undefined : current?.error,
    onRefreshSessionDefaults: scope ? onRefreshSessionDefaults : undefined,
  };
}

type SettingsScope = { writeEpoch: number };
type Load = { scope: SettingsScope; revision: number; snapshot?: SettingsSnapshot; error?: string; status?: number };

/** Pass a changed scope on reconnect. Load only while the browser is authenticated. */
export function useWorkstationSettings(scope: string | undefined, active: boolean) {
  const generation = useMemo<SettingsScope | undefined>(() => scope ? { writeEpoch: 0 } : undefined, [scope]);
  const [load, setLoad] = useState<Load>();
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  useEffect(() => {
    if (!generation) { setLoad(undefined); return; }
    if (!active) return;
    const controller = new AbortController();
    const scopeState = generation;
    const epoch = scopeState.writeEpoch;
    function finish(commit: () => void) {
      if (controller.signal.aborted) return;
      if (epoch !== scopeState.writeEpoch) refresh();
      else commit();
    }
    readSettings(controller.signal).then(snapshot => finish(() => setLoad({ scope: generation, revision, snapshot })), error => finish(() => {
      setLoad(previous => ({ scope: generation, revision, snapshot: previous?.scope === generation ? previous.snapshot : undefined,
        status: error instanceof SettingsHttpError ? error.status : undefined,
        error: error instanceof Error ? error.message : '当前无法读取主机设置。' }));
    }));
    return () => controller.abort();
  }, [generation, active, revision, refresh]);
  const current = generation && load?.scope === generation ? load : undefined;
  const loading = Boolean(active && generation && current?.revision !== revision);
  const error = loading ? undefined : current?.error;
  const update = (project: (snapshot: SettingsSnapshot) => SettingsSnapshot) => {
    if (!generation) return;
    generation.writeEpoch++;
    setLoad(previous => previous?.scope === generation && previous.snapshot ? { ...previous, snapshot: project(previous.snapshot) } : previous);
  };
  const onSaveTier: SettingsViewProps['onSaveTier'] = current?.snapshot?.canWriteTiers ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'tier', ...input });
    const tier = result.tier as SettingsTier | undefined;
    if (result.kind !== 'tier' || tier?.id !== input.id || !Array.isArray(tier.candidates) ||
        tier.candidates.length !== input.candidates.length || tier.candidates.some((item, index) => item !== input.candidates[index])) {
      throw new Error('无法确认能力档写入结果。');
    }
    // An emptied tier has no row: a built-in name reads 未配置 again, any other tier is gone.
    const candidates = [...input.candidates];
    update(snapshot => {
      const tiers = snapshot.tiers ?? [];
      const row = tiers.find(item => item.id === input.id);
      return { ...snapshot, tiers: !row ? [...tiers, { id: input.id, name: input.id, candidates }] :
        !candidates.length && !row.builtin ? tiers.filter(item => item !== row) :
        tiers.map(item => item === row ? { ...row, candidates } : item) };
    });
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
  const onRemoveCell: SettingsViewProps['onRemoveCell'] = active && !loading && !error && current?.snapshot ? async input => {
    await removeCell(input);
    refresh();
  } : undefined;
  const snapshot = current?.snapshot;
  return {
    ...snapshot,
    // The whole settings are read again after a check only when it found other installed versions than the snapshot's
    // (or failed, so it found none): that read spawns 5+N pf processes, and the popover waits for it.
    checkComponents: active && (snapshot?.bundleVersion || snapshot?.version) ? async (signal: AbortSignal) => {
      let report: SettingsComponentsCheck | undefined;
      try { return report = await checkComponents(signal); }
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
    onValidateWorkflow: current?.snapshot ? validateWorkflow : undefined,
    onSaveTier,
    onAddCell,
    onSetCellLimit,
    onSetCellTimeout,
    onRotateCellKey,
    onRemoveCell,
  };
}
