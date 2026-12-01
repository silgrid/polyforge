import { contextBridge, ipcRenderer } from 'electron';
import type { ClientAppBridge } from '../shared/client-app-bridge.ts';
import { isLocalWorkstationEntry, UPDATE_LOCAL_WORKSTATION } from '../shared/local-workstation-bridge.ts';
import { exposedLocalUpdates } from '../main/local-update.ts';
import { exposedWindowChrome, themeSourceSetter } from '../main/window-chrome.ts';

// Loaded by every workstation window. The main process checks the sender of each request.
if (process.isMainFrame) {
  // The same rule the main process used for this window's title bar; absent (no key) off macOS.
  const chrome = exposedWindowChrome(process.platform, ipcRenderer);
  // Client updates live in the app menu (「检查更新…」); the page only gets the window chrome and the theme hook.
  const client: Pick<ClientAppBridge, 'windowChrome' | 'setThemeSource'> = {
    ...(chrome && { windowChrome: chrome }),
    setThemeSource: themeSourceSetter(ipcRenderer),
  };
  contextBridge.exposeInMainWorld('polyforgeClient', client);
}

if (process.isMainFrame && isLocalWorkstationEntry(location.href)) {
  contextBridge.exposeInMainWorld('polyforgeLocalWorkstation', {
    // Resolves when the update ends on this page; a page that the update reloads or replaces learns the outcome
    // from onUpdateResult instead.
    update: (): Promise<void> => ipcRenderer.invoke(UPDATE_LOCAL_WORKSTATION),
    ...exposedLocalUpdates(ipcRenderer),
  });
}
