import type { WorkstationId, WorkstationResult, WorkstationOfflineReason, WorkstationStatus } from '../shared/client-app-bridge.ts';
import { offlineReasonOf } from './offline-reason.ts';
import { failureStatus, probe } from './remote-auth.ts';
import type { AuthRequest } from './remote-auth.ts';
import type { RemoteRecord, RemoteWorkstations } from './remote-workstations.ts';

const statusLifetime = 30_000;

type HostStatusEntry = { status: WorkstationStatus; checkedAt: number; reason?: WorkstationOfflineReason };

export function createHostStatus({ remotes, request, announce, now = Date.now }: {
  remotes: Pick<RemoteWorkstations, 'get' | 'list'>;
  request: (row: RemoteRecord) => Promise<AuthRequest>;
  announce: () => void;
  now?: () => number;
}) {
  const statuses = new Map<WorkstationId, HostStatusEntry>();
  const probes = new Map<WorkstationId, Promise<boolean>>();

  function setStatus(id: WorkstationId, status: WorkstationStatus, reason?: WorkstationOfflineReason) {
    const before = statuses.get(id);
    const entry: HostStatusEntry = { status, checkedAt: now(), ...(reason && { reason }) };
    statuses.set(id, entry);
    if (before?.status !== status || before?.reason !== entry.reason) announce();
  }

  function noteResult(id: WorkstationId | undefined, result: WorkstationResult, pinned: boolean) {
    const status = result.ok ? 'online' : failureStatus(result.code);
    if (id && status) setStatus(id, status, !result.ok && status === 'offline' ? offlineReasonOf(result.code, pinned) : undefined);
  }

  /** Without credentials a probe cannot prove a refused key works again, so that verdict stays. */
  function probedOnline(id: WorkstationId) {
    const current = statuses.get(id);
    if (current?.reason === 'auth-expired') statuses.set(id, { ...current, checkedAt: now() });
    else setStatus(id, 'online');
  }

  function probeHost(row: RemoteRecord): Promise<boolean> {
    const running = probes.get(row.id);
    if (running) return running;
    const task = request(row).then(probe).then(answer => {
      if (remotes.get(row.id)?.origin !== row.origin) return false;
      if (answer.status === 'https-required') { setStatus(row.id, 'unchecked', 'https-required'); return false; }
      if (answer.status === 'online') {
        probedOnline(row.id);
        return true;
      }
      setStatus(row.id, answer.status, answer.status === 'offline' ? offlineReasonOf(answer.code, row.cert !== undefined) : undefined);
      return false;
    }).finally(() => probes.delete(row.id));
    probes.set(row.id, task);
    return task;
  }

  function probeStale() {
    const at = now();
    for (const row of remotes.list()) {
      if (at - (statuses.get(row.id)?.checkedAt ?? 0) > statusLifetime) void probeHost(row);
    }
  }

  return { statuses, setStatus, noteResult, probedOnline, probeHost, probeStale };
}
