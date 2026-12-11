import { contextBridge, ipcRenderer } from 'electron';
import { hostPageBridge } from './host-page-bridge.ts';
import { isLocalWorkstationEntry, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { EXPORT_LOCAL_DATA, LOCAL_EXPORT_PHASES, LOCAL_EXPORT_PROGRESS, REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE } from '../shared/local-workstation-bridge.ts';
import { CHECK_APP_UPDATE, COPY_LOCAL_HOST_KEY, LOCAL_HOST_KEY, LOCAL_RESOURCES, RESTART_LOCAL, SET_LOCAL_RESOURCES, UPGRADE_LOCAL_IMAGE } from '../shared/local-workstation-bridge.ts';
import { LOCAL_HOST_MODE, SET_LOCAL_HOST_MODE } from '../shared/local-workstation-bridge.ts';
import type { LocalExportPhase, LocalWorkstationBridge } from '../shared/local-workstation-bridge.ts';
import { exposedLocalUpdates } from '../main/local-update.ts';

// Loaded by every host page (a view in the app's window). The main process checks the sender of each request.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('polyforgeClient', hostPageBridge(process.platform, ipcRenderer));
}

if (process.isMainFrame && isLocalWorkstationEntry(location.href)) {
  const local: LocalWorkstationBridge = {
    // Resolves when the update ends on this page; a page that the update reloads or replaces learns the outcome
    // from onUpdateResult instead.
    update: (): Promise<void> => ipcRenderer.invoke(UPDATE_LOCAL_WORKSTATION),
    ...exposedLocalUpdates(ipcRenderer),
    revealWorkspace: name => ipcRenderer.invoke(REVEAL_LOCAL_WORKSPACE, name),
    exportData: () => ipcRenderer.invoke(EXPORT_LOCAL_DATA),
    onExportProgress: listener => {
      const forward = (_event: unknown, phase: LocalExportPhase) => {
        if (LOCAL_EXPORT_PHASES.includes(phase)) listener(phase);
      };
      ipcRenderer.on(LOCAL_EXPORT_PROGRESS, forward);
      return () => { ipcRenderer.removeListener(LOCAL_EXPORT_PROGRESS, forward); };
    },
    revealExport: file => ipcRenderer.invoke(REVEAL_LOCAL_EXPORT, file),
    resources: () => ipcRenderer.invoke(LOCAL_RESOURCES),
    setResources: limits => ipcRenderer.invoke(SET_LOCAL_RESOURCES, limits),
    restartLocal: () => ipcRenderer.invoke(RESTART_LOCAL),
    hostMode: () => ipcRenderer.invoke(LOCAL_HOST_MODE),
    setHostMode: change => ipcRenderer.invoke(SET_LOCAL_HOST_MODE, change),
    restartForMode: () => ipcRenderer.invoke(RESTART_LOCAL, 'mode'),
    hostKey: () => ipcRenderer.invoke(LOCAL_HOST_KEY),
    copyHostKey: () => ipcRenderer.invoke(COPY_LOCAL_HOST_KEY),
    checkAppUpdate: () => ipcRenderer.invoke(CHECK_APP_UPDATE),
    upgradeImage: () => ipcRenderer.invoke(UPGRADE_LOCAL_IMAGE),
  };
  contextBridge.exposeInMainWorld('polyforgeLocalWorkstation', local);
}
