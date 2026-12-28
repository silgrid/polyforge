// The shell and the data views (kit/ScopePicker.tsx useScope) share this read; the views read their own data again on `revision`.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Transport, WorkspaceIndex } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { call, connectionLost, useAfterOutage } from '@polyforge/ui/kit/browser';

/** `index` stays while a reread runs or fails. `lost`: the last read got no answer; it goes again once the connection is back. */
export type WorkspaceRead = { key: string; index?: WorkspaceIndex; error?: string; lost?: true; loading: boolean };

/**
 * `changed` after an operation that changed the workspaces or a Cell; a later read that supersedes this one still carries
 * the change.
 */
export function useWorkspaceRead(transport: Transport, connectionKey: string | undefined) {
  const [read, setRead] = useState<WorkspaceRead>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const seen = useRef<{ key?: string; signature?: string }>({});
  const pendingChange = useRef(false);
  const outage = useAfterOutage();

  /**
   * Takes a workspace index of connection `key`. The data views read again when it differs from the last one of the same
   * connection (they start with the first one) or when `changed` says an operation changed what they read.
   */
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
      if (request.current !== serial) return;
      setRead({ key, index, loading: false });
      take(key, index, pendingChange.current);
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

  /** Adopts an index an operation just answered with (a rename or 停用): the next read cannot supersede it. */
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
