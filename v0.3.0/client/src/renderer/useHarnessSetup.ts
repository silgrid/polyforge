import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Harness, HarnessInstallation, Transport } from '../shared/contract.ts';
import { invalidateSessionOptions } from './useSessionOptions.ts';

const pollInterval = 1500;
const canInstall = (row?: HarnessInstallation) => row?.state === 'missing' || row?.state === 'failed';

export const installationLabels = {
  missing: '未安装', installing: '安装中…', ready: '已安装', failed: '安装失败',
} satisfies Record<HarnessInstallation['state'], string>;

type UpdateFeedback = { kind: 'updated' | 'up-to-date' } | { kind: 'failed' | 'unknown'; error?: string };

export type HarnessSetup = {
  rows?: readonly HarnessInstallation[];
  loading?: boolean;
  checking?: boolean;
  readError?: string;
  installErrors?: Partial<Record<Harness, string>>;
  pending?: readonly Harness[];
  updating?: readonly Harness[];
  updateFeedback?: Partial<Record<Harness, UpdateFeedback>>;
  refresh?: () => void;
  install?: (id: Harness) => void;
  update?: (id: Harness) => void;
};

const installed = (rows: readonly HarnessInstallation[] | undefined) =>
  rows && JSON.stringify(rows.map(row => [row.id, row.state, row.version]));

export function useHarnessSetup(transport: Transport, key: string | undefined, onExpired: (key: string) => void): HarnessSetup {
  const [view, setView] = useState<{ key: string; setup: HarnessSetup }>();
  useEffect(() => {
    const read = transport.harnessInstallations?.bind(transport);
    if (!key || !read) return;
    const scope = key;
    const requestInstallations = read;
    const controller = new AbortController();
    const { signal } = controller;
    let rows: readonly HarnessInstallation[] | undefined;
    let readError: string | undefined;
    const installErrors: Partial<Record<Harness, string>> = {};
    const updateErrors: Partial<Record<Harness, string>> = {};
    const pending = new Set<Harness>();
    const pendingUpdates = new Set<Harness>();
    let reading = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Each response contains both harnesses. Apply snapshots in request order.
    let queue = Promise.resolve();

    function publish() {
      if (signal.aborted) return;
      const updating = new Set(pendingUpdates);
      const updateFeedback: Partial<Record<Harness, UpdateFeedback>> = {};
      for (const row of rows ?? []) {
        const { id, state, updateStatus, error } = row;
        if (updateStatus === 'updating') updating.add(id);
        if (updating.has(id)) continue;
        if (updateErrors[id]) updateFeedback[id] = { kind: 'unknown', error: updateErrors[id] };
        else if (updateStatus === 'failed') updateFeedback[id] = { kind: updateStatus, error };
        else if (state === 'ready' && (updateStatus === 'updated' || updateStatus === 'up-to-date')) {
          updateFeedback[id] = { kind: updateStatus };
        }
      }
      setView({
        key: scope,
        setup: { rows, readError, installErrors: { ...installErrors }, pending: [...pending], updating: [...updating], updateFeedback,
          loading: reading && !rows && !readError, checking: reading, refresh, install, update },
      });
    }

    function refresh() {
      if (signal.aborted || reading) return;
      reading = true;
      queue = queue.then(() => request());
      publish();
    }

    function install(id: Harness) {
      if (signal.aborted || pending.has(id) || !canInstall(rows?.find(row => row.id === id))) return;
      pending.add(id);
      delete installErrors[id];
      queue = queue.then(() => request(id));
      publish();
    }

    function canUpdate(id: Harness) {
      const row = rows?.find(row => row.id === id);
      return row?.state === 'ready' && row.updateStatus !== 'updating';
    }

    function update(id: Harness) {
      if (signal.aborted || pendingUpdates.has(id) || !canUpdate(id)) return;
      pendingUpdates.add(id);
      delete updateErrors[id];
      queue = queue.then(() => request(id, 'update'));
      publish();
    }

    async function request(id?: Harness, action?: 'update') {
      if (signal.aborted) return;
      clearTimeout(timer);
      try {
        if (id && !(action === 'update' ? canUpdate(id) : canInstall(rows?.find(row => row.id === id)))) return;
        const result = await requestInstallations(scope, signal, id, action);
        if (signal.aborted) return;
        if (result.kind === 'expired') {
          controller.abort();
          onExpired(scope);
          return;
        }
        const before = installed(rows);
        rows = result.kind === 'snapshot' ? result.harnesses : undefined;
        // An install or update that finished changes what the sessions can run.
        if (before !== undefined && before !== installed(rows)) invalidateSessionOptions();
        for (const row of rows ?? []) {
          if (!canInstall(row)) delete installErrors[row.id];
          if (row.updateStatus === 'updating') delete updateErrors[row.id];
        }
        readError = undefined;
      } catch (error) {
        if (signal.aborted) return;
        if (id) {
          const errors = action === 'update' ? updateErrors : installErrors;
          errors[id] = errorText(error);
          // A lost response can still mean the workstation started the operation.
          refresh();
        } else readError = errorText(error);
      } finally {
        if (id) (action === 'update' ? pendingUpdates : pending).delete(id);
        else reading = false;
        if (!signal.aborted) {
          if (!reading && rows?.some(row => row.state === 'installing')) timer = setTimeout(refresh, pollInterval);
          publish();
        }
      }
    }

    refresh();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [transport, key, onExpired]);

  return key && transport.harnessInstallations
    ? (view?.key === key ? view.setup : { loading: true })
    : {};
}
