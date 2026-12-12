// The newer-version mark: the rail's brand marks the Mac app's own newer release. It only finds and marks; updating the
// app is the menu's 「检查更新…」 (install-mac.sh, in Terminal) — the app never replaces itself.
// The Mac app's main process checks its own channel every 6 hours, once for all its pages (main/app-update.ts
// watchAppUpdate), and tells each host page through polyforgeClient.appUpdate.
import { useEffect, useSyncExternalStore } from 'react';
import { clientApp } from './client-workstations.ts';
import type { ClientAppUpdate } from '../shared/client-app-bridge.ts';

/** What the brand marks: the app's newer release, absent when there is none or it is unknown. */
export type UpdateNews = { app?: string };

let state: UpdateNews = {};
const listeners = new Set<() => void>();
function set(next: UpdateNews) {
  state = next;
  for (const listener of listeners) listener();
}
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The Mac app's bridge for its own newer release, when this app has it. */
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
  bridge.onChange(version => set(appVersion(version) ? { app: appVersion(version) } : {}));
  bridge.state().then(version => set(appVersion(version) ? { app: appVersion(version) } : {}), () => {});
}

/** The Mac app's newer release to mark. */
export function useUpdateNews(): UpdateNews {
  useEffect(watchApp, []);
  return useSyncExternalStore(subscribe, () => state);
}

/** The popover's 「安装…」: the Mac app's own 「检查更新…」 (its dialog: install in Terminal, copy the command, the home page). */
export function installAppUpdate() {
  void appBridge()?.check().catch(() => {});
}
