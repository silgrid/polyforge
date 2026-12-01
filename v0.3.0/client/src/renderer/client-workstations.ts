// The Mac app's hosts as this page sees them (window.polyforgeClient.workstations): detection and one React hook.
// An older app, a browser and a test page without the bridge get undefined and keep the page's own host only.
import { useCallback, useEffect, useRef, useState } from 'react';
import type {
  ClientAppBridge, ClientWorkstation, ClientWorkstations, RemoteInstall, SshFailure, WorkstationFailure, WorkstationResult,
} from '../shared/client-app-bridge.ts';

type InstallerSource = Awaited<ReturnType<ClientWorkstations['installerSource']>>;

const members = ['list', 'refresh', 'onChange', 'generateKey', 'test', 'add', 'open', 'update', 'remove', 'signInAgain',
  'installerSource'] as const satisfies readonly (keyof ClientWorkstations)[];
const remoteMembers = ['identity', 'targets', 'connect', 'precheck', 'hosts', 'installDocker', 'connectExisting', 'startExisting',
  'install', 'cancel', 'updateResources', 'onEvent', 'close'] as const satisfies readonly (keyof RemoteInstall)[];

/** The Mac app's bridge on this page, any version; a browser has none. */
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
 * 「新建 Docker 主机」 keeps the copied install command only.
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
};

/** The host list, kept current through onChange; undefined without the bridge. */
export function useClientWorkstations(): ClientHosts | undefined {
  const [bridge] = useState(workstationsBridge);
  const [rows, setRows] = useState<readonly ClientWorkstation[]>();
  const [installer, setInstaller] = useState<InstallerSource>();
  const [opening, setOpening] = useState<ClientWorkstation>();
  const [signingIn, setSigningIn] = useState(false);
  const busy = useRef(false);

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
    bridge.installerSource().then(source => { if (active) setInstaller(source); }, () => { if (active) setInstaller(null); });
    return () => { active = false; stop(); };
  }, [bridge]);

  const refresh = useCallback(() => {
    bridge?.refresh().then(setRows, error => console.error('Cannot check the hosts:', error));
  }, [bridge]);

  const open = useCallback(async (row: ClientWorkstation) => {
    if (!bridge || busy.current) return undefined;
    busy.current = true;
    setOpening(row);
    try { return await settle(() => bridge.open(row.id)); }
    finally {
      busy.current = false;
      setOpening(undefined);
    }
  }, [bridge]);

  const signInAgain = useCallback(async () => {
    if (!bridge || busy.current) return undefined;
    busy.current = true;
    setSigningIn(true);
    const result = await settle(() => bridge.signInAgain());
    // A success reloads the page: the controls stay disabled until then.
    if (!result.ok) {
      busy.current = false;
      setSigningIn(false);
    }
    return result;
  }, [bridge]);

  if (!bridge) return undefined;
  return { bridge, rows, current: rows?.find(row => row.current), installer, opening, signingIn, refresh, open, signInAgain };
}
