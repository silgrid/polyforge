import type { ClientWorkstation, SshTarget, WorkstationDraft, WorkstationId, WorkstationResult } from '../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export const NATIVE_SETUP = {
  identity: 'launcher:native-identity', connect: 'launcher:native-connect',
  action: 'launcher:native-action', close: 'launcher:native-close',
  // Same channel as shared/native-remote-bridge.ts's LAUNCHER_NATIVE_CHECK (not imported: a shared runtime module would
  // join the two preload bundles into a chunk the sandboxed preload cannot load).
  check: 'launcher:native-check',
  checkProgress: 'launcher:native-check-progress',
} as const;

export const STATUS = 'launcher:status';
/** The saved hosts (invoke) and, main → launcher, each change of the list or a status. */
export const WORKSTATIONS = 'launcher:workstations';
export const WORKSTATIONS_REFRESH = 'launcher:workstations-refresh';
export const WORKSTATIONS_CHANGED = 'launcher:workstations-changed';
export const OPEN_WORKSTATION = 'launcher:open-workstation';
export const ADD_WORKSTATION = 'launcher:add-workstation';
/** 启动页「连接已有主机」表单的测试与放弃：main 校验 fromLauncher 与 attempt 归属。 */
export const TEST_WORKSTATION = { invoke: 'launcher:test-workstation' } as const;
export const ABORT_WORKSTATION = { invoke: 'launcher:abort-workstation' } as const;
export const EDIT_WORKSTATION = { invoke: 'launcher:edit-workstation' } as const;
/**
 * This Mac's own host row, always present in the launcher's list: the row's button installs or starts it by its
 * `localPhase` — the same operations the menu bar item offers.
 */
export const LOCAL_HOST = { action: 'launcher:local-action' } as const;
/**
 * This Mac's host operation's progress (main → the launcher's page): each announce sends the operation under way
 * (or just finished), null when none — the 2 s poll of the operation itself is the push rhythm.
 */
export const LOCAL_OP = 'launcher:local-op';
/** 本机主机一次操作（安装/升级/回退/卸载）的进度：主进程每次变化推给启动窗口。 */
export type LocalOpView = {
  kind: 'install' | 'upgrade' | 'rollback' | 'uninstall';
  /** 操作开始（claim 写入）时刻，ISO 字符串；渲染端用它算「已用时间」。 */
  startedAt: string;
  /** 当前 hostop step 名（中文文案查 WORKSTATION_COPY.install.step）；终态后是最后到达的 step。 */
  step?: string;
  /** 终态；进行中为 undefined。 */
  done?: 'committed' | 'rolled-back' | 'failed';
  /** failed 时的 hostop 错误码（如 hostop-readiness-timeout）。 */
  code?: string;
  /** 主机包下载阶段（操作自己的步骤之前）：已下字节数，与服务器给出的总量。 */
  download?: { received: number; total?: number };
  /** 本次操作的目标主机版本（数据源 offer）：进度区显示「正在安装 <版本>」。 */
  version?: string;
  /** 失败时的日志摘录：就绪失败是 station 日志（一条 `pf daemon:` 行 + 尾 20 行），hostop 过早退出是其日志尾行。 */
  log?: string;
  /** host-op.json 属主已死时填充，无进行中的操作进度：`resumable` 等用户选择续跑或清理；否则安装没有完成，只能重新安装，`code` 是失败码。 */
  interrupted?: { id: string; kind: 'install' | 'upgrade' | 'rollback' | 'uninstall'; step: string; startedAt: string;
    from?: string; to?: string; resumable: boolean; code?: string };
};
/** An unreachable tailnet row's 「删除此条目」: the same removal a host page's 管理 offers. */
export const REMOVE_WORKSTATION = { invoke: 'launcher:remove-workstation' } as const;
/**
 * An offline remote row's 「管理（SSH）」: the host's saved SSH target (install-or-repair target, remote-install.ts),
 * null without one — the manage window opens unfilled.
 */
export const MANAGE_WORKSTATION = { invoke: 'launcher:manage-workstation' } as const;
/** Polyforge Dev's first-start import card: status, run and skip on the launcher's own page. */
export const IMPORT_OFFER = { status: 'launcher:import-offer', run: 'launcher:import-run', skip: 'launcher:import-skip' } as const;
export type ImportStatus = { available: boolean; source?: string; hosts?: number };
export type ImportResult = { ok: true; hosts: number; copied: string[]; notice?: string } | { ok: false; message: string };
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
  nativeSetup: NativeSetupSsh & Pick<NativeRemoteBridge, 'action' | 'check' | 'onCheckProgress'>;
  /** The saved hosts; their statuses update in the background and arrive through onWorkstations. */
  workstations: () => Promise<LauncherWorkstation[]>;
  /** Probes every saved host now and returns the refreshed rows. */
  refreshWorkstations: () => Promise<LauncherWorkstation[]>;
  onWorkstations: (listener: (rows: LauncherWorkstation[]) => void) => void;
  /** Shows a host: a kept page at once, a remote one after signing in with its saved key. */
  openWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  /** 「连接已有主机」: checks the address and key by signing in, saves the host, then opens it. */
  addWorkstation: (input: WorkstationDraft & { cert?: string; attempt?: string }) => Promise<WorkstationResult<{ id: WorkstationId }>>;
  /** A saved row's 编辑名称/地址: validates and saves the change; `cert` pins a verified self-signed certificate. */
  editWorkstation: (id: WorkstationId, change: { name?: string; origin?: string; cert?: string }) => Promise<WorkstationResult>;
  /** 「测试」: checks the address and key without saving; `cert` pins a verified self-signed certificate. */
  testWorkstation: (input: { origin: string; key?: string; cert?: string; attempt?: string }) => Promise<WorkstationResult>;
  /** Abandons this launcher's test or add `attempt` still running. */
  abortWorkstation: (attempt: string) => Promise<void>;
  /** The local row's 安装/启动/续跑/清理: the menu bar item's own operations and the interrupted record's choices. */
  localAction: (action: 'install' | 'start' | 'resume' | 'clean') => Promise<WorkstationResult>;
  /** The local row's operation progress (LOCAL_OP): the current step while it runs, its end when it has one; null = none. */
  onLocalOp: (listener: (view: LocalOpView | null) => void) => void;
  /** An unreachable tailnet row's 「删除此条目」: removes the saved host from this Mac, asking first. */
  removeWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  /** An offline remote row's 「管理（SSH）」: the host's saved SSH target to prefill the native setup dialog, null without one. */
  manageWorkstation: (id: WorkstationId) => Promise<SshTarget | null>;
  importOffer: () => Promise<ImportStatus>;
  importRun: () => Promise<ImportResult>;
  importSkip: () => Promise<void>;
  onStatus: (listener: (message: string, busy: boolean) => void) => void;
  /** The quit view's state (QUIT_STATUS) and its 「强制退出」 (FORCE_QUIT). */
  onQuit: (listener: (view: QuitView) => void) => void;
  forceQuit: () => Promise<void>;
  /** The theme when the page loaded; onTheme reports each later change. */
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
