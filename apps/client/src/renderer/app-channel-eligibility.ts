// Whether the Mac app may offer and read 开发版 (SettingsUpdateChannel.tsx, main/channel.ts effectiveChannel): the same
// rule as the host's own picker, its GET /api/host/dev-channel-eligibility on this page's login. The page checks once
// per connection and when the settings section asks again, and tells the main process each answer; no answer, a
// failure or a timeout is not eligible.
import { useEffect, useSyncExternalStore } from 'react';
import { clientApp } from './client-workstations.ts';
import { hostJson } from './host-login.ts';

/** The host gives its own check 12 s; a little more here so its answer, not this timeout, decides. */
const TIMEOUT_MS = 15_000;

let eligible = false;
const listeners = new Set<() => void>();
function publish(value: boolean) {
  clientApp()?.updateChannel?.eligible(value);
  if (value === eligible) return;
  eligible = value;
  for (const listener of listeners) listener();
}

let running: Promise<void> | undefined;
/** Asks the host now (one check at a time); the Mac app only. */
export function checkDevEligible(): Promise<void> {
  if (!clientApp()?.updateChannel) return Promise.resolve();
  running ??= hostJson('/api/host/dev-channel-eligibility', { timeoutMs: TIMEOUT_MS })
    .then(body => publish(body.eligible === true), () => publish(false))
    .finally(() => { running = undefined; });
  return running;
}

/** Checks on each new connection (`connection`: its key, undefined while not connected). */
export function useDevEligibilityWatch(connection: string | undefined) {
  useEffect(() => {
    if (connection === undefined) publish(false);
    else void checkDevEligible();
  }, [connection]);
}

export function useDevEligible(): boolean {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener); }; }, () => eligible);
}
