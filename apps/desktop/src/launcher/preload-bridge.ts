// window.polyforgeLauncher as the launcher's page sees it; preload/index.ts exposes it (test/launcher-preload.test.ts
// pins the wiring). The sandboxed preload bundles this module: keep it free of Electron runtime imports, and of
// anything the host page's preload also loads (a module both use becomes a shared chunk).
import type { IpcRenderer } from 'electron';
import {
  ABORT_WORKSTATION, ADD_WORKSTATION, EDIT_WORKSTATION, FORCE_QUIT, IMPORT_OFFER, LOCAL_HOST, LOCAL_OP, MANAGE_WORKSTATION, NATIVE_SETUP, OPEN_WORKSTATION,
  QUIT_STATUS, REMOVE_WORKSTATION, STATUS, TEST_WORKSTATION, THEME, WORKSTATIONS, WORKSTATIONS_CHANGED, WORKSTATIONS_REFRESH,
} from './bridge.ts';
import type { Launcher, LauncherWorkstation, LocalOpView, QuitView } from './bridge.ts';
import type { NativeRemoteProgress } from '../shared/native-remote.ts';

export function launcherBridge(ipc: IpcRenderer): Launcher {
  return {
    nativeSetup: {
      identity: () => ipc.invoke(NATIVE_SETUP.identity),
      connect: input => ipc.invoke(NATIVE_SETUP.connect, input),
      action: (session, action) => ipc.invoke(NATIVE_SETUP.action, session, action),
      close: id => ipc.invoke(NATIVE_SETUP.close, id),
      check: (hostId, input) => ipc.invoke(NATIVE_SETUP.check, hostId, input),
      onCheckProgress: listener => {
        const forward = (_event: unknown, event: NativeRemoteProgress) => listener(event);
        ipc.on(NATIVE_SETUP.checkProgress, forward);
        return () => { ipc.removeListener(NATIVE_SETUP.checkProgress, forward); };
      },
    },
    workstations: () => ipc.invoke(WORKSTATIONS),
    refreshWorkstations: () => ipc.invoke(WORKSTATIONS_REFRESH),
    onWorkstations: listener => {
      ipc.on(WORKSTATIONS_CHANGED, (_event, rows: LauncherWorkstation[]) => listener(rows));
    },
    openWorkstation: id => ipc.invoke(OPEN_WORKSTATION, id),
    addWorkstation: input => ipc.invoke(ADD_WORKSTATION, input),
    editWorkstation: (id, change) => ipc.invoke(EDIT_WORKSTATION.invoke, id, change),
    testWorkstation: input => ipc.invoke(TEST_WORKSTATION.invoke, input),
    abortWorkstation: attempt => ipc.invoke(ABORT_WORKSTATION.invoke, attempt),
    localAction: action => ipc.invoke(LOCAL_HOST.action, action),
    onLocalOp: listener => { ipc.on(LOCAL_OP, (_event, view: LocalOpView | null) => listener(view)); },
    removeWorkstation: id => ipc.invoke(REMOVE_WORKSTATION.invoke, id),
    manageWorkstation: id => ipc.invoke(MANAGE_WORKSTATION.invoke, id),
    importOffer: () => ipc.invoke(IMPORT_OFFER.status),
    importRun: () => ipc.invoke(IMPORT_OFFER.run),
    importSkip: () => ipc.invoke(IMPORT_OFFER.skip),
    onStatus: listener => {
      ipc.on(STATUS, (_event, message: string, busy: boolean) => listener(message, busy));
    },
    onQuit: listener => { ipc.on(QUIT_STATUS, (_event, view: QuitView) => listener(view)); },
    forceQuit: () => ipc.invoke(FORCE_QUIT),
    dark: ipc.sendSync(THEME) === true,
    onTheme: listener => { ipc.on(THEME, (_event, dark: unknown) => listener(dark === true)); },
  };
}
