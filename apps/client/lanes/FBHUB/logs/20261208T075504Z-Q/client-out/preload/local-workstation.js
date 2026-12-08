"use strict";
const electron = require("electron");
const CLIENT_APP_UPDATE = {
  state: "client-app-update:state",
  check: "client-app-update:check",
  changed: "client-app-update:changed"
};
const CLIENT_WORKSTATIONS = {
  list: "client-workstations:list",
  refresh: "client-workstations:refresh",
  changed: "client-workstations:changed",
  generateKey: "client-workstations:generate-key",
  test: "client-workstations:test",
  add: "client-workstations:add",
  open: "client-workstations:open",
  update: "client-workstations:update",
  remove: "client-workstations:remove",
  removeCurrent: "client-workstations:remove-current",
  signInAgain: "client-workstations:sign-in-again",
  installerSource: "client-workstations:installer-source",
  abort: "client-workstations:abort"
};
const CLIENT_HOST_UPDATE = {
  ready: "client-host-update:ready",
  request: "client-host-update:request"
};
const CLIENT_SETTINGS = {
  ready: "client-settings:ready",
  request: "client-settings:request"
};
const CLIENT_REMOTE_INSTALL = {
  identity: "client-remote-install:identity",
  targets: "client-remote-install:targets",
  connect: "client-remote-install:connect",
  precheck: "client-remote-install:precheck",
  hosts: "client-remote-install:hosts",
  installDocker: "client-remote-install:install-docker",
  connectExisting: "client-remote-install:connect-existing",
  startExisting: "client-remote-install:start-existing",
  install: "client-remote-install:install",
  cancel: "client-remote-install:cancel",
  updateResources: "client-remote-install:update-resources",
  startImageUpgrade: "client-remote-install:start-image-upgrade",
  imageUpgradeJob: "client-remote-install:image-upgrade-job",
  dismissImageUpgrade: "client-remote-install:dismiss-image-upgrade",
  fetchHostCa: "client-remote-install:fetch-host-ca",
  aihubTargets: "client-remote-install:aihub-targets",
  saveAihubTarget: "client-remote-install:save-aihub-target",
  forgetAihubTarget: "client-remote-install:forget-aihub-target",
  checkAihubUpgrade: "client-remote-install:check-aihub-upgrade",
  startAihubUpgrade: "client-remote-install:start-aihub-upgrade",
  aihubUpgradeJob: "client-remote-install:aihub-upgrade-job",
  dismissAihubUpgrade: "client-remote-install:dismiss-aihub-upgrade",
  /** Main → page: RemoteInstallEvent, to the page that started the run only. */
  event: "client-remote-install:event",
  /** Main → every host page that used this bridge: (host, ImageUpgradeJob | null) on each change of a job. */
  imageUpgradeEvent: "client-remote-install:image-upgrade",
  /** Main → every host page that used this bridge: (AIHub address, AihubUpgradeJob | null) on each change of a job. */
  aihubUpgradeEvent: "client-remote-install:aihub-upgrade",
  close: "client-remote-install:close"
};
const CLIENT_MIGRATION = {
  relay: "client-migration:relay",
  connectSaved: "client-migration:connect-saved",
  removeKey: "client-migration:remove-key",
  saveKit: "client-migration:save-kit",
  localEngines: "client-migration:local-engines",
  localContainers: "client-migration:local-containers",
  localPackages: "client-migration:local-packages",
  pumpLocal: "client-migration:pump-local",
  cancelLocal: "client-migration:cancel-local",
  installKit: "client-migration:install-kit"
};
const LOCAL_ORIGIN = "http://127.0.0.1:30143";
const UPDATE_LOCAL_WORKSTATION = "local-workstation:update";
function isLocalWorkstationEntry(address) {
  return address.split(/[?#]/, 1)[0] === `${LOCAL_ORIGIN}/app/`;
}
const REVEAL_LOCAL_WORKSPACE = "local-workstation:reveal-workspace";
const EXPORT_LOCAL_DATA = "local-workstation:export-data";
const LOCAL_EXPORT_PROGRESS = "local-workstation:export-progress";
const REVEAL_LOCAL_EXPORT = "local-workstation:reveal-export";
const LOCAL_EXPORT_PHASES = ["preparing", "pausing", "copying", "resuming", "done"];
const LOCAL_RESOURCES = "local-workstation:resources";
const SET_LOCAL_RESOURCES = "local-workstation:set-resources";
const RESTART_LOCAL = "local-workstation:restart";
const LOCAL_HOST_KEY = "local-workstation:host-key";
const COPY_LOCAL_HOST_KEY = "local-workstation:copy-host-key";
const CHECK_APP_UPDATE = "local-workstation:check-app-update";
const UPGRADE_LOCAL_IMAGE = "local-workstation:upgrade-image";
const LOCAL_HOST_MODE = "local-workstation:host-mode";
const SET_LOCAL_HOST_MODE = "local-workstation:set-host-mode";
const LOCAL_UPDATE_PHASE = "local-workstation:update-phase";
const LOCAL_UPDATE_RESULT = "local-workstation:update-result";
const LOCAL_UPDATE_PENDING = "local-workstation:update-pending";
function exposedLocalUpdates(ipc, defer = queueMicrotask) {
  const listeners = /* @__PURE__ */ new Set();
  let pending = ipc.sendSync(LOCAL_UPDATE_PENDING) ?? void 0;
  const flush = () => {
    if (!pending || !listeners.size) return;
    const result = pending;
    pending = void 0;
    for (const listener of [...listeners]) listener(result);
  };
  ipc.on(LOCAL_UPDATE_RESULT, (_event, result) => {
    pending = result;
    flush();
  });
  return {
    onUpdatePhase: (listener) => {
      const forward = (_event, phase) => listener(phase);
      ipc.on(LOCAL_UPDATE_PHASE, forward);
      return () => {
        ipc.removeListener(LOCAL_UPDATE_PHASE, forward);
      };
    },
    onUpdateResult: (listener) => {
      listeners.add(listener);
      defer(flush);
      return () => {
        listeners.delete(listener);
      };
    }
  };
}
const BUTTON = { width: 14, gap: 6 };
const TRAFFIC_LIGHT_POSITION = { x: 12 };
const WINDOW_THEME_SOURCE = "window-chrome:theme-source";
const WINDOW_FULL_SCREEN = "window-chrome:full-screen";
const WINDOW_FULL_SCREEN_CHANGED = "window-chrome:full-screen-changed";
function isThemeSource(value) {
  return value === "system" || value === "light" || value === "dark";
}
function isWindowCanvas(value) {
  return typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
}
function windowChrome(platform) {
  if (platform !== "darwin") return void 0;
  const width = 2 * TRAFFIC_LIGHT_POSITION.x + 3 * BUTTON.width + 2 * BUTTON.gap;
  return { titleBar: "inset", trafficLights: { width } };
}
function exposedWindowChrome(platform, ipc) {
  const chrome = windowChrome(platform);
  if (!chrome) return void 0;
  return {
    ...chrome,
    fullScreen: ipc.sendSync(WINDOW_FULL_SCREEN) === true,
    onFullScreenChange: (listener) => {
      const forward = (_event, fullScreen) => listener(fullScreen === true);
      ipc.on(WINDOW_FULL_SCREEN_CHANGED, forward);
      return () => {
        ipc.removeListener(WINDOW_FULL_SCREEN_CHANGED, forward);
      };
    }
  };
}
function themeSourceSetter(ipc) {
  return (theme, canvas) => {
    if (!isThemeSource(theme)) throw new TypeError("setThemeSource accepts only 'system', 'light' or 'dark'.");
    ipc.send(WINDOW_THEME_SOURCE, theme, isWindowCanvas(canvas) ? canvas : void 0);
  };
}
if (process.isMainFrame) {
  const chrome = exposedWindowChrome(process.platform, electron.ipcRenderer);
  const channel = CLIENT_WORKSTATIONS;
  const workstations = {
    list: () => electron.ipcRenderer.invoke(channel.list),
    refresh: () => electron.ipcRenderer.invoke(channel.refresh),
    onChange: (listener) => {
      const forward = (_event, rows) => listener(rows);
      electron.ipcRenderer.on(channel.changed, forward);
      return () => {
        electron.ipcRenderer.removeListener(channel.changed, forward);
      };
    },
    generateKey: () => electron.ipcRenderer.invoke(channel.generateKey),
    test: (input) => electron.ipcRenderer.invoke(channel.test, input),
    add: (draft) => electron.ipcRenderer.invoke(channel.add, draft),
    open: (id) => electron.ipcRenderer.invoke(channel.open, id),
    update: (id, change, options) => electron.ipcRenderer.invoke(channel.update, id, change, options),
    remove: (id) => electron.ipcRenderer.invoke(channel.remove, id),
    removeCurrent: (id) => electron.ipcRenderer.invoke(channel.removeCurrent, id),
    signInAgain: (options) => electron.ipcRenderer.invoke(channel.signInAgain, options),
    installerSource: () => electron.ipcRenderer.invoke(channel.installerSource),
    abort: (attempt) => electron.ipcRenderer.invoke(channel.abort, attempt)
  };
  const ssh = CLIENT_REMOTE_INSTALL;
  const remoteInstall = {
    identity: () => electron.ipcRenderer.invoke(ssh.identity),
    targets: () => electron.ipcRenderer.invoke(ssh.targets),
    connect: (input) => electron.ipcRenderer.invoke(ssh.connect, input),
    precheck: (session, plan) => electron.ipcRenderer.invoke(ssh.precheck, session, plan),
    hosts: (session) => electron.ipcRenderer.invoke(ssh.hosts, session),
    installDocker: (session, options) => electron.ipcRenderer.invoke(ssh.installDocker, session, options),
    connectExisting: (session, input) => electron.ipcRenderer.invoke(ssh.connectExisting, session, input),
    startExisting: (session, input) => electron.ipcRenderer.invoke(ssh.startExisting, session, input),
    install: (session, input) => electron.ipcRenderer.invoke(ssh.install, session, input),
    cancel: (run) => electron.ipcRenderer.invoke(ssh.cancel, run),
    updateResources: (session, input) => electron.ipcRenderer.invoke(ssh.updateResources, session, input),
    startImageUpgrade: (host) => electron.ipcRenderer.invoke(ssh.startImageUpgrade, host),
    imageUpgradeJob: (host) => electron.ipcRenderer.invoke(ssh.imageUpgradeJob, host),
    dismissImageUpgrade: (host) => electron.ipcRenderer.invoke(ssh.dismissImageUpgrade, host),
    fetchHostCa: (host) => electron.ipcRenderer.invoke(ssh.fetchHostCa, host),
    aihubTargets: () => electron.ipcRenderer.invoke(ssh.aihubTargets),
    saveAihubTarget: (session, aihub) => electron.ipcRenderer.invoke(ssh.saveAihubTarget, session, aihub),
    forgetAihubTarget: (aihub) => electron.ipcRenderer.invoke(ssh.forgetAihubTarget, aihub),
    checkAihubUpgrade: (aihub) => electron.ipcRenderer.invoke(ssh.checkAihubUpgrade, aihub),
    startAihubUpgrade: (aihub, input) => electron.ipcRenderer.invoke(ssh.startAihubUpgrade, aihub, input),
    aihubUpgradeJob: (aihub) => electron.ipcRenderer.invoke(ssh.aihubUpgradeJob, aihub),
    dismissAihubUpgrade: (aihub) => electron.ipcRenderer.invoke(ssh.dismissAihubUpgrade, aihub),
    onAihubUpgrade: (listener) => {
      const forward = (_event, aihub, job) => listener(aihub, job);
      electron.ipcRenderer.on(ssh.aihubUpgradeEvent, forward);
      return () => {
        electron.ipcRenderer.removeListener(ssh.aihubUpgradeEvent, forward);
      };
    },
    onImageUpgrade: (listener) => {
      const forward = (_event, host, job) => listener(host, job);
      electron.ipcRenderer.on(ssh.imageUpgradeEvent, forward);
      return () => {
        electron.ipcRenderer.removeListener(ssh.imageUpgradeEvent, forward);
      };
    },
    onEvent: (listener) => {
      const forward = (_event, event) => listener(event);
      electron.ipcRenderer.on(ssh.event, forward);
      return () => {
        electron.ipcRenderer.removeListener(ssh.event, forward);
      };
    },
    close: (session) => electron.ipcRenderer.invoke(ssh.close, session)
  };
  const updateListeners = /* @__PURE__ */ new Set();
  electron.ipcRenderer.on(CLIENT_HOST_UPDATE.request, () => {
    for (const listener of [...updateListeners]) listener();
  });
  const onHostUpdateRequest = (listener) => {
    const entry = () => listener();
    updateListeners.add(entry);
    if (updateListeners.size === 1) electron.ipcRenderer.send(CLIENT_HOST_UPDATE.ready, true);
    return () => {
      if (!updateListeners.delete(entry)) return;
      if (!updateListeners.size) electron.ipcRenderer.send(CLIENT_HOST_UPDATE.ready, false);
    };
  };
  const settingsListeners = /* @__PURE__ */ new Set();
  electron.ipcRenderer.on(CLIENT_SETTINGS.request, () => {
    for (const listener of [...settingsListeners]) listener();
  });
  const onSettingsRequest = (listener) => {
    const entry = () => listener();
    settingsListeners.add(entry);
    if (settingsListeners.size === 1) electron.ipcRenderer.send(CLIENT_SETTINGS.ready, true);
    return () => {
      if (!settingsListeners.delete(entry)) return;
      if (!settingsListeners.size) electron.ipcRenderer.send(CLIENT_SETTINGS.ready, false);
    };
  };
  const migrationChannel = CLIENT_MIGRATION;
  const migration = {
    relay: (host, request) => electron.ipcRenderer.invoke(migrationChannel.relay, host, request),
    connectSaved: (input) => electron.ipcRenderer.invoke(migrationChannel.connectSaved, input),
    removeKey: (input) => electron.ipcRenderer.invoke(migrationChannel.removeKey, input),
    saveKit: (host) => electron.ipcRenderer.invoke(migrationChannel.saveKit, host),
    localEngines: () => electron.ipcRenderer.invoke(migrationChannel.localEngines),
    localContainers: (engine) => electron.ipcRenderer.invoke(migrationChannel.localContainers, engine),
    localPackages: (input) => electron.ipcRenderer.invoke(migrationChannel.localPackages, input),
    pumpLocal: (input) => electron.ipcRenderer.invoke(migrationChannel.pumpLocal, input),
    cancelLocal: (jobId) => electron.ipcRenderer.invoke(migrationChannel.cancelLocal, jobId),
    installKit: (input) => electron.ipcRenderer.invoke(migrationChannel.installKit, input)
  };
  const appUpdate = {
    state: () => electron.ipcRenderer.invoke(CLIENT_APP_UPDATE.state),
    onChange: (listener) => {
      const forward = (_event, version) => listener(version);
      electron.ipcRenderer.on(CLIENT_APP_UPDATE.changed, forward);
      return () => {
        electron.ipcRenderer.removeListener(CLIENT_APP_UPDATE.changed, forward);
      };
    },
    check: () => electron.ipcRenderer.invoke(CLIENT_APP_UPDATE.check)
  };
  const client = {
    ...chrome && { windowChrome: chrome },
    setThemeSource: themeSourceSetter(electron.ipcRenderer),
    workstations,
    remoteInstall,
    onHostUpdateRequest,
    onSettingsRequest,
    appUpdate,
    migration
  };
  electron.contextBridge.exposeInMainWorld("polyforgeClient", client);
}
if (process.isMainFrame && isLocalWorkstationEntry(location.href)) {
  const local = {
    // Resolves when the update ends on this page; a page that the update reloads or replaces learns the outcome
    // from onUpdateResult instead.
    update: () => electron.ipcRenderer.invoke(UPDATE_LOCAL_WORKSTATION),
    ...exposedLocalUpdates(electron.ipcRenderer),
    revealWorkspace: (name) => electron.ipcRenderer.invoke(REVEAL_LOCAL_WORKSPACE, name),
    exportData: () => electron.ipcRenderer.invoke(EXPORT_LOCAL_DATA),
    onExportProgress: (listener) => {
      const forward = (_event, phase) => {
        if (LOCAL_EXPORT_PHASES.includes(phase)) listener(phase);
      };
      electron.ipcRenderer.on(LOCAL_EXPORT_PROGRESS, forward);
      return () => {
        electron.ipcRenderer.removeListener(LOCAL_EXPORT_PROGRESS, forward);
      };
    },
    revealExport: (file) => electron.ipcRenderer.invoke(REVEAL_LOCAL_EXPORT, file),
    resources: () => electron.ipcRenderer.invoke(LOCAL_RESOURCES),
    setResources: (limits) => electron.ipcRenderer.invoke(SET_LOCAL_RESOURCES, limits),
    restartLocal: () => electron.ipcRenderer.invoke(RESTART_LOCAL),
    hostMode: () => electron.ipcRenderer.invoke(LOCAL_HOST_MODE),
    setHostMode: (change) => electron.ipcRenderer.invoke(SET_LOCAL_HOST_MODE, change),
    restartForMode: () => electron.ipcRenderer.invoke(RESTART_LOCAL, "mode"),
    hostKey: () => electron.ipcRenderer.invoke(LOCAL_HOST_KEY),
    copyHostKey: () => electron.ipcRenderer.invoke(COPY_LOCAL_HOST_KEY),
    checkAppUpdate: () => electron.ipcRenderer.invoke(CHECK_APP_UPDATE),
    upgradeImage: () => electron.ipcRenderer.invoke(UPGRADE_LOCAL_IMAGE)
  };
  electron.contextBridge.exposeInMainWorld("polyforgeLocalWorkstation", local);
}
