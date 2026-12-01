import { contextBridge, ipcRenderer } from 'electron';
import { CLIENT_REMOTE_INSTALL, CLIENT_WORKSTATIONS } from '../shared/client-app-bridge.ts';
import type { ClientAppBridge, ClientWorkstation, ClientWorkstations, RemoteInstall, RemoteInstallEvent } from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { EXPORT_LOCAL_DATA, LOCAL_EXPORT_PHASES, LOCAL_EXPORT_PROGRESS, REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE } from '../shared/local-workstation-bridge.ts';
import { LOCAL_RESOURCES, RESTART_LOCAL, SET_LOCAL_RESOURCES } from '../shared/local-workstation-bridge.ts';
import type { LocalExportPhase, LocalWorkstationBridge } from '../shared/local-workstation-bridge.ts';
import { exposedLocalUpdates } from '../main/local-update.ts';
import { exposedWindowChrome, themeSourceSetter } from '../main/window-chrome.ts';

// Loaded by every workstation window. The main process checks the sender of each request.
if (process.isMainFrame) {
  // The same rule the main process used for this window's title bar; absent (no key) off macOS.
  const chrome = exposedWindowChrome(process.platform, ipcRenderer);
  // Switching between and adding hosts. The main process checks each call's window and arguments again; a failure
  // comes back as a value. Client updates live in the app menu (「检查更新…」), not here.
  const channel = CLIENT_WORKSTATIONS;
  const workstations: ClientWorkstations = {
    list: () => ipcRenderer.invoke(channel.list),
    refresh: () => ipcRenderer.invoke(channel.refresh),
    onChange: listener => {
      const forward = (_event: unknown, rows: ClientWorkstation[]) => listener(rows);
      ipcRenderer.on(channel.changed, forward);
      return () => { ipcRenderer.removeListener(channel.changed, forward); };
    },
    generateKey: () => ipcRenderer.invoke(channel.generateKey),
    test: input => ipcRenderer.invoke(channel.test, input),
    add: draft => ipcRenderer.invoke(channel.add, draft),
    open: id => ipcRenderer.invoke(channel.open, id),
    update: (id, change, options) => ipcRenderer.invoke(channel.update, id, change, options),
    remove: id => ipcRenderer.invoke(channel.remove, id),
    signInAgain: () => ipcRenderer.invoke(channel.signInAgain),
    installerSource: () => ipcRenderer.invoke(channel.installerSource),
  };
  // Installing a remote host over SSH: structured values only; the main process builds every remote command and
  // answers a session or run only to the window that started it.
  const ssh = CLIENT_REMOTE_INSTALL;
  const remoteInstall: RemoteInstall = {
    identity: () => ipcRenderer.invoke(ssh.identity),
    targets: () => ipcRenderer.invoke(ssh.targets),
    connect: input => ipcRenderer.invoke(ssh.connect, input),
    precheck: (session, plan) => ipcRenderer.invoke(ssh.precheck, session, plan),
    hosts: session => ipcRenderer.invoke(ssh.hosts, session),
    installDocker: (session, options) => ipcRenderer.invoke(ssh.installDocker, session, options),
    connectExisting: (session, input) => ipcRenderer.invoke(ssh.connectExisting, session, input),
    startExisting: (session, input) => ipcRenderer.invoke(ssh.startExisting, session, input),
    install: (session, input) => ipcRenderer.invoke(ssh.install, session, input),
    cancel: run => ipcRenderer.invoke(ssh.cancel, run),
    updateResources: (session, input) => ipcRenderer.invoke(ssh.updateResources, session, input),
    onEvent: listener => {
      const forward = (_event: unknown, event: RemoteInstallEvent) => listener(event);
      ipcRenderer.on(ssh.event, forward);
      return () => { ipcRenderer.removeListener(ssh.event, forward); };
    },
    close: session => ipcRenderer.invoke(ssh.close, session),
  };
  const client: Pick<ClientAppBridge, 'windowChrome' | 'setThemeSource' | 'workstations' | 'remoteInstall'> = {
    ...(chrome && { windowChrome: chrome }),
    setThemeSource: themeSourceSetter(ipcRenderer),
    workstations,
    remoteInstall,
  };
  contextBridge.exposeInMainWorld('polyforgeClient', client);
}

if (process.isMainFrame && isLocalWorkstationEntry(location.href)) {
  const local: LocalWorkstationBridge = {
    // Resolves when the update ends on this page; a page that the update reloads or replaces learns the outcome
    // from onUpdateResult instead.
    update: (): Promise<void> => ipcRenderer.invoke(UPDATE_LOCAL_WORKSTATION),
    ...exposedLocalUpdates(ipcRenderer),
    revealWorkspace: name => ipcRenderer.invoke(REVEAL_LOCAL_WORKSPACE, name),
    exportData: () => ipcRenderer.invoke(EXPORT_LOCAL_DATA),
    onExportProgress: listener => {
      const forward = (_event: unknown, phase: LocalExportPhase) => {
        if (LOCAL_EXPORT_PHASES.includes(phase)) listener(phase);
      };
      ipcRenderer.on(LOCAL_EXPORT_PROGRESS, forward);
      return () => { ipcRenderer.removeListener(LOCAL_EXPORT_PROGRESS, forward); };
    },
    revealExport: file => ipcRenderer.invoke(REVEAL_LOCAL_EXPORT, file),
    resources: () => ipcRenderer.invoke(LOCAL_RESOURCES),
    setResources: limits => ipcRenderer.invoke(SET_LOCAL_RESOURCES, limits),
    restartLocal: () => ipcRenderer.invoke(RESTART_LOCAL),
  };
  contextBridge.exposeInMainWorld('polyforgeLocalWorkstation', local);
}
