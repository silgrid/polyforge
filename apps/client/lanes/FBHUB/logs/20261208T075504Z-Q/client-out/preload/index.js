"use strict";
const electron = require("electron");
const START_LOCAL = "launcher:start-local";
const LOCAL_AVAILABILITY = "launcher:local-availability";
const CANCEL = "launcher:cancel";
const STATUS = "launcher:status";
const WORKSTATIONS = "launcher:workstations";
const WORKSTATIONS_CHANGED = "launcher:workstations-changed";
const OPEN_WORKSTATION = "launcher:open-workstation";
const ADD_WORKSTATION = "launcher:add-workstation";
const THEME = "launcher:theme";
const QUIT_STATUS = "launcher:quit-status";
const FORCE_QUIT = "launcher:force-quit";
const launcher = {
  startLocal: () => electron.ipcRenderer.invoke(START_LOCAL),
  localAvailability: () => electron.ipcRenderer.invoke(LOCAL_AVAILABILITY),
  cancel: () => electron.ipcRenderer.invoke(CANCEL),
  workstations: () => electron.ipcRenderer.invoke(WORKSTATIONS),
  onWorkstations: (listener) => {
    electron.ipcRenderer.on(WORKSTATIONS_CHANGED, (_event, rows) => listener(rows));
  },
  openWorkstation: (id) => electron.ipcRenderer.invoke(OPEN_WORKSTATION, id),
  addWorkstation: (input) => electron.ipcRenderer.invoke(ADD_WORKSTATION, input),
  onStatus: (listener) => {
    electron.ipcRenderer.on(STATUS, (_event, message, busy, step, detail) => listener(message, busy, step, typeof detail === "string" ? detail : void 0));
  },
  onQuit: (listener) => {
    electron.ipcRenderer.on(QUIT_STATUS, (_event, view) => listener(view));
  },
  forceQuit: () => electron.ipcRenderer.invoke(FORCE_QUIT),
  dark: electron.ipcRenderer.sendSync(THEME) === true,
  onTheme: (listener) => {
    electron.ipcRenderer.on(THEME, (_event, dark) => listener(dark === true));
  }
};
electron.contextBridge.exposeInMainWorld("polyforgeLauncher", launcher);
