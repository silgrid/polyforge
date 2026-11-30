export { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';

export const CONNECT = 'launcher:connect';
export const START_LOCAL = 'launcher:start-local';
export const LOCAL_AVAILABILITY = 'launcher:local-availability';
export const CANCEL = 'launcher:cancel';
export const STATUS = 'launcher:status';
export const LOCAL_STARTING = '正在启动本地工作站，首次启动可能需要几分钟…';
export const LOCAL_LAUNCHER_SEARCH = '?view=local';

export type ConnectResult = { origin: string } | { error: string };
export type Launcher = {
  connect: (address: string) => Promise<ConnectResult>;
  startLocal: (unused?: undefined) => Promise<ConnectResult>;
  localAvailability: () => Promise<string | null>;
  cancel: () => Promise<void>;
  onStatus: (listener: (message: string, busy: boolean) => void) => void;
};
