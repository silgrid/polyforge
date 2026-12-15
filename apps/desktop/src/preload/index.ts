import { contextBridge, ipcRenderer } from 'electron';
import { launcherBridge } from '../launcher/preload-bridge.ts';

// Imports nothing the workstation preload imports: a module both use becomes a shared chunk, which a sandboxed
// preload cannot load.
contextBridge.exposeInMainWorld('polyforgeLauncher', launcherBridge(ipcRenderer));
