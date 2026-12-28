// The login item is macOS's own, never kept here. Loads without Electron, for the unit tests.
/** Undefined off the Mac. */
export type LoginItem = { openAtLogin: boolean; wasOpenedAtLogin?: boolean; status?: string } | undefined;

/** The part of Electron's app the login item needs: both calls exist on macOS and Windows only. */
export type LoginItemApp = {
  getLoginItemSettings?(): { openAtLogin: boolean; wasOpenedAtLogin?: boolean; status?: string };
  setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
};

export function readLoginItem(app: LoginItemApp, platform: string = process.platform): LoginItem {
  if (platform !== 'darwin' || typeof app.getLoginItemSettings !== 'function') return undefined;
  try { return app.getLoginItemSettings(); }
  catch { return undefined; }
}

export function writeLoginItem(app: LoginItemApp, openAtLogin: boolean, platform: string = process.platform): void {
  if (platform !== 'darwin' || typeof app.setLoginItemSettings !== 'function') return;
  app.setLoginItemSettings({ openAtLogin });
}
