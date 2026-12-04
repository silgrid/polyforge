// 设置 → Polyforge: the host's built-in AIHub through its route GET/POST /api/host/aihub (workstation/service/host-aihub.ts).
// The shapes are that file's; the Bundle ships the service alone, so the two are kept in step by hand and by the tests
// on each side. One read is shared by the AIHub, 项目 and 工作空间 tabs (useHostAihub), and polled while it starts.
import { useCallback, useEffect, useRef, useState } from 'react';
import { aihubReason } from '../../shared/bundle-update-reasons.ts';
import { fetchWithLogin } from '../host-login.ts';

type AihubState = 'running' | 'starting' | 'stopped' | 'failed' | 'disabled';
type DefaultCellIdentity = 'builtin' | 'placeholder' | 'foreign';
type AihubAdmin = { userId: string; displayName: string; login?: string };
type AihubSnapshot = { name: string; createdAt?: string; kind?: 'upgrade' | 'enable'; from?: string; to?: string };
type AihubUsage = { dataBytes?: number; snapshotBytes?: number; measuredAt?: string };
type AihubRefusal = { action: 'start' | 'stop'; code: string; running?: number; pending?: number };
/** A store the host moved aside (never deleted) when a revert or a failed upgrade brought a snapshot back. */
type AihubQuarantine = { name: string; createdAt?: string };
export type HostAihub = {
  /** Under the Bundle bootstrap: the built-in AIHub can be started here. */
  supported: boolean;
  identity?: DefaultCellIdentity;
  /** Where a foreign default Cell points. */
  defaultServer?: string;
  enabled: boolean;
  state: AihubState | 'unknown';
  reason?: string;
  admin?: AihubAdmin;
  /** The data directory on the machine that runs the container (Linux); null on the Mac or when unknown. */
  dataPath: string | null;
  usage?: AihubUsage;
  snapshots: AihubSnapshot[];
  /** Only when there is at least one. */
  quarantine?: AihubQuarantine[];
  log?: string[];
  pending?: 'start' | 'stop';
  refused?: AihubRefusal;
};

/** A refusal in the page's own sentence for its code (shared/bundle-update-reasons.ts), the host's words as the detail. */
class AihubError extends Error {
  readonly detail?: string;

  constructor(message: string, detail?: string) {
    super(message);
    this.detail = detail;
  }
}

const hostAihubPath = '/api/host/aihub';
const states = new Set(['running', 'starting', 'stopped', 'failed', 'disabled', 'unknown']);
const pollMs = 1500;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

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
      ...(text(usage.measuredAt) ? { measuredAt: usage.measuredAt as string } : {}) } } : {}),
    snapshots: Array.isArray(row.snapshots) ? row.snapshots.flatMap(snapshotOf) : [],
    ...(quarantine.length ? { quarantine } : {}),
    ...(Array.isArray(row.log) ? { log: row.log.filter((line): line is string => typeof line === 'string') } : {}),
    ...(row.pending === 'start' || row.pending === 'stop' ? { pending: row.pending } : {}),
    ...(refused && (refused.action === 'start' || refused.action === 'stop') && typeof refused.code === 'string' ? { refused: {
      action: refused.action, code: refused.code, ...(size(refused.running) !== undefined ? { running: size(refused.running) } : {}),
      ...(size(refused.pending) !== undefined ? { pending: size(refused.pending) } : {}) } } : {}),
  };
}

async function request(init: RequestInit = {}): Promise<HostAihub> {
  let response: Response;
  try {
    response = await fetchWithLogin(hostAihubPath, { credentials: 'same-origin', redirect: 'error', cache: 'no-store', ...init });
  } catch (failure) {
    if (failure instanceof DOMException && failure.name === 'AbortError') throw failure;
    throw new AihubError('无法连接主机，请重试。');
  }
  const body = object(await response.json().catch(() => undefined));
  if (!response.ok || !body) {
    const code = text(body?.code);
    const said = text(body?.error);
    const counts = { running: size(body?.running), pending: size(body?.pending) };
    const message = code ? aihubReason(code, counts) : said ?? `主机请求失败（HTTP ${response.status}）。`;
    throw new AihubError(message, said && said !== message ? said : undefined);
  }
  return hostAihubOf(body);
}

const readHostAihub = (signal?: AbortSignal) => request({ signal });

/** Starts or stops the built-in AIHub; the answer is its status after (or `pending` while it goes on). */
const changeHostAihub = (action: 'start' | 'stop') => request({ method: 'POST', headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ action }) });

export type HostAihubRead = {
  /** undefined until the first read answers, and after a read that failed. */
  data?: HostAihub;
  loading: boolean;
  /** Why the route could not be read. */
  error?: string;
  refresh: () => Promise<void>;
  /** Starts or stops it; rejects with the refusal in the page's words. */
  change: (action: 'start' | 'stop') => Promise<void>;
};

/** The built-in AIHub as the settings page shows it: read once connected, polled while it starts or an action runs. */
export function useHostAihub(connected: boolean, onChanged?: () => void): HostAihubRead {
  const [data, setData] = useState<HostAihub>();
  const [loading, setLoading] = useState(connected);
  const [error, setError] = useState<string>();
  const abort = useRef<AbortController>(undefined);
  const changed = useRef(onChanged);
  changed.current = onChanged;

  const refresh = useCallback(async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true);
    try {
      const next = await readHostAihub(controller.signal);
      if (controller.signal.aborted) return;
      setData(next);
      setError(undefined);
    } catch (failure) {
      if (controller.signal.aborted) return;
      setData(undefined);
      setError(failure instanceof Error ? failure.message : '无法读取内置 AIHub 状态。');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, []);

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
    if (!busy || !connected) return;
    const timer = setTimeout(() => void refresh(), pollMs);
    return () => clearTimeout(timer);
  }, [busy, connected, data, refresh]);

  const change = useCallback(async (action: 'start' | 'stop') => {
    try {
      const next = await changeHostAihub(action);
      setData(next);
      setError(undefined);
      if (!next.pending && next.state !== 'starting') changed.current?.();
    } catch (failure) {
      void refresh();
      throw failure;
    }
  }, [refresh]);

  return { data, loading, error, refresh, change };
}
