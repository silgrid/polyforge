import { useCallback, useEffect, useState, useSyncExternalStore } from 'react';
import type {
  ClientAppBridge, ClientWorkstation, ClientWorkstations, RemoteInstall, SshFailure, WorkstationFailure, WorkstationResult,
} from '../shared/client-app-bridge.ts';
import type { NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export function clientApp(): Partial<ClientAppBridge> | undefined {
  return (window as Window & { polyforgeClient?: Partial<ClientAppBridge> }).polyforgeClient;
}

export const remoteInstallBridge = (): RemoteInstall | undefined => clientApp()?.remoteInstall;

export function nativeSetupSsh(remote: RemoteInstall): NativeSetupSsh {
  return {
    identity: () => remote.identity(),
    close: id => remote.close(id),
    connect: input => remote.connect({ ...input, user: input.user ?? 'root', auth: input.auth ?? { method: 'key' } }),
    onCheckProgress: listener => remote.onCheckProgress(listener),
  };
}

/** Electron wraps a refused call ("Error invoking remote method '…': Error: …"). */
export function bridgeFailure(error: unknown): WorkstationFailure {
  const text = error instanceof Error ? error.message : String(error);
  return { ok: false, code: 'load-failed', message: text.replace(/^Error invoking remote method '[^']*': (?:\w*Error: )?/, '') };
}

export async function settle<T extends object>(run: () => Promise<WorkstationResult<T>>): Promise<WorkstationResult<T>> {
  try { return await run(); } catch (error) { return bridgeFailure(error); }
}

export async function settleRemote<T>(run: () => Promise<T>): Promise<T | SshFailure> {
  try { return await run(); } catch (error) { return { ok: false, code: 'remote-failed', message: bridgeFailure(error).message }; }
}

export type ClientHosts = {
  bridge: ClientWorkstations;
  rows?: readonly ClientWorkstation[];
  current?: ClientWorkstation;
  opening?: ClientWorkstation;
  signingIn: boolean;
  refresh(): void;
  open(row: ClientWorkstation): Promise<WorkstationResult | undefined>;
  signInAgain(): Promise<WorkstationResult | undefined>;
};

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

export function useClientWorkstations(): ClientHosts | undefined {
  const [bridge] = useState(() => clientApp()?.workstations);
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
    try { return await settle(() => bridge.signInAgain()); }
    finally { setPending({ signingIn: false }); }
  }, [bridge]);

  const current = rows?.find(row => row.current);
  if (!bridge) return undefined;
  return { bridge, rows, current, opening, signingIn, refresh, open, signInAgain };
}
