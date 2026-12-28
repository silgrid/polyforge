import type { ClientWorkstation, SshTarget, WorkstationDraft, WorkstationId, WorkstationResult } from '../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export const NATIVE_SETUP = {
  identity: 'launcher:native-identity', connect: 'launcher:native-connect',
  action: 'launcher:native-action', close: 'launcher:native-close',
    // Must equal LAUNCHER_NATIVE_CHECK in shared/native-remote-bridge.ts; not imported: a shared runtime module would join the
    // two preload bundles into a chunk the sandboxed preload cannot load.
  check: 'launcher:native-check',
  checkProgress: 'launcher:native-check-progress',
} as const;

export const STATUS = 'launcher:status';
export const WORKSTATIONS = 'launcher:workstations';
export const WORKSTATIONS_REFRESH = 'launcher:workstations-refresh';
export const WORKSTATIONS_CHANGED = 'launcher:workstations-changed';
export const OPEN_WORKSTATION = 'launcher:open-workstation';
export const ADD_WORKSTATION = 'launcher:add-workstation';
/** main 校验 fromLauncher 与 attempt 归属。 */
export const TEST_WORKSTATION = { invoke: 'launcher:test-workstation' } as const;
export const ABORT_WORKSTATION = { invoke: 'launcher:abort-workstation' } as const;
export const EDIT_WORKSTATION = { invoke: 'launcher:edit-workstation' } as const;
export const LOCAL_HOST = { action: 'launcher:local-action' } as const;
/** Main → the launcher's page: the operation under way or just finished, null when none. */
export const LOCAL_OP = 'launcher:local-op';
/** 主进程每次变化推给启动窗口。 */
export type LocalOpView = {
  kind: 'install' | 'upgrade' | 'rollback' | 'uninstall';
    /** 操作开始（claim 写入）时刻，ISO 字符串；渲染端用它算「已用时间」。 */
  startedAt: string;
    /** 当前 hostop step 名；终态后是最后到达的 step。 */
  step?: string;
    /** 进行中为 undefined。 */
  done?: 'committed' | 'rolled-back' | 'failed';
    /** failed 时的 hostop 错误码。 */
  code?: string;
    /** 主机包下载阶段（操作自己的步骤之前）；total 由服务器给出。 */
  download?: { received: number; total?: number };
    /** 目标主机版本。 */
  version?: string;
    /** 失败时的日志摘录：就绪失败取 station 日志，hostop 过早退出取其日志尾行。 */
  log?: string;
    /** 属主已死的操作：`resumable` 等用户选择续跑或清理；否则安装没有完成，只能重新安装，`code` 是失败码。 */
  interrupted?: { id: string; kind: 'install' | 'upgrade' | 'rollback' | 'uninstall'; step: string; startedAt: string;
    from?: string; to?: string; resumable: boolean; code?: string };
};
export const REMOVE_WORKSTATION = { invoke: 'launcher:remove-workstation' } as const;
/** An offline remote row's 「管理（SSH）」: the host's saved SSH target, null without one. */
export const MANAGE_WORKSTATION = { invoke: 'launcher:manage-workstation' } as const;
/** Polyforge Dev's first-start import card. */
export const IMPORT_OFFER = { status: 'launcher:import-offer', run: 'launcher:import-run', skip: 'launcher:import-skip' } as const;
export type ImportStatus = { available: boolean; source?: string; hosts?: number };
export type ImportResult = { ok: true; hosts: number; copied: string[]; notice?: string } | { ok: false; message: string };
/** Read synchronously at page load, then sent on each change: prefers-color-scheme does not follow nativeTheme on Linux. */
export const THEME = 'launcher:theme';
/** The quit's box (main/app-quit.ts): the launcher's page at QUIT_LAUNCHER_SEARCH shows only it. The main process takes
 * FORCE_QUIT only while 「强制退出」 is offered; no host page and no step agent reaches these. */
export const QUIT_LAUNCHER_SEARCH = '?view=quit';
export const QUIT_STATUS = 'launcher:quit-status';
export const FORCE_QUIT = 'launcher:force-quit';
/** 'slow': past the patience, 「强制退出」 is offered, as after a failed stop. `remote`: a remote host's page was open (it only
 * disconnected). */
export type QuitView = { phase: 'stopping' | 'slow'; seconds: number; remote: boolean } | { phase: 'failed'; reason: string; remote: boolean };
export type LauncherWorkstation = Omit<ClientWorkstation, 'current' | 'install'>;
export type Launcher = {
  nativeSetup: NativeSetupSsh & Pick<NativeRemoteBridge, 'action' | 'check' | 'onCheckProgress'>;
    /** The statuses update in the background and arrive through onWorkstations. */
  workstations: () => Promise<LauncherWorkstation[]>;
    /** Probes every saved host now. */
  refreshWorkstations: () => Promise<LauncherWorkstation[]>;
  onWorkstations: (listener: (rows: LauncherWorkstation[]) => void) => void;
    /** A kept page at once, a remote one after signing in with its saved key. */
  openWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
    /** Checks the address and key by signing in, saves the host, then opens it. */
  addWorkstation: (input: WorkstationDraft & { cert?: string; attempt?: string }) => Promise<WorkstationResult<{ id: WorkstationId }>>;
    /** `cert` pins a verified self-signed certificate. */
  editWorkstation: (id: WorkstationId, change: { name?: string; origin?: string; cert?: string }) => Promise<WorkstationResult>;
    /** Without saving; `cert` pins a verified self-signed certificate. */
  testWorkstation: (input: { origin: string; key?: string; cert?: string; attempt?: string }) => Promise<WorkstationResult>;
  abortWorkstation: (attempt: string) => Promise<void>;
  localAction: (action: 'install' | 'start' | 'resume' | 'clean') => Promise<WorkstationResult>;
    /** null: no operation. */
  onLocalOp: (listener: (view: LocalOpView | null) => void) => void;
    /** From this Mac only, asking first. */
  removeWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
    /** null: no saved target, so the dialog opens unfilled. */
  manageWorkstation: (id: WorkstationId) => Promise<SshTarget | null>;
  importOffer: () => Promise<ImportStatus>;
  importRun: () => Promise<ImportResult>;
  importSkip: () => Promise<void>;
  onStatus: (listener: (message: string, busy: boolean) => void) => void;
  onQuit: (listener: (view: QuitView) => void) => void;
  forceQuit: () => Promise<void>;
    /** The theme when the page loaded; onTheme reports each later change. */
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
