// 设置 → Polyforge: the host's built-in AIHub through its route GET/POST /api/host/aihub (workstation/service/host-aihub.ts;
// the shapes are @polyforge/shared's aihub.ts). One read is shared by the AIHub, 项目 and 工作空间 tabs (useHostAihub), and
// polled while it starts or an action runs. dev.31: restore from a snapshot, delete and purge (设置 › AIHub › 内置's
// 危险操作) go through the same POST.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { AihubAction, AihubQuarantine, AihubSnapshot, HostAihub } from '@polyforge/shared';
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import { connectionLost, HostError, hostJson } from '../host-login.ts';
import type { HostJsonInit } from '../host-login.ts';
import { usePoll } from '../poll.ts';
import { object } from '../../shared/wire.ts';
import { useReadAgain } from '../after-outage.ts';

const hostAihubPath = '/api/host/aihub';
const states = new Set(['running', 'starting', 'stopped', 'failed', 'disabled', 'unknown']);
const actions = new Set<unknown>(['start', 'stop', 'restore', 'delete', 'purge']);
const isAction = (value: unknown): value is AihubAction => actions.has(value);
const pollMs = 1500;


const text = (value: unknown) => typeof value === 'string' && value ? value : undefined;
const size = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function snapshotOf(value: unknown): AihubSnapshot[] {
  const row = object(value);
  if (!row || typeof row.name !== 'string') return [];
  return [{ name: row.name, ...(text(row.createdAt) ? { createdAt: row.createdAt as string } : {}),
    ...(row.kind === 'upgrade' || row.kind === 'enable' ? { kind: row.kind } : {}),
    ...(text(row.from) ? { from: row.from as string } : {}), ...(text(row.to) ? { to: row.to as string } : {}) }];
}

function quarantineOf(value: unknown): AihubQuarantine[] {
  const row = object(value);
  if (!row || !text(row.name)) return [];
  return [{ name: row.name as string, ...(text(row.createdAt) ? { createdAt: row.createdAt as string } : {}) }];
}

/** The route's answer, field by field; throws when it is not one. */
export function hostAihubOf(value: unknown): HostAihub {
  const row = object(value);
  if (!row || typeof row.supported !== 'boolean' || typeof row.state !== 'string' || !states.has(row.state)) {
    throw new Error('主机返回了无法识别的内置 AIHub 状态。');
  }
  const admin = object(row.admin);
  const usage = object(row.usage);
  const refused = object(row.refused);
  const quarantine = Array.isArray(row.quarantine) ? row.quarantine.flatMap(quarantineOf) : [];
  const identity = row.identity === 'builtin' || row.identity === 'placeholder' || row.identity === 'foreign' ? row.identity : undefined;
  return {
    supported: row.supported, ...(identity ? { identity } : {}), ...(text(row.defaultServer) ? { defaultServer: row.defaultServer as string } : {}),
    enabled: row.enabled === true, state: row.state as HostAihub['state'], ...(text(row.reason) ? { reason: row.reason as string } : {}),
    ...(admin && typeof admin.userId === 'string' && typeof admin.displayName === 'string' ? { admin: {
      userId: admin.userId, displayName: admin.displayName, ...(text(admin.login) ? { login: admin.login as string } : {}) } } : {}),
    dataPath: text(row.dataPath) ?? null,
    ...(usage ? { usage: { ...(size(usage.dataBytes) !== undefined ? { dataBytes: size(usage.dataBytes) } : {}),
      ...(size(usage.snapshotBytes) !== undefined ? { snapshotBytes: size(usage.snapshotBytes) } : {}),
      ...(size(usage.quarantineBytes) !== undefined ? { quarantineBytes: size(usage.quarantineBytes) } : {}),
      ...(text(usage.measuredAt) ? { measuredAt: usage.measuredAt as string } : {}) } } : {}),
    snapshots: Array.isArray(row.snapshots) ? row.snapshots.flatMap(snapshotOf) : [],
    ...(quarantine.length ? { quarantine } : {}),
    ...(Array.isArray(row.log) ? { log: row.log.filter((line): line is string => typeof line === 'string') } : {}),
    ...(row.checking === true ? { checking: true as const } : {}), ...(text(row.notice) ? { notice: row.notice as string } : {}),
    ...(isAction(row.pending) ? { pending: row.pending } : {}), ...(text(row.aside) ? { aside: row.aside as string } : {}),
    ...(refused && isAction(refused.action) && typeof refused.code === 'string' ? { refused: {
      action: refused.action, code: refused.code, ...(size(refused.running) !== undefined ? { running: size(refused.running) } : {}),
      ...(size(refused.pending) !== undefined ? { pending: size(refused.pending) } : {}) } } : {}),
  };
}

/** A refusal with a code reads in the page's own sentence for it (shared/bundle-update-reasons.ts), the host's words as the detail. */
async function request(init: HostJsonInit = {}, action?: AihubAction): Promise<HostAihub> {
  let body: Record<string, unknown>;
  try { body = await hostJson(hostAihubPath, init); }
  catch (error) {
    if (!(error instanceof HostError) || !error.code) throw error;
    const said = text(error.body.error);
    const message = aihubReason(error.code, { running: size(error.body.running), pending: size(error.body.pending) }, action);
    throw error.reworded(message, said && said !== message ? said : undefined);
  }
  return hostAihubOf(body);
}

const readHostAihub = (signal?: AbortSignal) => request({ signal });

/**
 * What the page asks of the built-in AIHub: start, stop, delete; restore a snapshot; purge the quarantine entries the
 * dialog listed when it opened (never one added since).
 */
export type HostAihubChange = { action: 'start' | 'stop' | 'delete' } | { action: 'restore'; snapshot: string }
  | { action: 'purge'; names: readonly string[] };

/** One action; the answer is the status after it (or `pending` while it goes on), with a restore's or delete's aside. */
const changeHostAihub = (change: HostAihubChange) => request({ method: 'POST', body: change }, change.action);

export type HostAihubRead = {
  /** undefined until the first read answers, and after a read that failed. */
  data?: HostAihub;
  loading: boolean;
  /** Why the route could not be read. */
  error?: string;
  refresh: () => Promise<void>;
  /** Starts or stops it; rejects with the refusal in the page's words. */
  change: (action: 'start' | 'stop') => Promise<void>;
  /** Any action (a restore, delete or purge with its keys); resolves with the status after it (a restore's or delete's aside). */
  act: (change: HostAihubChange) => Promise<HostAihub>;
};

/** The built-in AIHub as the settings page shows it: read once connected, polled while it starts or an action runs. */
export function useHostAihub(connected: boolean, onChanged?: () => void): HostAihubRead {
  const [data, setData] = useState<HostAihub>();
  const [loading, setLoading] = useState(connected);
  const [error, setError] = useState<string>();
  const abort = useRef<AbortController>(undefined);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  // No answer is the connection bar's to say: the read stays under way and goes again once the connection is back.
  const lost = useReadAgain(() => void refresh());
  const refresh = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    let waiting = false;
    try {
      const next = await readHostAihub(controller.signal);
      if (controller.signal.aborted) return;
      setData(next);
      setError(undefined);
    } catch (failure) {
      if (controller.signal.aborted) return;
      if (connectionLost(failure)) {
        waiting = true;
        lost();
        return;
      }
      setData(undefined);
      setError(failure instanceof Error ? failure.message : '无法读取内置 AIHub 状态。');
    } finally {
      if (!controller.signal.aborted && !waiting) setLoading(false);
    }
  }, [lost]);

  useEffect(() => {
    if (connected) void refresh();
    return () => abort.current?.abort();
  }, [connected, refresh]);

  // A start or stop under way, or a hub still starting: read again until it settles.
  const busy = Boolean(data?.pending || data?.state === 'starting');
  const wasBusy = useRef(busy);
  useEffect(() => {
    if (wasBusy.current && !busy) changed.current?.();
    wasBusy.current = busy;
  }, [busy]);
  usePoll(() => refresh(), busy && connected ? pollMs : undefined, [busy, connected, refresh], false);

  const act = useCallback(async (request: HostAihubChange) => {
    try {
      const next = await changeHostAihub(request);
      setData(next);
      setError(undefined);
      if (!next.pending && next.state !== 'starting') changed.current?.();
      return next;
    } catch (failure) {
      void refresh();
      throw failure;
    }
  }, [refresh]);

  const change = useCallback(async (action: 'start' | 'stop') => { await act({ action }); }, [act]);

  return { data, loading, error, refresh, change, act };
}
