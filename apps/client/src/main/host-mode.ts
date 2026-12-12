// The Mac app's login item: macOS's own, never kept here. Loads without Electron, for the unit tests.
/** What macOS says of the app's login item (Electron's app.getLoginItemSettings); undefined off the Mac. */
export type LoginItem = { openAtLogin: boolean; wasOpenedAtLogin?: boolean; status?: string } | undefined;

/** The part of Electron's app the login item needs: both calls exist on macOS (and Windows) only. */
export type LoginItemApp = {
  getLoginItemSettings?(): { openAtLogin: boolean; wasOpenedAtLogin?: boolean; status?: string };
  setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
};

/** The app's login item on the Mac (an SMAppService main app item since macOS 13); undefined elsewhere or unreadable. */
export function readLoginItem(app: LoginItemApp, platform: string = process.platform): LoginItem {
  if (platform !== 'darwin' || typeof app.getLoginItemSettings !== 'function') return undefined;
  try { return app.getLoginItemSettings(); }
  catch { return undefined; }
}

/** Adds or removes the app's login item on the Mac; elsewhere nothing opens at login. */
export function writeLoginItem(app: LoginItemApp, openAtLogin: boolean, platform: string = process.platform): void {
  if (platform !== 'darwin' || typeof app.setLoginItemSettings !== 'function') return;
  app.setLoginItemSettings({ openAtLogin });
}
