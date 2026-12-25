// window.polyforgeClient as every host page sees it; local-workstation.ts exposes it. A host page may run an older
// Bundle than this app, so a member stays while a supported host's page still calls it (test/host-page-bridge.test.ts
// pins them). The sandboxed preload bundles this module: keep it free of Electron runtime imports.
import type { IpcRenderer } from 'electron';
import type { AihubUpgradeJob } from '../shared/aihub-upgrade.ts';
import { CLIENT_APP_UPDATE, CLIENT_MOBILE_ACCESS, CLIENT_REMOTE_INSTALL, CLIENT_SETTINGS, CLIENT_UPDATE_CHANNEL, CLIENT_WORKSTATIONS } from '../shared/client-app-bridge.ts';
import type { MobileAccessBridge } from '@polyforge/ui/kit/browser';
import type {
  ClientAppBridge, ClientAppUpdate, ClientUpdateChannel, ClientWorkstation, ClientWorkstations, RemoteInstall,
} from '../shared/client-app-bridge.ts';
import { exposedWindowChrome, themeSourceSetter } from '../main/window-chrome.ts';
import { LINUX_SANDBOX_IPC } from '../shared/linux-sandbox.ts';
import { NATIVE_REMOTE_IPC } from '../shared/native-remote-bridge.ts';
import type { NativeRemoteProgress } from '../shared/native-remote.ts';

export function hostPageBridge(platform: string, ipc: IpcRenderer): ClientAppBridge {
  // The same rule the main process used for the window's title bar; absent (no key) off macOS.
  const chrome = exposedWindowChrome(platform, ipc);
  // Switching between and adding hosts. The main process checks each call's page and arguments again; a failure
  // comes back as a value. Client updates live in the app menu (「检查更新…」), not here.
  const channel = CLIENT_WORKSTATIONS;
  const workstations: ClientWorkstations = {
    list: () => ipc.invoke(channel.list),
    refresh: () => ipc.invoke(channel.refresh),
    reportConnection: down => { ipc.send(channel.reportConnection, down); },
    onChange: listener => {
      const forward = (_event: unknown, rows: ClientWorkstation[]) => listener(rows);
      ipc.on(channel.changed, forward);
      return () => { ipc.removeListener(channel.changed, forward); };
    },
    generateKey: () => ipc.invoke(channel.generateKey),
    test: input => ipc.invoke(channel.test, input),
    add: draft => ipc.invoke(channel.add, draft),
    open: id => ipc.invoke(channel.open, id),
    localAction: action => ipc.invoke(channel.localAction, action),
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
    onCheckProgress: listener => {
      const forward = (_event: unknown, event: NativeRemoteProgress) => listener(event);
      ipc.on(NATIVE_REMOTE_IPC.checkProgress, forward);
      return () => { ipc.removeListener(NATIVE_REMOTE_IPC.checkProgress, forward); };
    },
    close: session => ipc.invoke(ssh.close, session),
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
  const mobile = CLIENT_MOBILE_ACCESS;
  const mobileAccess: MobileAccessBridge = {
    state: () => ipc.invoke(mobile.state),
    setEnabled: enabled => ipc.invoke(mobile.setEnabled, enabled),
    login: hostname => ipc.invoke(mobile.login, hostname),
  };
  return {
    ...(chrome && { windowChrome: chrome }),
    ...(platform === 'linux' && { linuxSandbox: () => ipc.invoke(LINUX_SANDBOX_IPC) }),
    ...(platform === 'darwin' && { mobileAccess }),
    setThemeSource: themeSourceSetter(ipc),
    workstations,
    remoteInstall,
    nativeRemote: {
      available: () => ipc.invoke(NATIVE_REMOTE_IPC.available),
      action: (session, action) => ipc.invoke(NATIVE_REMOTE_IPC.action, session, action),
      check: (hostId, input) => ipc.invoke(NATIVE_REMOTE_IPC.check, hostId, input),
      update: action => ipc.invoke(NATIVE_REMOTE_IPC.update, action),
      onUpdateChange: listener => {
        const forward = () => listener();
        ipc.on(NATIVE_REMOTE_IPC.updateChanged, forward);
        return () => { ipc.removeListener(NATIVE_REMOTE_IPC.updateChanged, forward); };
      },
      onCheckProgress: listener => {
        const forward = (_event: unknown, event: NativeRemoteProgress) => listener(event);
        ipc.on(NATIVE_REMOTE_IPC.checkProgress, forward);
        return () => { ipc.removeListener(NATIVE_REMOTE_IPC.checkProgress, forward); };
      },
    },
    onSettingsRequest,
    appUpdate,
    updateChannel,
  };
}
