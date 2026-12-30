import { useCallback, useEffect, useRef, useState } from 'react';
import type { Transport, WorkspaceIndex } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { call, connectionLost, useAfterOutage } from '@polyforge/ui/kit/browser';

export type WorkspaceRead = { key: string; index?: WorkspaceIndex; error?: string; lost?: true; loading: boolean };

export function useWorkspaceRead(transport: Transport, connectionKey: string | undefined) {
  const [read, setRead] = useState<WorkspaceRead>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const seen = useRef<{ key?: string; signature?: string }>({});
  const pendingChange = useRef(false);
  const outage = useAfterOutage();

  const take = useCallback((key: string, index: WorkspaceIndex | undefined, changed: boolean) => {
    const signature = index && JSON.stringify(index);
    const known = seen.current;
    if (signature !== undefined) seen.current = { key, signature };
    pendingChange.current = false;
    if (changed || (signature !== undefined && known.key === key && known.signature !== signature)) setRevision(value => value + 1);
  }, []);

  const load = useCallback(async (key: string, changed = false) => {
    const serial = ++request.current;
    const before = outage.count();
    if (changed) pendingChange.current = true;
    const keep = (current?: WorkspaceRead) => current?.key === key ? current.index : undefined;
    setRead(current => ({ key, index: keep(current), loading: true }));
    try {
      const index = await call(transport, 'workspaces', { key });
      if (request.current === serial) {
        setRead({ key, index, loading: false });
        take(key, index, pendingChange.current);
      }
      return index;
    } catch (error) {
      if (request.current !== serial) return;
      const lost = connectionLost(error);
      if (lost) outage.lost(before);
      setRead(current => ({ key, index: keep(current), ...(lost ? { lost: true as const } : { error: errorText(error) }), loading: false }));
      take(key, undefined, pendingChange.current);
    }
  }, [transport, take, outage.count, outage.lost]);

  useEffect(() => {
    if (connectionKey) void load(connectionKey);
  }, [connectionKey, load]);

  const lostKey = read?.lost ? read.key : undefined;
  useEffect(() => {
    if (lostKey && lostKey === connectionKey) void load(lostKey);
  }, [outage.again]);

  const adopt = useCallback((key: string, index: WorkspaceIndex) => {
    ++request.current;
    setRead({ key, index, loading: false });
    take(key, index, true);
  }, [take]);

  const reset = useCallback(() => {
    ++request.current;
    setRead(undefined);
  }, []);

  return {
    state: read?.key === connectionKey && connectionKey !== undefined ? read : undefined,
    revision,
    load,
    take,
    adopt,
    reset,
  };
}
