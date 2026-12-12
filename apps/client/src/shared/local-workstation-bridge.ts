/** This Mac's own host: the loopback origin the Mac app opens its page at. */
export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';

/** The Mac app's own update check's outcome (main/app-update.ts). */
export type AppUpdateCheck =
  | { status: 'latest'; current: string }
  | { status: 'offered'; current: string; version: string }
  | { status: 'failed' }
  /** Another check runs (the menu's), or the package has no release. */
  | { status: 'busy' } | { status: 'unavailable' };
