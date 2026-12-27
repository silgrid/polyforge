// The Mac app's hosts as this page sees them (window.polyforgeClient.workstations): detection and one React hook.
// An older app, a browser and a test page without the bridge get undefined and keep the page's own host only.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  ClientAppBridge, ClientWorkstation, ClientWorkstations, RemoteInstall, SshFailure, WorkstationFailure, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';

const members = ['list', 'refresh', 'onChange', 'generateKey', 'test', 'add', 'open', 'update', 'remove', 'signInAgain'] as const satisfies readonly (keyof ClientWorkstations)[];
const remoteMembers = ['identity', 'targets', 'connect', 'close'] as const satisfies readonly (keyof RemoteInstall)[];

/**
 * The app's bridge on this page, any version: the Mac app's, or a phone app's (Android, iPhone: platform, onBack, reauth,
 * setThemeSource only, so workstationsBridge and remoteInstallBridge stay undefined there); a browser has none.
 */
export function clientApp(): Partial<ClientAppBridge> | undefined {
  return (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
}

/** Switching between and adding hosts, when the Mac app offers all of it; undefined in an older app and a browser. */
export function workstationsBridge(): ClientWorkstations | undefined {
  const bridge = clientApp()?.workstations;
  return bridge && members.every(name => typeof bridge[name] === 'function') ? bridge : undefined;
}

/** Logging in to a server over SSH, when the Mac app offers it; undefined in a browser. */
export function remoteInstallBridge(): RemoteInstall | undefined {
  const bridge = clientApp()?.remoteInstall;
  return bridge && remoteMembers.every(name => typeof bridge[name] === 'function') ? bridge : undefined;
}

/** The native wizard's SSH login as the page wires it (useDesktop): the account and the auth the dialog chose
 * reach the bridge as given — root and the app key only where the wizard did not choose otherwise. */
export function nativeSetupSsh(remote: RemoteInstall): NativeSetupSsh {
  return {
    identity: () => remote.identity(),
    close: id => remote.close(id),
    connect: input => remote.connect({ ...input, user: input.user ?? 'root', auth: input.auth ?? { method: 'key' } }),
    onCheckProgress: listener => remote.onCheckProgress?.(listener) ?? (() => {}),
  };
}

/** Electron wraps a refused call ("Error invoking remote method '…': Error: …"); the page shows the sentence only. */
export function bridgeFailure(error: unknown): WorkstationFailure {
  const text = error instanceof Error ? error.message : String(error);
  return { ok: false, code: 'load-failed', message: text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '') };
}

/** A bridge call whose rejection comes back as a failure, like every refusal the main process returns. */
export async function settle<T extends object>(run: () => Promise<WorkstationResult<T>>): Promise<WorkstationResult<T>> {
  try { return await run(); } catch (error) { return bridgeFailure(error); }
}

/** An SSH call whose rejection comes back as a failure with the sentence only ('remote-failed'). */
export async function settleRemote<T>(run: () => Promise<T>): Promise<T | SshFailure> {
  try { return await run(); } catch (error) { return { ok: false, code: 'remote-failed', message: bridgeFailure(error).message }; }
}

export type ClientHosts = {
  bridge: ClientWorkstations;
  /** Undefined until the first list arrives. */
  rows?: readonly ClientWorkstation[];
  /** The host this window shows. */
  current?: ClientWorkstation;
  /** The host being opened; the other rows wait meanwhile. */
  opening?: ClientWorkstation;
  /** True while the shown host signs in again. */
  signingIn: boolean;
  refresh(): void;
  /**
   * Shows `row`'s window (this one hides); a failure comes back for the caller's own reaction. Undefined: another
   * switch or sign-in from this page is still running, so this one did not start.
   */
  open(row: ClientWorkstation): Promise<WorkstationResult | undefined>;
  /** Signs this window's host in again with its saved key; on success the main process reloads the page, which may ask first. */
  signInAgain(): Promise<WorkstationResult | undefined>;
};

/**
 * The page's one switch or sign-in at a time, shared by every useClientWorkstations on the page (the top bar's menu,
 * 设置 → 主机): while one runs, the others do not start.
 */
type Pending = { opening?: ClientWorkstation; signingIn: boolean };
let pending: Pending = { signingIn: false };
const pendingListeners = new Set<() => void>();
const busy = () => Boolean(pending.opening || pending.signingIn);

function setPending(next: Pending) {
  pending = next;
  for (const listener of [...pendingListeners]) listener();
}

function subscribePending(listener: () => void) {
  pendingListeners.add(listener);
  return () => { pendingListeners.delete(listener); };
}

/** The host list, kept current through onChange; undefined without the bridge. */
export function useClientWorkstations(): ClientHosts | undefined {
  const [bridge] = useState(workstationsBridge);
  const [rows, setRows] = useState<readonly ClientWorkstation[]>();
  const { opening, signingIn } = useSyncExternalStore(subscribePending, () => pending);

  useEffect(() => {
    if (!bridge) return;
    let active = true;
    let changed = false;
    const stop = bridge.onChange(next => {
      changed = true;
      if (active) setRows(next);
    });
    // A change pushed while the first list was on its way is newer than that list.
    bridge.list().then(next => { if (active && !changed) setRows(next); }, error => console.error('Cannot list the hosts:', error));
    return () => { active = false; stop(); };
  }, [bridge]);

  const refresh = useCallback(() => {
    bridge?.refresh().then(setRows, error => console.error('Cannot check the hosts:', error));
  }, [bridge]);

  const open = useCallback(async (row: ClientWorkstation) => {
    if (!bridge || busy()) return undefined;
    setPending({ opening: row, signingIn: false });
    try { return await settle(() => bridge.open(row.id)); }
    finally { setPending({ signingIn: false }); }
  }, [bridge]);

  const signInAgain = useCallback(async () => {
    if (!bridge || busy()) return undefined;
    setPending({ signingIn: true });
    // A success reloads the page a moment later; a page kept at that question goes on with the new login.
    try { return await settle(() => bridge.signInAgain()); }
    finally { setPending({ signingIn: false }); }
  }, [bridge]);

  const current = rows?.find(row => row.current);
  if (!bridge) return undefined;
  return { bridge, rows, current, opening, signingIn, refresh, open, signInAgain };
}
