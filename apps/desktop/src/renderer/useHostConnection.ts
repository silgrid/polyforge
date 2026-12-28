import { useCallback, useEffect, useRef, useState } from 'react';
import { errorText } from '@polyforge/contract';
import type { Connection } from '@polyforge/contract';
import { call } from '@polyforge/ui/kit/browser';
import { toast } from '@polyforge/ui/kit/components';
import type { useClientState } from '@polyforge/ui/kit/state';
import { WORKSTATION_COPY } from '../shared/workstation-copy.ts';
import type { BrowserTransport } from './browser-transport.ts';
import type { useClientWorkstations } from './client-workstations.ts';

const autoSignInKey = 'polyforge.signInAgain';

/** At most once a minute, so a login the host drops at once cannot reload the page forever. */
function autoSignInAllowed() {
  try {
    if (Date.now() - Number(sessionStorage.getItem(autoSignInKey)) < 60_000) return false;
    sessionStorage.setItem(autoSignInKey, String(Date.now()));
    return true;
  } catch { return false; }
}

type HostConnectionOptions = {
  transport: BrowserTransport;
  hosts: ReturnType<typeof useClientWorkstations>;
  clientStore: ReturnType<typeof useClientState>[1];
  onClearing: () => void;
  onCleared: () => void;
  onConnected: (result: Connection) => void;
  onFailed: (message: string) => void;
  dropDrafts: () => void;
  openPasswordDialog: () => void;
  closeDialog: () => void;
  closeSettings: () => void;
  openHostKey: (host: string) => void;
};

export function useHostConnection({ transport, hosts, clientStore, onClearing, onCleared, onConnected, onFailed, dropDrafts,
  openPasswordDialog, closeDialog, closeSettings, openHostKey }: HostConnectionOptions) {
  const [connected, setConnection] = useState<Connection>();
  const [restoring, setRestoring] = useState(true);
  const [stateSettled, setStateSettled] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const currentConnectionKey = useRef<string>(undefined);
  const connectInFlight = useRef<symbol>(undefined);
  const autoSignIn = useRef<() => void>(undefined);

  const patchConnection = useCallback((key: string, update: (current: Connection) => Connection) => {
    setConnection(current => current?.key === key ? update(current) : current);
  }, []);

  const clearConnection = useCallback(() => {
    onClearing();
    currentConnectionKey.current = undefined;
    clientStore.detach();
    setConnection(undefined);
    onCleared();
  }, [clientStore]);

  const expireConnection = useCallback((key: string) => {
    if (currentConnectionKey.current !== key) return;
    clearConnection();
    if (autoSignIn.current) dropDrafts();
    closeDialog();
    closeSettings();
    setBusy(false);
    onFailed(autoSignIn.current ? WORKSTATION_COPY.expired : '主机认证已过期，请重新连接。');
    autoSignIn.current?.();
  }, [clearConnection]);

  const activateConnection = useCallback((result: Connection) => {
    currentConnectionKey.current = result.key;
    setConnection(result);
    onConnected(result);
  }, [clientStore]);

  useEffect(() => {
    let current = true;
    const loaded = clientStore.load().finally(() => { if (current) setStateSettled(true); });
    void Promise.all([transport.resume(), loaded]).then(([result]) => {
      if (!current) return;
      if (result) activateConnection(result);
      else autoSignIn.current?.();
    }).catch(error => {
      if (current) onFailed(errorText(error));
    }).finally(() => {
      if (current) setRestoring(false);
    });
    return () => { current = false; };
  }, [transport, activateConnection, clientStore]);

  function signIn() {
    if (hosts) void signInAgain();
    else openPasswordDialog();
  }

  async function signInAgain() {
    if (!hosts) return;
    const result = await hosts.signInAgain();
    if (!result || result.ok) return;
    toast(result.message, { tone: 'error', durationMs: 8000 });
    if (result.code !== 'key-rejected') return;
    const shown = hosts.current ?? (await hosts.bridge.list().catch(() => [])).find(row => row.current);
    if (shown && !shown.local) openHostKey(shown.id);
  }
  autoSignIn.current = hosts ? () => { if (autoSignInAllowed()) void signInAgain(); } : undefined;

  async function connectWorkstation(secret: string) {
    if (connectInFlight.current || restoring) throw new Error('主机正在连接，请稍候。');
    const attempt = Symbol('connect');
    const dropped = () => connectInFlight.current !== attempt;
    connectInFlight.current = attempt;
    setBusy(true);
    clearConnection();
    try {
      await call(transport, 'disconnect', null);
      if (dropped()) return false;
      const result = await call(transport, 'connect', { address: transport.origin, auth: 'cookie', password: secret });
      if (dropped()) return false;
      await clientStore.load();
      if (dropped()) return false;
      activateConnection(result);
      return true;
    } catch (error) {
      if (dropped()) return false;
      throw error;
    } finally {
      if (!dropped()) {
        connectInFlight.current = undefined;
        setBusy(false);
      }
    }
  }

  async function configure() {
    if (busy) return;
    setModalError('');
    let kept = true;
    try {
      kept = await connectWorkstation(password);
      if (kept) closeDialog();
    } catch (error) { setModalError(errorText(error)); }
    finally { if (kept) setPassword(''); }
  }

  function closeConnect() {
    setPassword('');
    closeDialog();
    if (!connectInFlight.current) return;
    connectInFlight.current = undefined;
    setBusy(false);
    clientStore.detach();
    void call(transport, 'disconnect', null).catch(() => undefined);
  }

  async function signOut() {
    await transport.signOut();
    clearConnection();
    dropDrafts();
    closeSettings();
  }

  return { connected, restoring, stateSettled, password, setPassword, busy, modalError, setModalError, currentConnectionKey,
    patchConnection, expireConnection, signIn, configure, closeConnect, signOut };
}
