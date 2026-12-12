import { contextBridge, ipcRenderer } from 'electron';
import {
  ADD_WORKSTATION, CANCEL, FORCE_QUIT, LOCAL_AVAILABILITY, NATIVE_SETUP, OPEN_WORKSTATION, QUIT_STATUS, START_LOCAL, STATUS, THEME, WORKSTATIONS,
  WORKSTATIONS_CHANGED,
} from '../launcher/bridge.ts';
import type { Launcher, LauncherWorkstation, LocalStartStep, QuitView } from '../launcher/bridge.ts';

// Imports nothing the workstation preload imports: a module both use becomes a shared chunk, which a sandboxed
// preload cannot load.
const launcher: Launcher = {
  nativeSetup: {
    identity: () => ipcRenderer.invoke(NATIVE_SETUP.identity),
    connect: input => ipcRenderer.invoke(NATIVE_SETUP.connect, input),
    action: (session, action) => ipcRenderer.invoke(NATIVE_SETUP.action, session, action),
    installOrdinary: (session, retry) => ipcRenderer.invoke(NATIVE_SETUP.installOrdinary, session, retry),
    close: id => ipcRenderer.invoke(NATIVE_SETUP.close, id),
  },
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
  onQuit: listener => { ipcRenderer.on(QUIT_STATUS, (_event, view: QuitView) => listener(view)); },
  forceQuit: () => ipcRenderer.invoke(FORCE_QUIT),
  dark: ipcRenderer.sendSync(THEME) === true,
  onTheme: listener => { ipcRenderer.on(THEME, (_event, dark: unknown) => listener(dark === true)); },
};
contextBridge.exposeInMainWorld('polyforgeLauncher', launcher);
