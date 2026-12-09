// The newer-version mark (owner 12-06, polyforge#313): the rail's brand marks its version line when the host's Bundle
// has a newer release, or (Mac app) the app itself has one. It only finds and marks; updating is the version popover's
// 「更新到 X」 and, for the app, the menu's 「检查更新…」 (install-mac.sh, in Terminal) — the app never replaces itself.
//
// Bundle: the page checks in the background (GET /api/settings/components, the popover's own check) once it is connected,
// then every 6 hours while it shows; a failed check — offline, a channel out of reach — marks nothing, says nothing, and
// comes again after 30 minutes. The host's other tabs share the answer through this origin's localStorage (`storageKey`):
// a tab whose stored answer is fresh does not check, so the host is asked once per period, not once per window. Two
// tabs due at the same moment may both ask: the host joins checks that overlap (settings-service.ts).
// The Mac app: its main process checks its own channel every 6 hours, once for all its pages (main/app-update.ts
// watchAppUpdate), and tells each host page through polyforgeClient.appUpdate.
import { useEffect, useSyncExternalStore } from 'react';
import { clientApp } from './client-workstations.ts';
import type { ClientAppUpdate } from '../shared/client-app-bridge.ts';
import type { SettingsComponentsCheck } from './settings/types.ts';

export const UPDATE_CHECK_PERIOD_MS = 6 * 60 * 60 * 1000;
/** A failed check comes again sooner. */
export const UPDATE_RETRY_MS = 30 * 60 * 1000;
/** This origin's last check: when it started or ended, and its answer (none while it runs, or when it failed). */
export const storageKey = 'pf.updateWatch.bundle';

type Stored = { checkedAt: number; report?: SettingsComponentsCheck };
type State = { report?: SettingsComponentsCheck; app?: string };
/**
 * What the brand marks: the Bundle's newer release (`bundleBlocked` when it needs a newer image first) and the app's, each
 * absent when there is none or it is unknown.
 */
export type UpdateNews = { bundle?: string; bundleBlocked?: true; app?: string };

let state: State = {};
const listeners = new Set<() => void>();
function set(next: Partial<State>) {
  state = { ...state, ...next };
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function storage(): Storage | undefined {
  try { return globalThis.localStorage; } catch { return undefined; }
}
function readStored(): Stored | undefined {
  try {
    const value = JSON.parse(storage()?.getItem(storageKey) ?? 'null') as Stored | null;
    if (!value || typeof value.checkedAt !== 'number' || !Number.isFinite(value.checkedAt)) return undefined;
    const report = value.report;
    const valid = report && report.channel !== 'dev' && typeof report.current === 'string' && typeof report.latest === 'string' && typeof report.upgradable === 'boolean';
    return { checkedAt: value.checkedAt, ...(valid && { report }) };
  } catch { return undefined; }
}
function store(value: Stored) {
  try { storage()?.setItem(storageKey, JSON.stringify(value)); } catch { /* storage denied: this tab alone */ }
}

/** A check's answer, from the background or the popover: the mark follows it, and so do the host's other tabs. */
export function recordBundleCheck(report: SettingsComponentsCheck) {
  // Eligibility is live; do not restore a development offer from another page or session.
  store({ checkedAt: Date.now(), ...(report.channel !== 'dev' && { report }) });
  set({ report });
  return report;
}

/** The newer release an answer offers: one the host can install, or one that needs a newer image first. */
function newer(report: SettingsComponentsCheck | undefined, installed: string | undefined) {
  if (!report || !installed || report.current !== installed || report.latest === report.current) return undefined;
  return report.upgradable || report.blocked ? report.latest : undefined;
}

/**
 * Checks the host's Bundle (`installed`, its version) in the background with `check` while the page is connected to it
 * (`check` defined); `check` must not change between renders.
 */
export function useBundleWatch(check: ((signal: AbortSignal) => Promise<SettingsComponentsCheck>) | undefined, installed: string | undefined) {
  useEffect(() => {
    if (!check || !installed) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running: AbortController | undefined;
    let stopped = false;
    // How long until the next check is due (0: now), from what this origin stored. An answer for another installed version
    // (the host was updated, or the page's settings are behind) counts as none: again after UPDATE_RETRY_MS, never sooner,
    // so a page whose settings lag cannot check in a loop.
    const wait = (stored: Stored | undefined) => {
      if (!stored) return 0;
      const period = stored.report?.current === installed ? UPDATE_CHECK_PERIOD_MS : UPDATE_RETRY_MS;
      return Math.max(0, stored.checkedAt + period - Date.now());
    };
    const schedule = (ms: number) => {
      clearTimeout(timer);
      // setTimeout's limit is about 24.8 days; 6 hours is well inside it.
      timer = setTimeout(run, Math.max(1000, ms));
    };
    function run() {
      if (stopped || running) return;
      const stored = readStored();
      const due = wait(stored);
      const known = stored?.report && stored.report.current === installed ? stored.report : undefined;
      if (known) set({ report: known });
      if (due > 0) return schedule(due);
      // Hidden: the next showing checks (visibilitychange).
      if (document.visibilityState === 'hidden') return;
      // The lease: this origin's other tabs see a check under way and wait for its answer.
      store({ checkedAt: Date.now(), ...(known && { report: known }) });
      const controller = running = new AbortController();
      check!(controller.signal).then(report => {
        if (controller.signal.aborted) return;
        recordBundleCheck(report);
      }, () => {
        if (controller.signal.aborted) return;
        // Unknown: no mark, no message; again after UPDATE_RETRY_MS.
        store({ checkedAt: Date.now() });
        set({ report: undefined });
      }).finally(() => {
        if (running === controller) running = undefined;
        if (!stopped) schedule(wait(readStored()));
      });
    }
    const shown = () => { if (document.visibilityState === 'visible') run(); };
    // Another tab of this host wrote its answer (or its lease).
    const shared = (event: StorageEvent) => {
      if (event.key !== storageKey) return;
      const stored = readStored();
      set({ report: stored?.report?.current === installed ? stored.report : undefined });
      if (!running) schedule(wait(stored));
    };
    run();
    window.addEventListener('focus', run);
    document.addEventListener('visibilitychange', shown);
    window.addEventListener('storage', shared);
    return () => {
      stopped = true;
      clearTimeout(timer);
      running?.abort();
      running = undefined;
      window.removeEventListener('focus', run);
      document.removeEventListener('visibilitychange', shown);
      window.removeEventListener('storage', shared);
    };
  }, [check, installed]);
}

/** The Mac app's bridge for its own newer release, when this app has it (dev.31 and older do not). */
function appBridge(): ClientAppUpdate | undefined {
  const bridge = clientApp()?.appUpdate;
  return bridge && typeof bridge.state === 'function' && typeof bridge.onChange === 'function' && typeof bridge.check === 'function'
    ? bridge : undefined;
}
const appVersion = (value: unknown) => typeof value === 'string' && value.length > 0 && value.length <= 64 ? value : undefined;
let appWatched = false;
function watchApp() {
  if (appWatched) return;
  appWatched = true;
  const bridge = appBridge();
  if (!bridge) return;
  bridge.onChange(version => set({ app: appVersion(version) }));
  bridge.state().then(version => set({ app: appVersion(version) }), () => {});
}

/** The newer releases to mark for the host's Bundle (`installed`) and, in the Mac app, for the app itself. */
export function useUpdateNews(installed: string | undefined): UpdateNews {
  useEffect(watchApp, []);
  const current = useSyncExternalStore(subscribe, () => state);
  const bundle = newer(current.report, installed);
  return { ...(bundle && { bundle, ...(!current.report?.upgradable && { bundleBlocked: true as const }) }),
    ...(current.app && { app: current.app }) };
}

/** The popover's 「安装…」: the Mac app's own 「检查更新…」 (its dialog: install in Terminal, copy the command, the home page). */
export function installAppUpdate() {
  void appBridge()?.check().catch(() => {});
}
