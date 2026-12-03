// The Mac app's hosts as this page sees them (window.polyforgeClient.workstations): detection and one React hook.
// An older app, a browser and a test page without the bridge get undefined and keep the page's own host only.
import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  ClientAppBridge, ClientWorkstation, ClientWorkstations, RemoteInstall, SshFailure, WorkstationFailure, WorkstationResult,
} from '../shared/client-app-bridge.ts';

type InstallerSource = Awaited<ReturnType<ClientWorkstations['installerSource']>>;

const members = ['list', 'refresh', 'onChange', 'generateKey', 'test', 'add', 'open', 'update', 'remove', 'signInAgain',
  'installerSource'] as const satisfies readonly (keyof ClientWorkstations)[];
const remoteMembers = ['identity', 'targets', 'connect', 'precheck', 'hosts', 'installDocker', 'connectExisting', 'startExisting',
  'install', 'cancel', 'updateResources', 'onEvent', 'close'] as const satisfies readonly (keyof RemoteInstall)[];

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

/**
 * Installing a remote host over SSH, when the Mac app offers all of it; undefined in an older app and a browser, where
 * 「新建 Docker 主机」 keeps the copied install command only. The older app (0.3.0 dev builds before the SSH wizard) is a
 * transition: 删除条件：v0.3.0 正式版发布时删除（owner 2026-12-02，Q1）.
 */
export function remoteInstallBridge(): RemoteInstall | undefined {
  const bridge = clientApp()?.remoteInstall;
  return bridge && remoteMembers.every(name => typeof bridge[name] === 'function') ? bridge : undefined;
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

/** An SSH install call whose rejection comes back as a failure with the sentence only ('remote-failed'). */
export async function settleRemote<T>(run: () => Promise<T>): Promise<T | SshFailure> {
  try { return await run(); } catch (error) { return { ok: false, code: 'remote-failed', message: bridgeFailure(error).message }; }
}

export type ClientHosts = {
  bridge: ClientWorkstations;
  /** Undefined until the first list arrives. */
  rows?: readonly ClientWorkstation[];
  /** The host this window shows. */
  current?: ClientWorkstation;
  /** Where 「新建 Docker 主机」 downloads the installer; null hides that mode, undefined while it is read. */
  installer?: InstallerSource;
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
  /** Signs this window's host in again with its saved key; on success the main process reloads the page. */
  signInAgain(): Promise<WorkstationResult | undefined>;
  /**
   * Removes the shown remote host after the window has switched to 本机 (ClientWorkstations.removeCurrent), as the
   * page's one switch: the menu says 本机 is opening meanwhile. Undefined in an app without it (dev.25 and older) or
   * without 本机; the function answers undefined while another switch or sign-in runs.
   */
  removeCurrent?: () => Promise<WorkstationResult | undefined>;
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

/**
 * An installer this page can install with: from dev.26 on the app names its sha256 (the install command checks it and
 * the installer takes no --version). A Mac app before dev.26 names none: its installer pulled from ghcr.io, which this
 * page's commands no longer support, so 「新建 Docker 主机」 is hidden there (the 「更新 Mac 应用」 path).
 */
export function usableInstaller(source: unknown): InstallerSource {
  const value = source as Partial<NonNullable<InstallerSource>> | null;
  return value && typeof value.url === 'string' && typeof value.version === 'string' && typeof value.sha256 === 'string' &&
    /^[0-9a-f]{64}$/.test(value.sha256) ? value as NonNullable<InstallerSource> : null;
}

/** The host list, kept current through onChange; undefined without the bridge. */
export function useClientWorkstations(): ClientHosts | undefined {
  const [bridge] = useState(workstationsBridge);
  const [rows, setRows] = useState<readonly ClientWorkstation[]>();
  const [installer, setInstaller] = useState<InstallerSource>();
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
    bridge.installerSource().then(source => { if (active) setInstaller(usableInstaller(source)); }, () => { if (active) setInstaller(null); });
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
    const result = await settle(() => bridge.signInAgain());
    // A success reloads the page: the controls stay disabled until then.
    if (!result.ok) setPending({ signingIn: false });
    return result;
  }, [bridge]);

  const current = rows?.find(row => row.current);
  const local = rows?.find(row => row.local);
  const removeCurrent = useCallback(async () => {
    if (!bridge?.removeCurrent || !current || current.local || !local || busy()) return undefined;
    setPending({ opening: local, signingIn: false });
    try { return await settle(() => bridge.removeCurrent!(current.id)); }
    finally { setPending({ signingIn: false }); }
  }, [bridge, current, local]);

  if (!bridge) return undefined;
  const removable = typeof bridge.removeCurrent === 'function' && current && !current.local && local;
  return { bridge, rows, current, installer, opening, signingIn, refresh, open, signInAgain, ...(removable && { removeCurrent }) };
}
