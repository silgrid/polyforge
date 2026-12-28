export const LOCAL_ORIGIN = 'http://127.0.0.1:30143';

export type AppUpdateCheck =
  | { status: 'latest'; current: string }
  | { status: 'offered'; current: string; version: string }
  | { status: 'failed' }
  | { status: 'busy' } | { status: 'unavailable' };
