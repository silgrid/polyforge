import { contextBridge, ipcRenderer } from 'electron';
import { hostPageBridge } from './host-page-bridge.ts';

// Loaded by every host page; the main process checks the sender of each request.
if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('polyforgeClient', hostPageBridge(process.platform, ipcRenderer));
}
