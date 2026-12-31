import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { HarnessOptions, HarnessPicks } from '@polyforge/contract';
import { errorText } from '@polyforge/contract';
import type { Transport } from '@polyforge/contract';
import { call } from '../kit/transport.ts';
import { whenShown } from '../kit/poll.ts';

type Catalog = NonNullable<HarnessOptions['catalog']>;

const catalogTtl = 30_000;
const catalogReads = new Map<string, { result: Promise<Catalog | null>; expiresAt: number }>();

let optionsEpoch = 0;
const optionsListeners = new Set<() => void>();
const subscribeOptions = (listener: () => void) => {
  optionsListeners.add(listener);
  return () => { optionsListeners.delete(listener); };
};
const readOptionsEpoch = () => optionsEpoch;

export function invalidateSessionOptions() {
  catalogReads.clear();
  optionsEpoch++;
  for (const listener of optionsListeners) listener();
}

function readCatalog(transport: Transport, key: string, id: string, scope: string): Promise<Catalog | null> {
  const cacheKey = JSON.stringify([key, scope]);
  const cached = catalogReads.get(cacheKey);
  if (cached && cached.expiresAt > Date.now()) return cached.result;
  const entry = { result: call(transport, 'harnessOptions', { key, id, catalog: true }).then(value => value.catalog ?? null), expiresAt: Infinity };
  catalogReads.set(cacheKey, entry);
  const settle = (catalog: Catalog | null) => {
    if (catalog) entry.expiresAt = Date.now() + catalogTtl;
    else if (catalogReads.get(cacheKey) === entry) catalogReads.delete(cacheKey);
  };
  entry.result.then(settle, () => settle(null));
  return entry.result;
}

export function useSessionOptions(transport: Transport, key: string, id: string, scope: string, enabled: boolean, leaseKnown: boolean, running: boolean) {
  const [value, setValue] = useState<HarnessOptions>();
  const [loaded, setLoaded] = useState(false);
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const pendingCatalog = useRef(false);
  const generation = useRef(0);
  const epoch = useSyncExternalStore(subscribeOptions, readOptionsEpoch);
  const seenEpoch = useRef(epoch);
  const catalogWanted = useRef(false);

  const refresh = useCallback(async () => {
    if (!enabled || savingRef.current) return;
    const revision = ++generation.current;
    try {
      const value = await call(transport, 'harnessOptions', { key, id });
      if (revision === generation.current) setValue(previous => ({ ...value, catalog: previous?.catalog }));
    } catch {
      if (revision === generation.current) setValue(previous => previous && { ...previous, runtime: {} });
    } finally {
      if (revision === generation.current) setLoaded(true);
    }
  }, [transport, key, id, enabled]);

  useEffect(() => {
    setLoaded(false);
  }, [transport, key, id, enabled]);
  useEffect(() => {
    if (leaseKnown) void refresh();
    return () => { ++generation.current; };
  }, [refresh, leaseKnown, running]);
  useEffect(() => {
    if (!value?.locked || running || !leaseKnown) return;
    const controller = new AbortController();
    const timer = setTimeout(() => whenShown(() => void refresh(), controller.signal), 750);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [refresh, leaseKnown, running, value]);

  async function loadCatalog() {
    if (!enabled || pendingCatalog.current || savingRef.current) return;
    catalogWanted.current = true;
    pendingCatalog.current = true;
    setCatalogLoading(true);
    const readAt = optionsEpoch;
    try {
      const catalog = await readCatalog(transport, key, id, scope);
      setValue(previous => ({ requested: {}, runtime: {}, locked: false, ...previous, catalog }));
    } catch {
      setValue(previous => ({ requested: {}, runtime: {}, locked: false, ...previous, catalog: null }));
    } finally {
      pendingCatalog.current = false;
      setCatalogLoading(false);
    }
    if (readAt !== optionsEpoch) void loadCatalog();
  }

  useEffect(() => {
    if (seenEpoch.current === epoch) return;
    seenEpoch.current = epoch;
    if (leaseKnown) void refresh();
    if (catalogWanted.current) void loadCatalog();
  }, [epoch]);

  const unpicked = value !== undefined && !value.requested.model && !value.runtime.model;
  const catalogNeeded = enabled && unpicked && value.catalog === undefined;
  useEffect(() => {
    if (catalogNeeded) void loadCatalog();
  }, [catalogNeeded]);
  const noModels = unpicked && value.catalog?.models.length === 0 && !value.catalog.defaultModel;

  async function change(change: HarnessPicks) {
    if (!enabled || savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError('');
    ++generation.current;
    let refreshNeeded = false;
    try {
      const result = await call(transport, 'configureHarness', { key, id, change });
      setValue(previous => ({ ...result, catalog: previous?.catalog }));
      setLoaded(true);
    } catch (failure) {
      setError(errorText(failure));
      refreshNeeded = true;
    } finally {
      savingRef.current = false;
      if (refreshNeeded) await refresh();
      setSaving(false);
    }
  }

  return { value, loaded, catalogLoading, saving, savingRef, error, noModels, refresh, loadCatalog, change };
}
