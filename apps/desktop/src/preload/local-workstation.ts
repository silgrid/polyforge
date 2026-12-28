import { contextBridge, ipcRenderer } from 'electron';
import { hostPageBridge } from './host-page-bridge.ts';

if (process.isMainFrame) {
  contextBridge.exposeInMainWorld('polyforgeClient', hostPageBridge(process.platform, ipcRenderer));
}
