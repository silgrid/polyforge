import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { Automation, AutomationsReply } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import { connectionRecoveries, hostJson, subscribeConnection } from '@polyforge/ui/kit/browser';

const endpoint = '/api/automations';

export type AutomationStatusRow = Pick<Automation, 'id' | 'enabled' | 'running' | 'lastRun'>;

export type AutomationRailSummary = {
  failedIds: readonly string[];
  runningCount: number;
};

export type AutomationRailBadge =
  | { kind: 'dot' }
  | { kind: 'count'; text: string };

export type AutomationAsk = {
  id?: string;
  list?: true;
  clearSearch?: true;
  seq: number;
};

export function isAutomationFailed(
  row: Pick<Automation, 'enabled' | 'running' | 'lastRun'>,
): boolean {
  return row.enabled
    && !row.running
    && (row.lastRun?.status === 'failed' || row.lastRun?.status === 'timeout');
}

export function unseenFailedAutomations<T extends AutomationStatusRow>(
  rows: readonly T[],
  seen?: Readonly<Record<string, string>>,
): T[] {
  return rows.filter(row => isAutomationFailed(row) && Boolean(row.lastRun?.id) && seen?.[row.id] !== row.lastRun?.id);
}

export function automationRailSummary(
  rows: readonly AutomationStatusRow[],
  seen?: Readonly<Record<string, string>>,
): AutomationRailSummary {
  const failedIds = unseenFailedAutomations(rows, seen).map(row => row.id);
  let runningCount = 0;
  for (const row of rows) {
    if (row.enabled && row.running) runningCount++;
  }
  return { failedIds, runningCount };
}

export function automationRailBadge(summary: AutomationRailSummary): AutomationRailBadge | undefined {
  if (summary.failedIds.length > 0) return { kind: 'dot' };
  if (summary.runningCount > 0) {
    return { kind: 'count', text: summary.runningCount > 99 ? '99+' : String(summary.runningCount) };
  }
  return undefined;
}

export function automationRailLabel(summary: AutomationRailSummary): string | undefined {
  if (summary.failedIds.length > 0) return `自动化，${summary.failedIds.length} 个失败`;
  if (summary.runningCount > 0) return `自动化，${summary.runningCount} 个运行中`;
  return undefined;
}

export function nextSeenFailed(
  current: Readonly<Record<string, string>> | undefined,
  rows: readonly AutomationStatusRow[],
  seenId: string,
  seenRunId: string,
): Record<string, string> {
  const next: Record<string, string> = {};
  if (current) {
    for (const row of rows) {
      const seen = current[row.id];
      if (seen && isAutomationFailed(row) && seen === row.lastRun?.id) next[row.id] = seen;
    }
  }
  next[seenId] = seenRunId;
  return next;
}

export function orderAutomationsFailedFirst<
  T extends Pick<Automation, 'enabled' | 'running' | 'lastRun'>,
>(rows: readonly T[]): T[] {
  const failed: T[] = [];
  const rest: T[] = [];
  for (const row of rows) {
    if (isAutomationFailed(row)) failed.push(row);
    else rest.push(row);
  }
  return [...failed, ...rest];
}

let askSeq = 0;

export function automationAskFor(
  target: { id?: string; failedIds?: readonly string[] },
): AutomationAsk | undefined {
  if (target.id !== undefined) return { id: target.id, seq: ++askSeq };
  const failed = target.failedIds;
  if (!failed?.length) return undefined;
  if (failed.length === 1) return { id: failed[0], clearSearch: true, seq: ++askSeq };
  return { list: true, clearSearch: true, seq: ++askSeq };
}

const emptyRows: readonly AutomationStatusRow[] = [];
let statusRows: readonly AutomationStatusRow[] = emptyRows;
let statusKey: string | undefined;
const statusListeners = new Set<() => void>();

function subscribeStatus(listener: () => void) {
  statusListeners.add(listener);
  return () => {
    statusListeners.delete(listener);
  };
}

export function automationStatusSnapshot(): readonly AutomationStatusRow[] {
  return statusRows;
}

export function syncAutomationStatus(rows: readonly AutomationStatusRow[]) {
  statusRows = rows;
  for (const listener of statusListeners) listener();
}

export function useAutomationStatus(
  connectionKey: string | undefined,
  refreshRevision: number,
  seenFailed?: Readonly<Record<string, string>>,
  onRecover?: () => void,
): AutomationRailSummary {
  const rows = useSyncExternalStore(subscribeStatus, automationStatusSnapshot);
  const recoveries = useSyncExternalStore(subscribeConnection, connectionRecoveries);
  const lastRecoveries = useRef(recoveries);
  const recoverRef = useRef(onRecover);
  useLayoutEffect(() => {
    recoverRef.current = onRecover;
  });

  useEffect(() => {
    if (statusKey === connectionKey) return;
    statusKey = connectionKey;
    syncAutomationStatus(emptyRows);
  }, [connectionKey]);

  useEffect(() => {
    if (recoveries === lastRecoveries.current) return;
    lastRecoveries.current = recoveries;
    if (connectionKey) recoverRef.current?.();
  }, [connectionKey, recoveries]);

  const read = useCallback(async (signal: AbortSignal) => {
    const reply = await hostJson(endpoint, { timeoutMs: 25_000, signal }) as AutomationsReply;
    if (!signal.aborted) syncAutomationStatus(reply.automations);
  }, []);

  useTopic(
    connectionKey ? topics.automations : undefined,
    read,
    [connectionKey, refreshRevision, recoveries],
  );

  const activeRows = connectionKey && statusKey === connectionKey ? rows : emptyRows;
  return useMemo(() => automationRailSummary(activeRows, seenFailed), [activeRows, seenFailed]);
}
