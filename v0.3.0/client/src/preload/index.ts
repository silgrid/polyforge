import { contextBridge, ipcRenderer } from 'electron';
import { CANCEL, CONNECT, LOCAL_AVAILABILITY, START_LOCAL, STATUS } from '../launcher/bridge.ts';
import type { Launcher } from '../launcher/bridge.ts';

const launcher: Launcher = {
  connect: address => ipcRenderer.invoke(CONNECT, address),
  startLocal: password => ipcRenderer.invoke(START_LOCAL, password),
  localAvailability: () => ipcRenderer.invoke(LOCAL_AVAILABILITY),
  cancel: () => ipcRenderer.invoke(CANCEL),
  onStatus: listener => { ipcRenderer.on(STATUS, (_event, message: string, busy: boolean) => listener(message, busy)); },
};
contextBridge.exposeInMainWorld('polyforgeLauncher', launcher);
