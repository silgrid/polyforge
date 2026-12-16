import type { ClientWorkstation, SshTarget, WorkstationId, WorkstationResult } from '../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export const NATIVE_SETUP = {
  identity: 'launcher:native-identity', connect: 'launcher:native-connect',
  action: 'launcher:native-action', close: 'launcher:native-close',
} as const;

export const STATUS = 'launcher:status';
/** The saved hosts (invoke) and, main → launcher, each change of the list or a status. */
export const WORKSTATIONS = 'launcher:workstations';
export const WORKSTATIONS_CHANGED = 'launcher:workstations-changed';
export const OPEN_WORKSTATION = 'launcher:open-workstation';
export const ADD_WORKSTATION = 'launcher:add-workstation';
/**
 * This Mac's own host row, always present in the launcher's list: the row's button installs or starts it by its
 * `localPhase` — the same operations the menu bar item offers.
 */
export const LOCAL_HOST = { action: 'launcher:local-action' } as const;
/** An unreachable tailnet row's 「删除此条目」: the same removal a host page's 管理 offers. */
export const REMOVE_WORKSTATION = { invoke: 'launcher:remove-workstation' } as const;
/**
 * An offline remote row's 「管理（SSH）」: the host's saved SSH target (install-or-repair target, remote-install.ts),
 * null without one — the native setup dialog opens unfilled.
 */
export const MANAGE_WORKSTATION = { invoke: 'launcher:manage-workstation' } as const;
/**
 * Whether the app shows dark colours (nativeTheme.shouldUseDarkColors, the source of the window background): read
 * synchronously at page load, then sent on each change. prefers-color-scheme does not follow nativeTheme on Linux.
 */
export const THEME = 'launcher:theme';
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
/** A row of the launcher's host list: this Mac's host (when it runs) first, then the saved remote hosts. */
export type LauncherWorkstation = Omit<ClientWorkstation, 'current' | 'install'>;
export type Launcher = {
  nativeSetup: NativeSetupSsh & Pick<NativeRemoteBridge, 'action'>;
  /** The saved hosts; their statuses update in the background and arrive through onWorkstations. */
  workstations: () => Promise<LauncherWorkstation[]>;
  onWorkstations: (listener: (rows: LauncherWorkstation[]) => void) => void;
  /** Shows a host: a kept page at once, a remote one after signing in with its saved key. */
  openWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  /** 「连接已有主机」: checks the address and key by signing in, saves the host, then opens it. */
  addWorkstation: (input: { name: string; origin: string; key: string }) => Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** The local row's 安装/启动: the menu bar item's own install, or the supervisor's start of the installed host. */
  localAction: (action: 'install' | 'start') => Promise<WorkstationResult>;
  /** An unreachable tailnet row's 「删除此条目」: removes the saved host from this Mac, asking first. */
  removeWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  /** An offline remote row's 「管理（SSH）」: the host's saved SSH target to prefill the native setup dialog, null without one. */
  manageWorkstation: (id: WorkstationId) => Promise<SshTarget | null>;
  onStatus: (listener: (message: string, busy: boolean) => void) => void;
  /** The quit view's state (QUIT_STATUS) and its 「强制退出」 (FORCE_QUIT). */
  onQuit: (listener: (view: QuitView) => void) => void;
  forceQuit: () => Promise<void>;
  /** The theme when the page loaded; onTheme reports each later change. */
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
