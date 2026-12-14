// The workspace index read and its retry (useDesktop.tsx until #572 T3E): one read per connection, reread after an
// operation changed the workspaces or a Cell, and again once the page's connection is back after one read got no
// answer. The views hear of a change through `revision`; the shell and its pages read the index itself.
import { useCallback, useEffect, useRef, useState } from 'react';
import type { Transport, WorkspaceIndex } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import { call, connectionLost, useAfterOutage } from '@polyforge/ui/kit/browser';

/**
 * The workspace index of one connection; `index` stays while a reread runs or fails. `lost`: the last read got no answer
 * (the connection bar says so); it goes again once the connection is back.
 */
export type WorkspaceRead = { key: string; index?: WorkspaceIndex; error?: string; lost?: true; loading: boolean };

/**
 * Reads the workspace index of the connection `connectionKey`; `changed` after an operation that changed the
 * workspaces or a Cell. A later read that supersedes this one still carries the change. A read that got no answer
 * reads again once the page's connection is back (useAfterOutage), with the recovery count it began with.
 */
export function useWorkspaceRead(transport: Transport, connectionKey: string | undefined) {
  const [read, setRead] = useState<WorkspaceRead>();
  const [revision, setRevision] = useState(0);
  const request = useRef(0);
  const seen = useRef<{ key?: string; signature?: string }>({});
  const pendingChange = useRef(false);
  const outage = useAfterOutage();

  /**
   * Takes a workspace index of connection `key`. The data views hear of it when it differs from the last one of the same
   * connection (their first read is their own) or when `changed` says an operation changed what they read.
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

  // A read that got no answer reads again once the connection is back.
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

  /** Drops the read (a disconnect): the connection's next read starts clean. */
  const reset = useCallback(() => {
    ++request.current;
    setRead(undefined);
  }, []);

  return {
    /** The connection's own read, `undefined` while it is not the connection's. */
    state: read?.key === connectionKey && connectionKey !== undefined ? read : undefined,
    /** What the data views read again on: the index or a Cell's projects changed. */
    revision,
    load,
    take,
    adopt,
    reset,
  };
}
