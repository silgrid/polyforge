/** This Mac's own host: the loopback origin the Mac app opens its page at. */
export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';

/** A host update's current step, for the page's status strip (host-update.ts, LocalUpdateStatus.tsx). */
export type LocalUpdatePhase = {
  step: 'checking' | 'downloading' | 'switching' | 'reloading';
  /** One sentence for the page, e.g. 「正在更新主机 v0.4.0，服务会短暂中断…」. */
  text: string;
};

/** The Mac app's own update check's outcome (main/app-update.ts). */
export type AppUpdateCheck =
  | { status: 'latest'; current: string }
  | { status: 'offered'; current: string; version: string }
  | { status: 'failed' }
  /** Another check runs (the menu's), or the package has no release. */
  | { status: 'busy' } | { status: 'unavailable' };
