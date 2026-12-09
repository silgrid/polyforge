import { contextBridge, ipcRenderer } from 'electron';
import { CLIENT_APP_UPDATE, CLIENT_HOST_UPDATE, CLIENT_REMOTE_INSTALL, CLIENT_SETTINGS, CLIENT_UPDATE_CHANNEL, CLIENT_WORKSTATIONS } from '../shared/client-app-bridge.ts';
import { CLIENT_MIGRATION } from '../shared/client-app-bridge.ts';
import type { ClientMigration } from '../shared/client-app-bridge.ts';
import type { AihubUpgradeJob } from '../shared/aihub-upgrade.ts';
import type {
  ClientAppBridge, ClientAppUpdate, ClientUpdateChannel, ClientWorkstation, ClientWorkstations, ImageUpgradeJob, RemoteInstall, RemoteInstallEvent, WorkstationId,
} from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { EXPORT_LOCAL_DATA, LOCAL_EXPORT_PHASES, LOCAL_EXPORT_PROGRESS, REVEAL_LOCAL_EXPORT, REVEAL_LOCAL_WORKSPACE } from '../shared/local-workstation-bridge.ts';
import { CHECK_APP_UPDATE, COPY_LOCAL_HOST_KEY, LOCAL_HOST_KEY, LOCAL_RESOURCES, RESTART_LOCAL, SET_LOCAL_RESOURCES, UPGRADE_LOCAL_IMAGE } from '../shared/local-workstation-bridge.ts';
import { LOCAL_HOST_MODE, SET_LOCAL_HOST_MODE } from '../shared/local-workstation-bridge.ts';
import type { LocalExportPhase, LocalWorkstationBridge } from '../shared/local-workstation-bridge.ts';
import { exposedLocalUpdates } from '../main/local-update.ts';
import { exposedWindowChrome, themeSourceSetter } from '../main/window-chrome.ts';

// Loaded by every host page (a view in the app's window). The main process checks the sender of each request.
if (process.isMainFrame) {
  // The same rule the main process used for the window's title bar; absent (no key) off macOS.
  const chrome = exposedWindowChrome(process.platform, ipcRenderer);
  // Switching between and adding hosts. The main process checks each call's page and arguments again; a failure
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
    removeCurrent: id => ipcRenderer.invoke(channel.removeCurrent, id),
    signInAgain: options => ipcRenderer.invoke(channel.signInAgain, options),
    installerSource: () => ipcRenderer.invoke(channel.installerSource),
    abort: attempt => ipcRenderer.invoke(channel.abort, attempt),
  };
  // Installing a remote host over SSH: structured values only; the main process builds every remote command and
  // answers a session or run only to the page that started it.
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
    startImageUpgrade: host => ipcRenderer.invoke(ssh.startImageUpgrade, host),
    imageUpgradeJob: host => ipcRenderer.invoke(ssh.imageUpgradeJob, host),
    dismissImageUpgrade: host => ipcRenderer.invoke(ssh.dismissImageUpgrade, host),
    fetchHostCa: host => ipcRenderer.invoke(ssh.fetchHostCa, host),
    aihubTargets: () => ipcRenderer.invoke(ssh.aihubTargets),
    saveAihubTarget: (session, aihub) => ipcRenderer.invoke(ssh.saveAihubTarget, session, aihub),
    forgetAihubTarget: aihub => ipcRenderer.invoke(ssh.forgetAihubTarget, aihub),
    checkAihubUpgrade: aihub => ipcRenderer.invoke(ssh.checkAihubUpgrade, aihub),
    startAihubUpgrade: (aihub, input) => ipcRenderer.invoke(ssh.startAihubUpgrade, aihub, input),
    aihubUpgradeJob: aihub => ipcRenderer.invoke(ssh.aihubUpgradeJob, aihub),
    dismissAihubUpgrade: aihub => ipcRenderer.invoke(ssh.dismissAihubUpgrade, aihub),
    onAihubUpgrade: listener => {
      const forward = (_event: unknown, aihub: string, job: AihubUpgradeJob | null) => listener(aihub, job);
      ipcRenderer.on(ssh.aihubUpgradeEvent, forward);
      return () => { ipcRenderer.removeListener(ssh.aihubUpgradeEvent, forward); };
    },
    onImageUpgrade: listener => {
      const forward = (_event: unknown, host: WorkstationId, job: ImageUpgradeJob | null) => listener(host, job);
      ipcRenderer.on(ssh.imageUpgradeEvent, forward);
      return () => { ipcRenderer.removeListener(ssh.imageUpgradeEvent, forward); };
    },
    onEvent: listener => {
      const forward = (_event: unknown, event: RemoteInstallEvent) => listener(event);
      ipcRenderer.on(ssh.event, forward);
      return () => { ipcRenderer.removeListener(ssh.event, forward); };
    },
    close: session => ipcRenderer.invoke(ssh.close, session),
  };
  // 「检查主机更新…」: the main process enables the item for this page's host while the page has a listener.
  const updateListeners = new Set<() => void>();
  ipcRenderer.on(CLIENT_HOST_UPDATE.request, () => { for (const listener of [...updateListeners]) listener(); });
  const onHostUpdateRequest: ClientAppBridge['onHostUpdateRequest'] = listener => {
    const entry = () => listener();
    updateListeners.add(entry);
    if (updateListeners.size === 1) ipcRenderer.send(CLIENT_HOST_UPDATE.ready, true);
    return () => {
      if (!updateListeners.delete(entry)) return;
      if (!updateListeners.size) ipcRenderer.send(CLIENT_HOST_UPDATE.ready, false);
    };
  };
  // 「设置…」 (⌘,): the main process sends it to this page while the page has a listener; otherwise the launcher's list.
  const settingsListeners = new Set<() => void>();
  ipcRenderer.on(CLIENT_SETTINGS.request, () => { for (const listener of [...settingsListeners]) listener(); });
  const onSettingsRequest: ClientAppBridge['onSettingsRequest'] = listener => {
    const entry = () => listener();
    settingsListeners.add(entry);
    if (settingsListeners.size === 1) ipcRenderer.send(CLIENT_SETTINGS.ready, true);
    return () => {
      if (!settingsListeners.delete(entry)) return;
      if (!settingsListeners.size) ipcRenderer.send(CLIENT_SETTINGS.ready, false);
    };
  };
  // The data migration panel: the main process forwards only B's /api/migrations routes and builds every command.
  const migrationChannel = CLIENT_MIGRATION;
  const migration: ClientMigration = {
    relay: (host, request) => ipcRenderer.invoke(migrationChannel.relay, host, request),
    connectSaved: input => ipcRenderer.invoke(migrationChannel.connectSaved, input),
    removeKey: input => ipcRenderer.invoke(migrationChannel.removeKey, input),
    saveKit: host => ipcRenderer.invoke(migrationChannel.saveKit, host),
    localEngines: () => ipcRenderer.invoke(migrationChannel.localEngines),
    localContainers: engine => ipcRenderer.invoke(migrationChannel.localContainers, engine),
    localPackages: input => ipcRenderer.invoke(migrationChannel.localPackages, input),
    pumpLocal: input => ipcRenderer.invoke(migrationChannel.pumpLocal, input),
    cancelLocal: jobId => ipcRenderer.invoke(migrationChannel.cancelLocal, jobId),
    installKit: input => ipcRenderer.invoke(migrationChannel.installKit, input),
  };
  // The app's own newer release (polyforge#313): the main process's one watch; installing is the menu's own check.
  const appUpdate: ClientAppUpdate = {
    state: () => ipcRenderer.invoke(CLIENT_APP_UPDATE.state),
    onChange: listener => {
      const forward = (_event: unknown, version: string | null) => listener(version);
      ipcRenderer.on(CLIENT_APP_UPDATE.changed, forward);
      return () => { ipcRenderer.removeListener(CLIENT_APP_UPDATE.changed, forward); };
    },
    check: () => ipcRenderer.invoke(CLIENT_APP_UPDATE.check),
  };
  const updateChannel: ClientUpdateChannel = {
    get: () => ipcRenderer.invoke(CLIENT_UPDATE_CHANNEL.get),
    set: channel => ipcRenderer.invoke(CLIENT_UPDATE_CHANNEL.set, channel),
    eligible: eligible => ipcRenderer.send(CLIENT_UPDATE_CHANNEL.eligible, eligible),
  };
  const client: ClientAppBridge = {
    ...(chrome && { windowChrome: chrome }),
    setThemeSource: themeSourceSetter(ipcRenderer),
    workstations,
    remoteInstall,
    onHostUpdateRequest,
    onSettingsRequest,
    appUpdate,
    updateChannel,
    migration,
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
    hostMode: () => ipcRenderer.invoke(LOCAL_HOST_MODE),
    setHostMode: change => ipcRenderer.invoke(SET_LOCAL_HOST_MODE, change),
    restartForMode: () => ipcRenderer.invoke(RESTART_LOCAL, 'mode'),
    hostKey: () => ipcRenderer.invoke(LOCAL_HOST_KEY),
    copyHostKey: () => ipcRenderer.invoke(COPY_LOCAL_HOST_KEY),
    checkAppUpdate: () => ipcRenderer.invoke(CHECK_APP_UPDATE),
    upgradeImage: () => ipcRenderer.invoke(UPGRADE_LOCAL_IMAGE),
  };
  contextBridge.exposeInMainWorld('polyforgeLocalWorkstation', local);
}
