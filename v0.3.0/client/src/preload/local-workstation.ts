import { contextBridge, ipcRenderer } from 'electron';
import { CLIENT_APP_CHANGED, CLIENT_APP_CHECK, CLIENT_APP_INSTALL, CLIENT_APP_STATE } from '../shared/client-app-bridge.ts';
import type { ClientAppBridge, ClientAppState } from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';

// Loaded by every workstation window. The main process checks the sender of each request.
if (process.isMainFrame) {
  const client: ClientAppBridge = {
    state: () => ipcRenderer.invoke(CLIENT_APP_STATE),
    check: () => ipcRenderer.invoke(CLIENT_APP_CHECK),
    install: () => ipcRenderer.invoke(CLIENT_APP_INSTALL),
    onChange: listener => {
      const forward = (_event: unknown, state: ClientAppState) => listener(state);
      ipcRenderer.on(CLIENT_APP_CHANGED, forward);
      return () => { ipcRenderer.removeListener(CLIENT_APP_CHANGED, forward); };
    },
  };
  contextBridge.exposeInMainWorld('polyforgeClient', client);
}

if (process.isMainFrame && isLocalWorkstationEntry(location.href)) {
  contextBridge.exposeInMainWorld('polyforgeLocalWorkstation', {
    update: (): Promise<void> => ipcRenderer.invoke(UPDATE_LOCAL_WORKSTATION),
  });
}
