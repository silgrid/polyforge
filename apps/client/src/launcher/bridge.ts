import type { ClientWorkstation, WorkstationId, WorkstationResult } from '../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export const NATIVE_SETUP = {
  identity: 'launcher:native-identity', connect: 'launcher:native-connect',
  action: 'launcher:native-action', close: 'launcher:native-close', installOrdinary: 'launcher:native-install-ordinary',
} as const;

export const START_LOCAL = 'launcher:start-local';
export const LOCAL_AVAILABILITY = 'launcher:local-availability';
export const CANCEL = 'launcher:cancel';
export const STATUS = 'launcher:status';
/** The saved hosts (invoke) and, main → launcher, each change of the list or a status. */
export const WORKSTATIONS = 'launcher:workstations';
export const WORKSTATIONS_CHANGED = 'launcher:workstations-changed';
export const OPEN_WORKSTATION = 'launcher:open-workstation';
export const ADD_WORKSTATION = 'launcher:add-workstation';
/**
 * Whether the app shows dark colours (nativeTheme.shouldUseDarkColors, the source of the window background): read
 * synchronously at page load, then sent on each change. prefers-color-scheme does not follow nativeTheme on Linux.
 */
export const THEME = 'launcher:theme';
export const LOCAL_STARTING = '正在启动本机，首次启动可能需要几分钟…';
export const LOCAL_LAUNCHER_SEARCH = '?view=local';
/**
 * The quit's box (main/app-quit.ts): the launcher's page at QUIT_LAUNCHER_SEARCH shows only it. QUIT_STATUS, main →
 * page, each state; FORCE_QUIT, page → main, its 「强制退出」 (taken only while offered). Electron IPC of the Mac app's
 * own launcher page: no host page and no step agent reaches it.
 */
export const QUIT_LAUNCHER_SEARCH = '?view=quit';
export const QUIT_STATUS = 'launcher:quit-status';
export const FORCE_QUIT = 'launcher:force-quit';
/**
 * The box's state: this Mac's host stopping (`seconds` waited; 'slow' past the patience, 「强制退出」 offered) or a
 * stop that failed (`reason`, 「强制退出」). `remote`: a remote host's page was open (it only disconnected).
 */
export type QuitView = { phase: 'stopping' | 'slow'; seconds: number; remote: boolean } | { phase: 'failed'; reason: string; remote: boolean };
/**
 * A local start's steps, in order: the Kiri runtime (install or verify, then wake its VM), the host image (the stored
 * one, or the channel's downloaded and checked: the first start, MACSPLIT), the container (load the image when Kiri
 * lacks it, run it and wait for the service) and the interface (sign in and load the page). The main process sends each
 * with LOCAL_STARTING; the image step also its download's progress line.
 */
export const LOCAL_START_STEPS = ['runtime', 'image', 'container', 'interface'] as const;
export type LocalStartStep = (typeof LOCAL_START_STEPS)[number];

/** A local start's outcome: `error` says why it did not start ('' when it needs no words: shown already, or cancelled). */
export type ConnectResult = { error?: string };
/** A row of the launcher's host list: this Mac's host (if bundled) first, then the saved remote hosts. */
export type LauncherWorkstation = Omit<ClientWorkstation, 'current' | 'install'>;
export type Launcher = {
  nativeSetup: NativeSetupSsh & Pick<NativeRemoteBridge, 'action'>;
  startLocal: () => Promise<ConnectResult>;
  localAvailability: () => Promise<string | null>;
  cancel: () => Promise<void>;
  /** The saved hosts; their statuses update in the background and arrive through onWorkstations. */
  workstations: () => Promise<LauncherWorkstation[]>;
  onWorkstations: (listener: (rows: LauncherWorkstation[]) => void) => void;
  /** Shows a host: a kept page at once, a remote one after signing in with its saved key, 'local' by starting it. */
  openWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  /** 「连接已有主机」: checks the address and key by signing in, saves the host, then opens it. */
  addWorkstation: (input: { name: string; origin: string; key: string }) => Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** `step` comes only with LOCAL_STARTING, once the local start reaches it; `detail`, the image download's progress. */
  onStatus: (listener: (message: string, busy: boolean, step?: LocalStartStep, detail?: string) => void) => void;
  /** The quit view's state (QUIT_STATUS) and its 「强制退出」 (FORCE_QUIT). */
  onQuit: (listener: (view: QuitView) => void) => void;
  forceQuit: () => Promise<void>;
  /** The theme when the page loaded; onTheme reports each later change. */
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
