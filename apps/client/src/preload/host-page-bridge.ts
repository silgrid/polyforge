// window.polyforgeClient as every host page sees it; local-workstation.ts exposes it. A host page may run an older
// Bundle than this app, so a member stays while a supported host's page still calls it (test/host-page-bridge.test.ts
// pins them). The sandboxed preload bundles this module: keep it free of Electron runtime imports.
import type { IpcRenderer } from 'electron';
import type { AihubUpgradeJob } from '../shared/aihub-upgrade.ts';
import { CLIENT_APP_UPDATE, CLIENT_HOST_UPDATE, CLIENT_REMOTE_INSTALL, CLIENT_SETTINGS, CLIENT_UPDATE_CHANNEL, CLIENT_WORKSTATIONS } from '../shared/client-app-bridge.ts';
import type {
  ClientAppBridge, ClientAppUpdate, ClientUpdateChannel, ClientWorkstation, ClientWorkstations, RemoteInstall,
} from '../shared/client-app-bridge.ts';
import { exposedWindowChrome, themeSourceSetter } from '../main/window-chrome.ts';
import { LINUX_SANDBOX_IPC } from '../shared/linux-sandbox.ts';
import { NATIVE_REMOTE_IPC } from '../shared/native-remote-bridge.ts';

export function hostPageBridge(platform: string, ipc: IpcRenderer): ClientAppBridge {
  // The same rule the main process used for the window's title bar; absent (no key) off macOS.
  const chrome = exposedWindowChrome(platform, ipc);
  // Switching between and adding hosts. The main process checks each call's page and arguments again; a failure
  // comes back as a value. Client updates live in the app menu (「检查更新…」), not here.
  const channel = CLIENT_WORKSTATIONS;
  const workstations: ClientWorkstations = {
    list: () => ipc.invoke(channel.list),
    refresh: () => ipc.invoke(channel.refresh),
    onChange: listener => {
      const forward = (_event: unknown, rows: ClientWorkstation[]) => listener(rows);
      ipc.on(channel.changed, forward);
      return () => { ipc.removeListener(channel.changed, forward); };
    },
    generateKey: () => ipc.invoke(channel.generateKey),
    test: input => ipc.invoke(channel.test, input),
    add: draft => ipc.invoke(channel.add, draft),
    open: id => ipc.invoke(channel.open, id),
    update: (id, change, options) => ipc.invoke(channel.update, id, change, options),
    remove: id => ipc.invoke(channel.remove, id),
    signInAgain: options => ipc.invoke(channel.signInAgain, options),
    abort: attempt => ipc.invoke(channel.abort, attempt),
  };
  // Logging in to a server over SSH: structured values only; the main process builds every remote command and answers
  // a session only to the page that started it.
  const ssh = CLIENT_REMOTE_INSTALL;
  const remoteInstall: RemoteInstall = {
    identity: () => ipc.invoke(ssh.identity),
    targets: () => ipc.invoke(ssh.targets),
    connect: input => ipc.invoke(ssh.connect, input),
    listDirectories: (host, path) => ipc.invoke(ssh.listDirectories, host, path),
    aihubTargets: () => ipc.invoke(ssh.aihubTargets),
    saveAihubTarget: (session, aihub) => ipc.invoke(ssh.saveAihubTarget, session, aihub),
    forgetAihubTarget: aihub => ipc.invoke(ssh.forgetAihubTarget, aihub),
    checkAihubUpgrade: aihub => ipc.invoke(ssh.checkAihubUpgrade, aihub),
    startAihubUpgrade: (aihub, input) => ipc.invoke(ssh.startAihubUpgrade, aihub, input),
    aihubUpgradeJob: aihub => ipc.invoke(ssh.aihubUpgradeJob, aihub),
    dismissAihubUpgrade: aihub => ipc.invoke(ssh.dismissAihubUpgrade, aihub),
    onAihubUpgrade: listener => {
      const forward = (_event: unknown, aihub: string, job: AihubUpgradeJob | null) => listener(aihub, job);
      ipc.on(ssh.aihubUpgradeEvent, forward);
      return () => { ipc.removeListener(ssh.aihubUpgradeEvent, forward); };
    },
    close: session => ipc.invoke(ssh.close, session),
  };
  // 「检查主机更新…」: the main process enables the item for this page's host while the page has a listener.
  const updateListeners = new Set<() => void>();
  ipc.on(CLIENT_HOST_UPDATE.request, () => { for (const listener of [...updateListeners]) listener(); });
  const onHostUpdateRequest: ClientAppBridge['onHostUpdateRequest'] = listener => {
    const entry = () => listener();
    updateListeners.add(entry);
    if (updateListeners.size === 1) ipc.send(CLIENT_HOST_UPDATE.ready, true);
    return () => {
      if (!updateListeners.delete(entry)) return;
      if (!updateListeners.size) ipc.send(CLIENT_HOST_UPDATE.ready, false);
    };
  };
  // 「设置…」 (⌘,): the main process sends it to this page while the page has a listener; otherwise the launcher's list.
  const settingsListeners = new Set<() => void>();
  ipc.on(CLIENT_SETTINGS.request, () => { for (const listener of [...settingsListeners]) listener(); });
  const onSettingsRequest: ClientAppBridge['onSettingsRequest'] = listener => {
    const entry = () => listener();
    settingsListeners.add(entry);
    if (settingsListeners.size === 1) ipc.send(CLIENT_SETTINGS.ready, true);
    return () => {
      if (!settingsListeners.delete(entry)) return;
      if (!settingsListeners.size) ipc.send(CLIENT_SETTINGS.ready, false);
    };
  };
  // The app's own newer release: the main process's one watch; installing is the menu's own check.
  const appUpdate: ClientAppUpdate = {
    state: () => ipc.invoke(CLIENT_APP_UPDATE.state),
    onChange: listener => {
      const forward = (_event: unknown, version: string | null) => listener(version);
      ipc.on(CLIENT_APP_UPDATE.changed, forward);
      return () => { ipc.removeListener(CLIENT_APP_UPDATE.changed, forward); };
    },
    check: () => ipc.invoke(CLIENT_APP_UPDATE.check),
  };
  const updateChannel: ClientUpdateChannel = {
    get: () => ipc.invoke(CLIENT_UPDATE_CHANNEL.get),
    set: channel => ipc.invoke(CLIENT_UPDATE_CHANNEL.set, channel),
  };
  return {
    ...(chrome && { windowChrome: chrome }),
    ...(platform === 'linux' && { linuxSandbox: () => ipc.invoke(LINUX_SANDBOX_IPC) }),
    setThemeSource: themeSourceSetter(ipc),
    workstations,
    remoteInstall,
    nativeRemote: {
      available: () => ipc.invoke(NATIVE_REMOTE_IPC.available),
      action: (session, action) => ipc.invoke(NATIVE_REMOTE_IPC.action, session, action),
      update: action => ipc.invoke(NATIVE_REMOTE_IPC.update, action),
    },
    onHostUpdateRequest,
    onSettingsRequest,
    appUpdate,
    updateChannel,
  };
}
