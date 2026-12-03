import { useEffect, useRef, useState } from 'react';
import { isEditableConnection } from './connection-types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, EditableConnection, GatewayModel, ModelProbe, ModelProbeResult,
  SetModelsInput } from './connection-types.ts';
import type { SettingsModel, SettingsModelConnection, SettingsModelMetadata, SettingsViewProps } from './types.ts';
import { fetchWithLogin } from '../host-login.ts';

function sameMetadata(model: SettingsModel | undefined, input: SettingsModelMetadata) {
  const same = (actual: unknown, wanted: unknown) => (wanted ?? undefined) === actual;
  if (!model) return false;
  if (Object.hasOwn(input, 'contextTokens') && !same(model.contextTokens, input.contextTokens)) return false;
  if (Object.hasOwn(input, 'imageInput') && !same(model.imageInput, input.imageInput)) return false;
  // Pi stores a cleared price as zero while the other rate stays set.
  if (Object.hasOwn(input, 'inputPrice') && !same(model.inputPrice ?? null, input.inputPrice) && !(input.inputPrice === null && model.inputPrice === 0)) return false;
  if (Object.hasOwn(input, 'outputPrice') && !same(model.outputPrice ?? null, input.outputPrice) && !(input.outputPrice === null && model.outputPrice === 0)) return false;
  if (Object.hasOwn(input, 'efforts')) {
    const wanted = input.efforts;
    if (wanted === null) return model.efforts === undefined;
    const efforts = model.efforts;
    return efforts !== undefined && efforts.length === wanted?.length && efforts.every(level => wanted.includes(level));
  }
  return true;
}

async function readConnections(signal: AbortSignal, body?: Record<string, unknown>): Promise<EditableConnection[]> {
  const response = await fetchWithLogin('/api/settings/connections', {
    method: body ? 'POST' : 'GET', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    ...(body ? { headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {}),
  });
  const result = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : `主机请求失败（HTTP ${response.status}）。`);
  if (!Array.isArray(result?.connections)) throw new Error('主机未返回连接列表。');
  const rows: SettingsModelConnection[] = result.connections;
  if (!rows.every(row => row && typeof row.id === 'string' && typeof row.name === 'string' && isEditableConnection(row))) {
    throw new Error('主机返回了无效的连接列表。');
  }
  return rows as EditableConnection[];
}

function gatewayModel(value: unknown): value is GatewayModel {
  const row = value as Partial<GatewayModel> | null;
  return !!row && typeof row.id === 'string' && (row.name === undefined || typeof row.name === 'string') &&
    (row.contextTokens === undefined || typeof row.contextTokens === 'number') &&
    (row.imageInput === undefined || typeof row.imageInput === 'boolean');
}

// The host reads the gateway's list; nothing is saved, so the page's connection rows stay as they are.
async function probeModels(signal: AbortSignal, input: ModelProbe): Promise<ModelProbeResult> {
  const response = await fetchWithLogin('/api/settings/connections/models', {
    method: 'POST', signal, credentials: 'same-origin', redirect: 'error', cache: 'no-store',
    headers: { 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const result = await response.json().catch(() => undefined);
  if (!response.ok) throw new Error(typeof result?.error === 'string' ? result.error : `主机请求失败（HTTP ${response.status}）。`);
  if (!Array.isArray(result?.models) || !result.models.every(gatewayModel) ||
      (result.keyRef !== undefined && typeof result.keyRef !== 'string')) throw new Error('主机返回了无效的模型列表。');
  return { models: result.models, ...(typeof result.keyRef === 'string' ? { keyRef: result.keyRef } : {}) };
}

type Load = { scope: string; rows?: EditableConnection[]; error?: string };

export function useWorkstationConnections(scope: string | undefined, active: boolean) {
  const [load, setLoad] = useState<Load>();
  const [revision, setRevision] = useState(0);
  const epoch = useRef(0);
  const connectionScope = useRef<AbortController>(undefined);
  useEffect(() => {
    const controller = new AbortController();
    connectionScope.current = controller;
    return () => controller.abort();
  }, [scope]);
  useEffect(() => {
    if (!scope || !active || !connectionScope.current) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, connectionScope.current.signal]);
    const before = epoch.current;
    readConnections(signal).then(rows => {
      if (!signal.aborted && before === epoch.current) setLoad({ scope, rows });
    }, failure => {
      if (!signal.aborted && before === epoch.current) setLoad(previous => ({
        scope, rows: previous?.scope === scope ? previous.rows : undefined,
        error: failure instanceof Error ? failure.message : '当前无法读取模型连接。',
      }));
    });
    return () => controller.abort();
  }, [scope, active, revision]);
  const current = scope && load?.scope === scope ? load : undefined;
  async function update(input: Record<string, unknown>, confirm?: (rows: readonly EditableConnection[]) => boolean) {
    const signal = connectionScope.current?.signal;
    if (!scope || !signal || signal.aborted) throw new Error('当前主机已切换。');
    const before = ++epoch.current;
    const rows = await readConnections(signal, input);
    if (signal.aborted) throw new Error('当前主机已切换。');
    if (confirm && !confirm(rows)) throw new Error('无法确认设置已保存，请刷新模型列表后核对。');
    if (before === epoch.current) setLoad({ scope, rows });
  }
  const canEdit = Boolean(scope && active && current?.rows && !current.error);
  const onAddConnection: SettingsViewProps['onAddConnection'] = canEdit ? (draft: ConnectionDraft) => update({ ...draft, action: 'add' }) : undefined;
  const onEditConnection: SettingsViewProps['onEditConnection'] = canEdit ? (edit: ConnectionEdit) => update({ ...edit, action: 'edit' }) : undefined;
  const onTestConnection: SettingsViewProps['onTestConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'test' }) : undefined;
  const onRemoveConnection: SettingsViewProps['onRemoveConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'remove' },
    rows => !rows.some(row => row.id === ref.id)) : undefined;
  const model = (rows: readonly EditableConnection[], id: string, modelId: string) =>
    rows.find(row => row.id === id && row.harness === 'pi')?.models?.find(model => model.id === modelId);
  const onSetModels: SettingsViewProps['onSetModels'] = canEdit ? (input: SetModelsInput) => update({ ...input, action: 'set-models' }, rows =>
    (input.add ?? []).every(pick => model(rows, input.id, pick.id)?.enabled === true) &&
    (input.remove ?? []).every(modelId => !model(rows, input.id, modelId))) : undefined;
  // A failed read throws the host's reason; a host switch aborts it.
  const onProbeModels: SettingsViewProps['onProbeModels'] = canEdit ? (input: ModelProbe) => {
    const signal = connectionScope.current?.signal;
    if (!signal || signal.aborted) return Promise.reject(new Error('当前主机已切换。'));
    return probeModels(signal, input);
  } : undefined;
  const onSetModelMetadata: SettingsViewProps['onSetModelMetadata'] = canEdit ? input =>
    update({ ...input, action: 'set-model-metadata' }, rows => sameMetadata(model(rows, input.id, input.modelId), input)) : undefined;
  const onSetModelEnabled: SettingsViewProps['onSetModelEnabled'] = canEdit ? input =>
    update({ ...input, action: 'set-model-enabled' }, rows => model(rows, input.id, input.modelId)?.enabled === input.enabled) : undefined;
  // The key travels once in the request body. Errors never include it.
  const onSetProviderKey: SettingsViewProps['onSetProviderKey'] = canEdit ? input => update({ ...input, action: 'set-provider-key' }) : undefined;
  return { rows: current?.rows, error: current?.error, onAddConnection, onEditConnection, onRemoveConnection, onTestConnection, onSetModels, onProbeModels,
    onSetModelMetadata, onSetModelEnabled, onSetProviderKey,
    refresh: () => setRevision(value => value + 1) };
}
