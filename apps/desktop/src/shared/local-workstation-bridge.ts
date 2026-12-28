/** This Mac's own host. */
export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';

export type AppUpdateCheck =
  | { status: 'latest'; current: string }
  | { status: 'offered'; current: string; version: string }
  | { status: 'failed' }
    /** 'busy': another check runs (the menu's). 'unavailable': the package has no release. */
  | { status: 'busy' } | { status: 'unavailable' };
