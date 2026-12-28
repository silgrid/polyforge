import { contextBridge, ipcRenderer } from 'electron';
import { launcherBridge } from '../launcher/preload-bridge.ts';

// Imports nothing the host page's preload imports: a sandboxed preload cannot load a shared chunk.
contextBridge.exposeInMainWorld('polyforgeLauncher', launcherBridge(ipcRenderer));
