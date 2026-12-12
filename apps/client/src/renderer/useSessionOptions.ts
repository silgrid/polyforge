import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { HarnessOptions, HarnessPicks } from '../../../../packages/contract/src/index.ts';
import { errorText } from '../../../../packages/contract/src/index.ts';
import type { Transport } from '../../../../packages/contract/src/index.ts';
import { call } from './transport.ts';
import { whenShown } from './poll.ts';

type Catalog = NonNullable<HarnessOptions['catalog']>;

// Reading a catalog starts a harness process on the workstation. Sessions of one harness in one working
// directory share their catalog, so one read serves every session view for as long as the workstation
// caches it (30 seconds per session); a failed read is not kept.
const catalogTtl = 30_000;
const catalogReads = new Map<string, { result: Promise<Catalog | null>; expiresAt: number }>();

// Harness settings shape every session's options: a saved change (connections, models, defaults, Effort levels,
// installs, logins) or a closed settings dialog drops the shared catalogs, and each session view reads its options again.
let optionsEpoch = 0;
const optionsListeners = new Set<() => void>();
const subscribeOptions = (listener: () => void) => {
  optionsListeners.add(listener);
  return () => { optionsListeners.delete(listener); };
};
const readOptionsEpoch = () => optionsEpoch;

/** Harness settings changed: every open session reads its harness, model and Effort options again. */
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
  const epoch = useSyncExternalStore(subscribeOptions, readOptionsEpoch);
  const seenEpoch = useRef(epoch);
  // A catalog read once is read again after a settings change; until then the old one stays on screen.
  const catalogWanted = useRef(false);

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
    // Locked while idle: read again shortly, deferred while the page is hidden (poll.ts).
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
    // Settings changed while the catalog was read: that read may be stale.
    if (readAt !== optionsEpoch) void loadCatalog();
  }

  useEffect(() => {
    if (seenEpoch.current === epoch) return;
    seenEpoch.current = epoch;
    if (leaseKnown) void refresh();
    if (catalogWanted.current) void loadCatalog();
  }, [epoch]); // eslint-disable-line react-hooks/exhaustive-deps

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
