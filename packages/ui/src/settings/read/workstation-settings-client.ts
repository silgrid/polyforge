import { useMemo } from 'react';
import { parseHostVersion } from '@polyforge/contract';
import type { HostConfig, HubSection, Patch, ProjectSettings, Snapshot, WorkspaceSection } from '@polyforge/settings';
import type { SettingsCapacity, SettingsCell, SettingsCellInput, SettingsHarnessChange, SettingsHarnessDefaults,
  SettingsRotateResult, SettingsRotateStatus, SettingsServerStatus, SettingsViewProps } from '../../kit/settings/types.ts';
import { HostError, hostJson, hostText } from '../../kit/host-login.ts';
import { useScopedRead } from '../../kit/after-outage.ts';
import type { Method } from '../../kit/http-outcome.ts';
import type { PermissionChoice, PermissionPreset } from '@polyforge/contract';
import { object } from '@polyforge/contract';

type SectionChange = { cas: string } & (
  | { kind: 'host'; patch: Patch<HostConfig> }
  | { kind: 'hub'; id: string; patch: Patch<Pick<HubSection, 'heartbeat_every'>> }
  | { kind: 'project'; path: string; name: string; patch: Patch<Omit<ProjectSettings, 'hub'>> });
type SettingsSnapshot = Pick<SettingsViewProps, 'cells' | 'canAddCells' | 'tiers' | 'capacity' | 'stepTimeout' | 'stallWindow' |
  'harnessDefaults' | 'harnessCatalogs' | 'piAuthorizations' | 'failures' | 'issues' | 'bundleVersion'> & {
  version?: string;
  config?: { host: Snapshot<HostConfig>; hub: Record<string, Snapshot<HubSection>>; workspace: Record<string, Snapshot<WorkspaceSection>> };
  canWriteTiers?: boolean;
  canWriteCapacity?: boolean;
  canWriteCells?: boolean;
};

/**
 * A refusal is a HostError; its body's `source` is 'pf' when the workstation passes a pf refusal on as is. A refusal worded
 * for the page keeps pf's own words as `detail` for the 「详情」 fold (useSettingsAction).
 */
const request = (path: string, signal?: AbortSignal, method: Method = 'GET', body?: unknown) => hostJson(path, { signal, method, body });


/** The host's release (`/api/version`): the Bundle version the brand and 此主机 show; undefined when the host names none. */
async function bundleVersion(signal: AbortSignal): Promise<string | undefined> {
  const release = await request('/api/version', signal).catch(() => undefined);
  return parseHostVersion(release?.version) ? release!.version as string : undefined;
}

async function readSettings(signal: AbortSignal): Promise<SettingsSnapshot> {
  const [row, version] = await Promise.all([request('/api/settings', signal), bundleVersion(signal)]);
  const lists = ['harnessDefaults', 'cells', 'tiers'] as const;
  for (const field of lists) {
    if (row[field] !== undefined && !Array.isArray(row[field])) throw new Error('主机返回了无效的设置列表。');
  }
  if (!lists.some(field => Object.hasOwn(row, field)) && !row.harnessCatalogs && !row.piAuthorizations && !row.issues && !row.version) {
    throw new Error('主机未返回设置数据。');
  }
  if (row.canAddCells !== undefined && typeof row.canAddCells !== 'boolean') throw new Error('主机返回了无效的添加 AIHub 权限。');
  return { ...row as SettingsSnapshot, ...(version && { bundleVersion: version }) };
}

function cellAddFailure(status: number) {
  if (status === 403) return '当前账号无权添加 AIHub。';
  if (status === 400 || status === 422) return '主机拒绝了此配置，请检查 AIHub ID、地址和密钥。';
  if (status === 409) return 'AIHub 配置冲突或无法确认写入，请刷新列表核对。';
  return '无法确认是否已添加 AIHub，请刷新列表核对。';
}

async function addCell({ id, server, apiKey }: SettingsCellInput): Promise<SettingsCell> {
  try {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-add', id, server, apiKey });
    return result.cell as SettingsCell;
  } catch (error) {
    // This request carries a credential. Never render the route's error text or a fetch exception; a lost login says the
    // renewal's reason (the login check answers before the route runs).
    const status = error instanceof HostError && error.outcome !== 'unknown' ? error.status : undefined;
    throw new Error(status === undefined ? hostText.unknown : status === 401 ? (error as HostError).message : cellAddFailure(status));
  }
}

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


async function rotateCellKey({ id, apiKey }: { id: string; apiKey: string }): Promise<SettingsRotateResult> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-rotate-key', id, apiKey });
  } catch (error) {
    throw rotateFailure(error, apiKey);
  }
  const detail = typeof result.detail === 'string' && !result.detail.includes(apiKey) ? result.detail.slice(0, 500) : '';
  return { status: result.status as SettingsRotateStatus, ...(detail ? { detail } : {}) };
}


async function setCellServer({ id, server }: { id: string; server: string }): Promise<{ status: SettingsServerStatus }> {
  let result: Record<string, unknown>;
  try {
    result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-server', id, server });
  } catch (error) {
    if (error instanceof HostError && error.status === 503) throw new Error('Polyforge 服务未运行，无法校验新地址，未做更改。', { cause: error });
    throw error instanceof HostError && error.outcome !== 'unknown' && error.status === 409
      ? error.reworded('新地址未通过校验，未做更改。', error.message) : error;
  }
  return { status: result.status as SettingsServerStatus };
}


async function removeCell({ id }: { id: string }): Promise<void> {
  try {
    await request('/api/settings/config', undefined, 'POST', { kind: 'cell-remove', id });
  } catch (error) {
    // pf's own refusal reads as its detail under the page's sentence.
    throw error instanceof HostError && error.outcome !== 'unknown' && error.body.source === 'pf'
      ? error.reworded('无法移除 AIHub，未做更改。', error.message) : error;
  }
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
  // Refresh the section versions before resolving the save, without disabling the control that takes focus back.
  const update = async (project: (snapshot: SettingsSnapshot) => SettingsSnapshot) => {
    const fresh = current?.snapshot?.config && await readSettings(new AbortController().signal).catch(() => undefined);
    wrote(snapshot => ({ ...project(snapshot), config: fresh?.config }));
    if (current?.snapshot?.config && !fresh) refresh();
  };
  const editSection = active && !loading && !error && current?.snapshot?.config ? async (input: SectionChange) => {
    try {
      await request('/api/settings/config', undefined, 'POST', input);
      wrote();
    } finally {
      refresh();
    }
  } : undefined;
  const onSaveTier: SettingsViewProps['onSaveTier'] = current?.snapshot?.canWriteTiers ? async input => {
    await request('/api/settings/config', undefined, 'POST', { kind: 'tier', ...input });
    // The host default chain is the one row listed (polyforge#316); emptied, it reads 未配置 again.
    const candidates = [...input.candidates];
    await update(snapshot => ({ ...snapshot,
      tiers: (snapshot.tiers ?? []).map(item => item.id === input.id ? { ...item, candidates } : item) }));
  } : undefined;
  const onSetHostCapacity: SettingsViewProps['onSetHostCapacity'] = current?.snapshot?.canWriteCapacity ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'host-capacity', ...input });
    await update(snapshot => ({ ...snapshot, capacity: result.capacity as SettingsCapacity }));
  } : undefined;
  const onSetCellLimit: SettingsViewProps['onSetCellLimit'] = current?.snapshot?.canWriteCells ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'cell-limit', ...input });
    const cell = result.cell as SettingsCell;
    await update(snapshot => ({ ...snapshot, cells: snapshot.cells?.map(row => row.id === cell.id ? { ...row, ...cell } : row) }));
  } : undefined;
  const onSetHostTimeout: SettingsViewProps['onSetHostTimeout'] = current?.snapshot?.canWriteCapacity ? async input => {
    const result = await request('/api/settings/config', undefined, 'POST', { kind: 'host-timeout', ...input });
    const field = input.key === 'step_timeout' ? 'stepTimeout' : 'stallWindow';
    await update(snapshot => ({ ...snapshot, [field]: result.value as string | null }));
  } : undefined;
  const onAddCell: SettingsViewProps['onAddCell'] = active && !loading && !error && current?.snapshot?.canAddCells === true ? async input => {
    const cell = await addCell(input);
    await update(snapshot => ({ ...snapshot, cells: [...(snapshot.cells ?? []).filter(row => row.id !== cell.id), cell] }));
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
    polyforgeSettingsRead: { loading, error, status: loading ? undefined : current?.status },
    settingsLoading: loading,
    settingsError: error,
    onRefreshSettings: scope ? refresh : undefined,
    onSaveTier,
    onSetHostCapacity,
    onAddCell,
    onSetCellLimit,
    onSetHostTimeout,
    editSection,
    onRotateCellKey,
    onSetCellServer,
    onRemoveCell,
  };
}
