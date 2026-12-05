import { contextBridge, ipcRenderer } from 'electron';
import {
  ADD_WORKSTATION, CANCEL, LOCAL_AVAILABILITY, OPEN_WORKSTATION, START_LOCAL, STATUS, THEME, WORKSTATIONS, WORKSTATIONS_CHANGED,
} from '../launcher/bridge.ts';
import type { Launcher, LauncherWorkstation, LocalStartStep } from '../launcher/bridge.ts';

// Imports nothing the workstation preload imports: a module both use becomes a shared chunk, which a sandboxed
// preload cannot load.
const launcher: Launcher = {
  startLocal: () => ipcRenderer.invoke(START_LOCAL),
  localAvailability: () => ipcRenderer.invoke(LOCAL_AVAILABILITY),
  cancel: () => ipcRenderer.invoke(CANCEL),
  workstations: () => ipcRenderer.invoke(WORKSTATIONS),
  onWorkstations: listener => {
    ipcRenderer.on(WORKSTATIONS_CHANGED, (_event, rows: LauncherWorkstation[]) => listener(rows));
  },
  openWorkstation: id => ipcRenderer.invoke(OPEN_WORKSTATION, id),
  addWorkstation: input => ipcRenderer.invoke(ADD_WORKSTATION, input),
  onStatus: listener => {
    ipcRenderer.on(STATUS, (_event, message: string, busy: boolean, step?: LocalStartStep, detail?: string) =>
      listener(message, busy, step, typeof detail === 'string' ? detail : undefined));
  },
  dark: ipcRenderer.sendSync(THEME) === true,
  onTheme: listener => { ipcRenderer.on(THEME, (_event, dark: unknown) => listener(dark === true)); },
};
contextBridge.exposeInMainWorld('polyforgeLauncher', launcher);
