import { useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import type { Automation } from '@polyforge/contract';
import { topics } from '@polyforge/events';
import { useTopic } from '@polyforge/ui/kit';
import { connectionRecoveries, subscribeConnection } from '@polyforge/ui/kit/browser';
import { automationStore } from './store.ts';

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
  seen?: Readonly<Record<string, number>>,
): T[] {
  return rows.filter(row => {
    if (!isAutomationFailed(row) || row.lastRun === undefined) return false;
    const seenAt = seen?.[row.id];
    return seenAt === undefined || row.lastRun.startedAt > seenAt;
  });
}

export function automationRailSummary(
  rows: readonly AutomationStatusRow[],
  seen?: Readonly<Record<string, number>>,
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
  current: Readonly<Record<string, number>> | undefined,
  rows: readonly AutomationStatusRow[],
  seenId: string,
  seenAt: number,
): Record<string, number> {
  const next: Record<string, number> = {};
  if (current) {
    for (const row of rows) {
      const seen = current[row.id];
      if (seen !== undefined && isAutomationFailed(row) && row.lastRun && seen >= row.lastRun.startedAt) {
        next[row.id] = seen;
      }
    }
  }
  next[seenId] = Math.max(next[seenId] ?? 0, seenAt);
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

export function useAutomationStatus(
  connectionKey: string | undefined,
  refreshRevision: number,
  seenFailed?: Readonly<Record<string, number>>,
  onRecover?: () => void,
): AutomationRailSummary {
  const state = useSyncExternalStore(automationStore.subscribe, automationStore.snapshot);
  const recoveries = useSyncExternalStore(subscribeConnection, connectionRecoveries);
  const lastKey = useRef(connectionKey);
  const lastRecoveries = useRef(recoveries);
  const recoverRef = useRef(onRecover);
  useLayoutEffect(() => {
    recoverRef.current = onRecover;
  });

  useTopic(
    connectionKey ? topics.automations : undefined,
    () => automationStore.read(undefined, true),
    [],
    false,
  );

  useEffect(() => {
    if (lastKey.current !== connectionKey) {
      lastKey.current = connectionKey;
      automationStore.reset();
    }
    if (connectionKey && document.visibilityState === 'visible') {
      void automationStore.read(undefined, true);
    }
  }, [connectionKey, refreshRevision, recoveries]);

  useEffect(() => {
    if (recoveries === lastRecoveries.current) return;
    lastRecoveries.current = recoveries;
    if (connectionKey) recoverRef.current?.();
  }, [connectionKey, recoveries]);

  const rows = connectionKey && lastKey.current === connectionKey ? state.reply?.automations ?? emptyRows : emptyRows;
  return useMemo(() => automationRailSummary(rows, seenFailed), [rows, seenFailed]);
}
