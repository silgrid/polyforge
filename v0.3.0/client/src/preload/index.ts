import { contextBridge, ipcRenderer } from 'electron';
import { CANCEL, CONNECT, LOCAL_AVAILABILITY, START_LOCAL, STATUS, THEME } from '../launcher/bridge.ts';
import type { Launcher, LocalStartStep } from '../launcher/bridge.ts';

// Imports nothing the workstation preload imports: a module both use becomes a shared chunk, which a sandboxed
// preload cannot load.
const launcher: Launcher = {
  connect: address => ipcRenderer.invoke(CONNECT, address),
  startLocal: password => ipcRenderer.invoke(START_LOCAL, password),
  localAvailability: () => ipcRenderer.invoke(LOCAL_AVAILABILITY),
  cancel: () => ipcRenderer.invoke(CANCEL),
  onStatus: listener => {
    ipcRenderer.on(STATUS, (_event, message: string, busy: boolean, step?: LocalStartStep) => listener(message, busy, step));
  },
  dark: ipcRenderer.sendSync(THEME) === true,
  onTheme: listener => { ipcRenderer.on(THEME, (_event, dark: unknown) => listener(dark === true)); },
};
contextBridge.exposeInMainWorld('polyforgeLauncher', launcher);
