import { useEffect, useRef, useState } from 'react';
import { isEditableConnection } from '../../kit/settings/connection-types.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, EditableConnection, GatewayModel, ModelProbe, ModelProbeResult,
  SetModelsInput } from '../../kit/settings/connection-types.ts';
import type { SettingsViewProps } from '../../kit/settings/types.ts';
import { HostError, hostJson } from '../../kit/host-login.ts';

async function readConnections(signal: AbortSignal, body?: Record<string, unknown>): Promise<EditableConnection[]> {
  const result = await hostJson('/api/settings/connections', { signal, ...(body ? { method: 'POST', body } : {}) });
  if (!Array.isArray(result.connections)) throw new Error('主机未返回连接列表。');
  const rows = result.connections;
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
  const result = await hostJson('/api/settings/connections/models', { method: 'POST', signal, body: input });
  if (!Array.isArray(result.models) || !result.models.every(gatewayModel) ||
      (result.keyRef !== undefined && typeof result.keyRef !== 'string')) throw new Error('主机返回了无效的模型列表。');
  return { models: result.models, ...(typeof result.keyRef === 'string' ? { keyRef: result.keyRef } : {}) };
}

type Load = { scope: string; rows?: EditableConnection[]; error?: string };

export function useWorkstationConnections(scope: string | undefined, active: boolean) {
  const [load, setLoad] = useState<Load>();
  const [revision, setRevision] = useState(0);
  const epoch = useRef(0);
  const connectionScope = useRef<AbortController>(undefined);
  /** What the last write answered. */
  const written = useRef<EditableConnection[]>([]);
  const turn = useRef<Promise<void>>(Promise.resolve());
  /** The versions this page's own changes replaced, each with the one after it. */
  const replaced = useRef(new Map<string, string>());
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
      if (signal.aborted || before !== epoch.current) return;
      for (const row of rows) replaced.current.delete(row.version);
      setLoad({ scope, rows });
    }, failure => {
      if (!signal.aborted && before === epoch.current) setLoad(previous => ({
        scope, rows: previous?.scope === scope ? previous.rows : undefined,
        error: failure instanceof Error ? failure.message : '当前无法读取模型连接。',
      }));
    });
    return () => controller.abort();
  }, [scope, active, revision]);
  const current = scope && load?.scope === scope ? load : undefined;
  async function update(input: Record<string, unknown>) {
    const signal = connectionScope.current?.signal;
    if (!scope || !signal || signal.aborted) throw new Error('当前主机已切换。');
    const before = ++epoch.current;
    let rows: EditableConnection[];
    try {
      rows = await readConnections(signal, input);
    } catch (failure) {
      // Changed meanwhile: read again, so the next write names the current version. Only then — a read that fails too
      // (offline) would leave the page nothing to edit.
      if (failure instanceof HostError && failure.status === 409) setRevision(value => value + 1);
      throw failure;
    }
    if (signal.aborted) throw new Error('当前主机已切换。');
    written.current = rows;
    if (before === epoch.current) setLoad({ scope, rows });
  }
  /** A model's change goes out after the page's one before it, on the version that one left: only someone else's change refuses it. */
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
  const canEdit = Boolean(scope && active && current?.rows && !current.error);
  const onAddConnection: SettingsViewProps['onAddConnection'] = canEdit ? (draft: ConnectionDraft) => update({ ...draft, action: 'add' }) : undefined;
  const onEditConnection: SettingsViewProps['onEditConnection'] = canEdit ? (edit: ConnectionEdit) => update({ ...edit, action: 'edit' }) : undefined;
  const onTestConnection: SettingsViewProps['onTestConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'test' }) : undefined;
  const onRemoveConnection: SettingsViewProps['onRemoveConnection'] = canEdit ? (ref: ConnectionRef) => update({ ...ref, action: 'remove' }) : undefined;
  const onSetModels: SettingsViewProps['onSetModels'] = canEdit ? (input: SetModelsInput) => update({ ...input, action: 'set-models' }) : undefined;
  // A failed read throws the host's reason; a host switch aborts it.
  const onProbeModels: SettingsViewProps['onProbeModels'] = canEdit ? (input: ModelProbe) => {
    const signal = connectionScope.current?.signal;
    if (!signal || signal.aborted) return Promise.reject(new Error('当前主机已切换。'));
    return probeModels(signal, input);
  } : undefined;
  const onSetModelMetadata: SettingsViewProps['onSetModelMetadata'] = canEdit ? input =>
    inTurn(input, 'set-model-metadata') : undefined;
  const onSetModelEnabled: SettingsViewProps['onSetModelEnabled'] = canEdit ? input =>
    inTurn(input, 'set-model-enabled') : undefined;
  // The key travels once in the request body. Errors never include it.
  const onSetProviderKey: SettingsViewProps['onSetProviderKey'] = canEdit ? input => update({ ...input, action: 'set-provider-key' }) : undefined;
  return { rows: current?.rows, error: current?.error, onAddConnection, onEditConnection, onRemoveConnection, onTestConnection, onSetModels, onProbeModels,
    onSetModelMetadata, onSetModelEnabled, onSetProviderKey,
    refresh: () => setRevision(value => value + 1) };
}
