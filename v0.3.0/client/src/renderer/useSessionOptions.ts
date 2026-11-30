import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '../shared/contract.ts';
import type { Transport } from '../shared/contract.ts';
import type { HarnessOptions, HarnessPicks } from '../shared/harness-options.ts';
import { call } from './transport.ts';

type Catalog = NonNullable<HarnessOptions['catalog']>;

// Reading a catalog starts a harness process on the workstation. Sessions of one harness in one working
// directory share their catalog, so one read serves every session view for as long as the workstation
// caches it (30 seconds per session); a failed read is not kept.
const catalogTtl = 30_000;
const catalogReads = new Map<string, { result: Promise<Catalog | null>; expiresAt: number }>();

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

/**
 * The session's model and Effort. `scope` names the harness and working directory whose catalog the session
 * shares. The catalog is read when a menu opens, or at once when the session has no requested or running model:
 * then only the catalog can tell whether any model is available (`noModels`).
 */
export function useSessionOptions(transport: Transport, key: string, id: string, scope: string, enabled: boolean, leaseKnown: boolean, running: boolean) {
  const [value, setValue] = useState<HarnessOptions>();
  const [catalogLoading, setCatalogLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const savingRef = useRef(false);
  const pendingCatalog = useRef(false);
  const generation = useRef(0);

  const refresh = useCallback(async () => {
    if (!enabled || savingRef.current) return;
    const revision = ++generation.current;
    try {
      const value = await call(transport, 'harnessOptions', { key, id });
      if (revision === generation.current) setValue(previous => ({ ...value, catalog: previous?.catalog }));
    } catch {
      if (revision === generation.current) setValue(previous => previous && { ...previous, runtime: {} });
    }
  }, [transport, key, id, enabled]);

  useEffect(() => {
    if (leaseKnown) void refresh();
    return () => { ++generation.current; };
  }, [refresh, leaseKnown, running]);
  useEffect(() => {
    if (!value?.locked || running || !leaseKnown) return;
    const timer = setTimeout(() => void refresh(), 750);
    return () => clearTimeout(timer);
  }, [refresh, leaseKnown, running, value]);

  async function loadCatalog() {
    if (!enabled || pendingCatalog.current || savingRef.current) return;
    pendingCatalog.current = true;
    setCatalogLoading(true);
    try {
      const catalog = await readCatalog(transport, key, id, scope);
      setValue(previous => ({ requested: {}, runtime: {}, locked: false, ...previous, catalog }));
    } catch {
      setValue(previous => ({ requested: {}, runtime: {}, locked: false, ...previous, catalog: null }));
    } finally {
      pendingCatalog.current = false;
      setCatalogLoading(false);
    }
  }

  const unpicked = value !== undefined && !value.requested.model && !value.runtime.model;
  const catalogNeeded = enabled && unpicked && value.catalog === undefined;
  useEffect(() => {
    if (catalogNeeded) void loadCatalog();
  }, [catalogNeeded]); // eslint-disable-line react-hooks/exhaustive-deps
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
    } catch (failure) {
      setError(errorText(failure));
      refreshNeeded = true;
    } finally {
      savingRef.current = false;
      if (refreshNeeded) await refresh();
      setSaving(false);
    }
  }

  return { value, catalogLoading, saving, savingRef, error, noModels, refresh, loadCatalog, change };
}
