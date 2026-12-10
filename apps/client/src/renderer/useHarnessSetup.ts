import { useEffect, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Harness, HarnessInstallation, HarnessInstallations, HarnessNodeState, HarnessRegistry, PiExtensionsState, Transport } from '../shared/contract.ts';
import { whenShown } from './poll.ts';
import { invalidateSessionOptions } from './useSessionOptions.ts';

const pollInterval = 1500;
const canInstall = (row?: HarnessInstallation) => row?.state === 'missing' || row?.state === 'failed';

export const installationLabels = {
  missing: '未安装', installing: '安装中…', ready: '已安装', failed: '安装失败',
} satisfies Record<HarnessInstallation['state'], string>;

/** `failed`: the host's reason and its detail to copy (the step, its error, npm's output); `unknown`: the request's error. */
type UpdateFeedback = { kind: 'updated' | 'up-to-date' } | { kind: 'failed' | 'unknown'; error?: string; detail?: string };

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
  /** The host's npm registry for installs and updates; absent on a host that does not report one. */
  registry?: HarnessRegistry;
  /** Chooses it (`npmmirror`, `npmjs` or an https address); rejects with the host's reason. */
  setRegistry?: (registry: string) => Promise<void>;
  /** The Pi extensions' state as of the last read (GET/POST /api/harnesses); absent when the host does not report it. */
  piExtensions?: PiExtensionsState;
  /** The harnesses' Node (PATH's node and npm) and the running or last 「安装 Node.js」. */
  node?: HarnessNodeState;
  /** 「安装 Node.js」; rejects with the host's reason. */
  installNode?: () => Promise<void>;
};

const installed = (rows: readonly HarnessInstallation[] | undefined) =>
  rows && JSON.stringify(rows.map(row => [row.id, row.state, row.version]));

export function useHarnessSetup(transport: Transport, key: string | undefined, onExpired: (key: string) => void): HarnessSetup {
  const [view, setView] = useState<{ key: string; setup: HarnessSetup }>();
  useEffect(() => {
    if (!key) return;
    const scope = key;
    const controller = new AbortController();
    const { signal } = controller;
    let rows: readonly HarnessInstallation[] | undefined;
    let registry: HarnessRegistry | undefined;
    let piExtensions: PiExtensionsState | undefined;
    let node: HarnessNodeState | undefined;
    let readError: string | undefined;
    const installErrors: Partial<Record<Harness, string>> = {};
    const updateErrors: Partial<Record<Harness, string>> = {};
    const pending = new Set<Harness>();
    const pendingUpdates = new Set<Harness>();
    let reading = false;
    // Whether a read has answered (rows or an error): only the first read shows as loading; a later one
    // (the Harness page refreshes on entering it and on focus) keeps what the page shows.
    let answered = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Each response contains both harnesses. Apply snapshots in request order.
    let queue = Promise.resolve();

    function publish() {
      if (signal.aborted) return;
      const updating = new Set(pendingUpdates);
      const updateFeedback: Partial<Record<Harness, UpdateFeedback>> = {};
      for (const row of rows ?? []) {
        const { id, state, updateStatus, error, detail } = row;
        if (updateStatus === 'updating') updating.add(id);
        if (updating.has(id)) continue;
        if (updateErrors[id]) updateFeedback[id] = { kind: 'unknown', error: updateErrors[id] };
        else if (updateStatus === 'failed') updateFeedback[id] = { kind: updateStatus, error, detail };
        else if (state === 'ready' && (updateStatus === 'updated' || updateStatus === 'up-to-date')) {
          updateFeedback[id] = { kind: updateStatus };
        }
      }
      setView({
        key: scope,
        setup: { rows, readError, installErrors: { ...installErrors }, pending: [...pending], updating: [...updating], updateFeedback,
          loading: reading && !answered, checking: reading, refresh, install, update,
          ...(registry ? { registry, setRegistry } : {}), ...(piExtensions ? { piExtensions } : {}), ...(node ? { node, installNode } : {}) },
      });
    }

    /** A snapshot's rows and registry become the page's (expired: the connection ends). */
    function apply(result: HarnessInstallations) {
      if (result.kind === 'expired') {
        controller.abort();
        onExpired(scope);
        return;
      }
      const before = installed(rows);
      ({ harnesses: rows, registry, piExtensions, node } = result);
      // An install or update that finished changes what the sessions can run.
      if (before !== undefined && before !== installed(rows)) invalidateSessionOptions();
      for (const row of rows ?? []) {
        if (!canInstall(row)) delete installErrors[row.id];
        if (row.updateStatus === 'updating') delete updateErrors[row.id];
      }
      readError = undefined;
    }

    /** In request order with the reads; the host's refusal rejects for the page to show. */
    function setRegistry(choice: string): Promise<void> {
      const done = queue.then(async () => {
        if (signal.aborted) throw new Error('主机连接已切换。');
        const result = await transport.setHarnessRegistry(scope, signal, choice);
        if (signal.aborted) return;
        apply(result);
        publish();
      });
      queue = done.catch(() => undefined);
      return done;
    }

    /** 「安装 Node.js」, in request order with the reads; polled like an install while it runs. */
    function installNode(): Promise<void> {
      const done = queue.then(async () => {
        if (signal.aborted) throw new Error('主机连接已切换。');
        const result = await transport.installHarnessNode(scope, signal);
        if (signal.aborted) return;
        apply(result);
        clearTimeout(timer);
        if (node?.install?.state === 'running') timer = setTimeout(() => whenShown(refresh, signal), pollInterval);
        publish();
      });
      queue = done.catch(() => undefined);
      return done;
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
        const result = await transport.harnessInstallations(scope, signal, id, action);
        if (signal.aborted) return;
        apply(result);
        if (result.kind === 'expired') return;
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
        else {
          reading = false;
          answered ||= !signal.aborted;
        }
        if (!signal.aborted) {
          // While one installs: read again after pollInterval, deferred while the page is hidden (poll.ts).
          if (!reading && (rows?.some(row => row.state === 'installing') || node?.install?.state === 'running')) {
            timer = setTimeout(() => whenShown(refresh, signal), pollInterval);
          }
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

  return key ? (view?.key === key ? view.setup : { loading: true }) : {};
}
