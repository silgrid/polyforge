export { LOCAL_ORIGIN } from '../shared/local-workstation-bridge.ts';

export const CONNECT = 'launcher:connect';
export const START_LOCAL = 'launcher:start-local';
export const LOCAL_AVAILABILITY = 'launcher:local-availability';
export const CANCEL = 'launcher:cancel';
export const STATUS = 'launcher:status';
/**
 * Whether the app shows dark colours (nativeTheme.shouldUseDarkColors, the source of the window background): read
 * synchronously at page load, then sent on each change. prefers-color-scheme does not follow nativeTheme on Linux.
 */
export const THEME = 'launcher:theme';
export const LOCAL_STARTING = '正在启动本地工作站，首次启动可能需要几分钟…';
export const LOCAL_LAUNCHER_SEARCH = '?view=local';
/**
 * A local start's steps, in order: the Kiri runtime (install or verify, then wake its VM), the container (load the seed
 * image when Kiri lacks it, run it and wait for the service) and the interface (sign in and load the page). The main
 * process sends each with LOCAL_STARTING.
 */
export const LOCAL_START_STEPS = ['runtime', 'container', 'interface'] as const;
export type LocalStartStep = (typeof LOCAL_START_STEPS)[number];

export type ConnectResult = { origin: string } | { error: string };
export type Launcher = {
  connect: (address: string) => Promise<ConnectResult>;
  startLocal: (unused?: undefined) => Promise<ConnectResult>;
  localAvailability: () => Promise<string | null>;
  cancel: () => Promise<void>;
  /** `step` comes only with LOCAL_STARTING, once the local start reaches it. */
  onStatus: (listener: (message: string, busy: boolean, step?: LocalStartStep) => void) => void;
  /** The theme when the page loaded; onTheme reports each later change. */
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
