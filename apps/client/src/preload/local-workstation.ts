import { contextBridge, ipcRenderer } from 'electron';
import { hostPageBridge } from './host-page-bridge.ts';

// Loaded by every host page (a view in the app's window). The main process checks the sender of each request.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('polyforgeClient', hostPageBridge(process.platform, ipcRenderer));
}
