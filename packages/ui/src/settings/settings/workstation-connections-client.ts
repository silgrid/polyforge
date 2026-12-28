import { useEffect, useLayoutEffect, useRef } from 'react';
import { useScopedRead } from '../../kit/after-outage.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, EditableConnection, GatewayModel, ModelProbe, ModelProbeResult,
  SetModelsInput } from '../../models/connection-types.ts';
import { HostError, hostJson } from '../../kit/host-login.ts';
import type { SettingsModelProps } from '../../models/settings-types.ts';

async function readConnections(signal: AbortSignal, body?: Record<string, unknown>): Promise<EditableConnection[]> {
  return (await hostJson('/api/settings/connections', { signal, ...(body ? { method: 'POST', body } : {}) })).connections as EditableConnection[];
}

function gatewayModel(value: unknown): value is GatewayModel {
  const row = value as Partial<GatewayModel> | null;
  return !!row && typeof row.id === 'string' && (row.name === undefined || typeof row.name === 'string') &&
    (row.contextTokens === undefined || typeof row.contextTokens === 'number') &&
    (row.imageInput === undefined || typeof row.imageInput === 'boolean');
}

// The host reads the gateway's list; nothing is saved, so the page's connection rows stay as they are.
async function probeModels(signal: AbortSignal, input: ModelProbe): Promise<ModelProbeResult> {
  const result = await hostJson('/api/settings/connections/models', { method: 'POST', signal, body: input });
  if (!Array.isArray(result.models) || !result.models.every(gatewayModel) ||
      (result.keyRef !== undefined && typeof result.keyRef !== 'string')) throw new Error('主机返回了无效的模型列表。');
  return { models: result.models, ...(typeof result.keyRef === 'string' ? { keyRef: result.keyRef } : {}) };
}

const readRows = (signal: AbortSignal) => readConnections(signal);
const readFailed = (failure: unknown) => failure instanceof Error ? failure.message : '当前无法读取模型连接。';

export function useWorkstationConnections(scope: string | undefined, active: boolean) {
  const { current, refresh, wrote } = useScopedRead(scope, active, readRows, readFailed);
  const rows = current?.data;
  const writes = useRef(0);
  const connectionScope = useRef<AbortController>(undefined);
  const written = useRef<EditableConnection[]>([]);
  const turn = useRef<Promise<void>>(Promise.resolve());
  /** The versions this page's own changes replaced, each with the one after it. */
  const replaced = useRef(new Map<string, string>());
  useEffect(() => {
    const controller = new AbortController();
    connectionScope.current = controller;
    return () => controller.abort();
  }, [scope]);
  useLayoutEffect(() => { for (const row of rows ?? []) replaced.current.delete(row.version); }, [rows]);
  async function update(input: Record<string, unknown>) {
    const signal = connectionScope.current?.signal;
    if (!scope || !signal || signal.aborted) throw new Error('当前主机已切换。');
    const before = ++writes.current;
    let rows: EditableConnection[];
    try {
      rows = await readConnections(signal, input);
    } catch (failure) {
      // Changed meanwhile: read again, so the next write names the current version. Only then: a read that fails too (offline)
      // would leave the page nothing to edit.
      if (failure instanceof HostError && failure.status === 409) refresh();
      throw failure;
    }
    if (signal.aborted) throw new Error('当前主机已切换。');
    written.current = rows;
    wrote(before === writes.current ? () => rows : undefined);
  }
  /** Goes out after the page's change before it, on the version that one left: only someone else's change refuses it. */
  function inTurn(input: ConnectionRef, action: string) {
    const signal = connectionScope.current?.signal;
    const write = turn.current.then(async () => {
      if (signal?.aborted) throw new Error('当前主机已切换。');
      let { version } = input;
      while (replaced.current.has(version)) version = replaced.current.get(version)!;
      await update({ ...input, version, action });
      const now = written.current.find(row => row.id === input.id)?.version;
      if (!now || now === version) return;
      replaced.current.delete(now);
      replaced.current.set(version, now);
    });
    turn.current = write.catch(() => undefined);
    return write;
  }
  const canEdit = Boolean(scope && active && rows && !current.failure);
  const onAddConnection: SettingsModelProps['onAddConnection'] = canEdit ? (draft: ConnectionDraft) => update({ ...draft, action: 'add' }) : undefined;
  const onEditConnection: SettingsModelProps['onEditConnection'] = canEdit ? (edit: ConnectionEdit) => update({ ...edit, action: 'edit' }) : undefined;
  const onTestConnection: SettingsModelProps['onTestConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'test' }) : undefined;
  const onRemoveConnection: SettingsModelProps['onRemoveConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'remove' }) : undefined;
  const onSetModels: SettingsModelProps['onSetModels'] = canEdit ? (input: SetModelsInput) => update({ ...input, action: 'set-models' }) : undefined;
  // A failed read throws the host's reason; a host switch aborts it.
  const onProbeModels: SettingsModelProps['onProbeModels'] = canEdit ? (input: ModelProbe) => {
    const signal = connectionScope.current?.signal;
    if (!signal || signal.aborted) return Promise.reject(new Error('当前主机已切换。'));
    return probeModels(signal, input);
  } : undefined;
  const onSetModelMetadata: SettingsModelProps['onSetModelMetadata'] = canEdit ? input =>
    inTurn(input, 'set-model-metadata') : undefined;
  const onSetModelEnabled: SettingsModelProps['onSetModelEnabled'] = canEdit ? input =>
    inTurn(input, 'set-model-enabled') : undefined;
  // The key travels once in the request body. Errors never include it.
  const onSetProviderKey: SettingsModelProps['onSetProviderKey'] = canEdit ? input => update({ ...input, action: 'set-provider-key' }) : undefined;
  return { rows, error: current?.failure, onAddConnection, onEditConnection, onRemoveConnection, onTestConnection, onSetModels, onProbeModels,
    onSetModelMetadata, onSetModelEnabled, onSetProviderKey, refresh };
}
