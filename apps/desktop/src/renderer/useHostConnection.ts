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

/** At most one automatic sign-in a minute per tab, so a login the host drops at once cannot reload the page forever. */
function autoSignInAllowed() {
  try {
    if (Date.now() - Number(sessionStorage.getItem(autoSignInKey)) < 60_000) return false;
    sessionStorage.setItem(autoSignInKey, String(Date.now()));
    return true;
  } catch { return false; }
}

type HostConnectionOptions = {
  transport: BrowserTransport;
  /** The Mac app's; a browser has none and signs in with the host password. */
  hosts: ReturnType<typeof useClientWorkstations>;
  clientStore: ReturnType<typeof useClientState>[1];
  /** The page's own state follows the connection: just before it is cleared, just after, and once a login is there. */
  onClearing: () => void;
  onCleared: () => void;
  onConnected: (result: Connection) => void;
  /** A connection that stays closed says so in the session list. */
  onFailed: (message: string) => void;
  dropDrafts: () => void;
  openPasswordDialog: () => void;
  closeDialog: () => void;
  closeSettings: () => void;
  /** 设置 › 主机 at the key of this saved host, which the host refused. */
  openHostKey: (host: string) => void;
};

/** This page's login to its host. */
export function useHostConnection({ transport, hosts, clientStore, onClearing, onCleared, onConnected, onFailed, dropDrafts,
  openPasswordDialog, closeDialog, closeSettings, openHostKey }: HostConnectionOptions) {
  const [connected, setConnection] = useState<Connection>();
  const [restoring, setRestoring] = useState(true);
  // The page stays hidden until its saved state is known, instead of showing the default theme first.
  const [stateSettled, setStateSettled] = useState(false);
  const [password, setPassword] = useState('');
  const [busy, setBusy] = useState(false);
  const [modalError, setModalError] = useState('');
  const currentConnectionKey = useRef<string>(undefined);
  // The password sign-in under way (connectWorkstation); closeConnect drops it.
  const connectInFlight = useRef<symbol>(undefined);
  const autoSignIn = useRef<() => void>(undefined);

  // The list itself is the connection's: every change of ui/session's writes back through `patchConnection`, and a fork or a
  // new session ends in the shell's own refresh.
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
    // The Mac app loads the page again once signed in: a draft kept here would only hold that load.
    if (autoSignIn.current) dropDrafts();
    closeDialog();
    closeSettings();
    setBusy(false);
    // The Mac app signs in again with the saved key by itself: no password dialog.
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
    // The saved state loads next to the login check: an existing login brings it back before the shell shows, and without one
    // the page shows its defaults until the user signs in.
    const loaded = clientStore.load().finally(() => { if (current) setStateSettled(true); });
    void Promise.all([transport.resume(), loaded]).then(([result]) => {
      if (!current) return;
      if (result) activateConnection(result);
      // The Mac app shows a host signed in; a page without its login lost it meanwhile.
      else autoSignIn.current?.();
    }).catch(error => {
      if (current) onFailed(errorText(error));
    }).finally(() => {
      if (current) setRestoring(false);
    });
    return () => { current = false; };
  }, [transport, activateConnection, clientStore]);

  /** The Mac app signs in again with its saved key and reloads the page; a browser asks for the password. */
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
    // At page load the list may still be on its way.
    const shown = hosts.current ?? (await hosts.bridge.list().catch(() => [])).find(row => row.current);
    if (shown && !shown.local) openHostKey(shown.id);
  }
  // A lost login (an expiry, or a page that loads without one) signs in again by itself, at most once a minute.
  autoSignIn.current = hosts ? () => { if (autoSignInAllowed()) void signInAgain(); } : undefined;

  /** A browser's sign-in with the host password. False when 主机设置 was closed meanwhile: closeConnect dropped the sign-in, and
   * nothing of it is kept. */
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
    // A sign-in dropped by closeConnect leaves the field alone: it may hold what was typed into 主机设置 since.
    let kept = true;
    try {
      kept = await connectWorkstation(password);
      if (kept) closeDialog();
    } catch (error) { setModalError(errorText(error)); }
    finally { if (kept) setPassword(''); }
  }

  /** 主机设置 closes at any time. A sign-in under way only reads, so it stops with it: its requests abort, and a connection it
   * made meanwhile closes. */
  function closeConnect() {
    setPassword('');
    closeDialog();
    if (!connectInFlight.current) return;
    connectInFlight.current = undefined;
    setBusy(false);
    clientStore.detach();
    void call(transport, 'disconnect', null).catch(() => undefined);
  }

  /** A refused sign-out throws, so Settings says why and the connection stays. */
  async function signOut() {
    await transport.signOut();
    clearConnection();
    dropDrafts();
    closeSettings();
  }

  return { connected, restoring, stateSettled, password, setPassword, busy, modalError, setModalError, currentConnectionKey,
    patchConnection, expireConnection, signIn, configure, closeConnect, signOut };
}
