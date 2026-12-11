import type { ReactNode } from 'react';
import type { InitResult, WorkspaceDeletePlan, WorkspaceIndex } from '@polyforge/shared';
import type { AccessPoint, BindingResult, Harness, ListFailure, PermissionChoice, PermissionPreset, ProjectCandidates, WorkspaceAdded, WorkspaceBinding,
  WorkspaceDeleted, WorkspaceDeregistered, WorkspaceMode } from '../../shared/contract.ts';
import type { HarnessSetup } from '../useHarnessSetup.ts';
import type { ThemeChoice } from '../ui/theme.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, ModelProbe, ModelProbeResult, SetModelsInput } from './connection-types.ts';
import type { UsersAccessRead } from './users-client.ts';

/**
 * A 设置 page: a row of the navigation (nav.tsx). `users` is AIHub › 用户, listed only for an AIHub admin; an opening
 * at it otherwise lands on AIHub › 连接.
 */
export type SettingsPage =
  | 'appearance' | 'preferences' | 'terminal'
  | 'workstation' | 'health' | 'github' | 'remote' | 'environment'
  | 'models'
  | 'cells' | 'projects' | 'users'
  | 'workspaces'
  | 'feedback'
  | 'debug';
/**
 * What an opening puts the focus on once it shows: `key` the selected host's or AIHub's key field, `pair` 对外访问 › 手机's
 * 添加手机, `name` and `enabled` the selected workspace's name field and 启用 switch.
 */
export type SettingsFocus = 'key' | 'pair' | 'name' | 'enabled';
/**
 * Where on its page 设置 opens (openSettings' second argument). Each is a selection the page starts on: `host` one of the
 * Mac app's hosts (on 此主机: the shown one, or another whose own page then shows there), `cell` an AIHub (连接, 项目), `project` one of its projects (项目, with `cell`), `workspace` a
 * workspace (工作空间), `harness` a Harness (Harness, its 子代理 tab too). `focus` puts the caret in that field of the selection;
 * `section` scrolls to the Section of that id (ui.tsx Section `id`; 'image' is 此主机's image row).
 */
export type SettingsTarget = {
  host?: string;
  cell?: string;
  project?: string;
  workspace?: string;
  harness?: Harness;
  focus?: SettingsFocus;
  section?: string;
};
/** A page and where on it; no page: a phone's first level, the list of pages (a desktop's first page). */
export type SettingsPlace = SettingsTarget & { page?: SettingsPage };
export type SettingsAction<T = void> = (input: T) => void | Promise<void>;
/** 使用偏好 › 入门's steps: a host to work on, a model connection, a first session. */
export type SettingsOnboardingStep = 'workstation' | 'connection' | 'session';
/** A select's choice; `disabled` lists it without letting it be picked (a preset this host cannot start). */
export type SettingsChoice = { value: string; label: string; disabled?: boolean };

export type SettingsWorkstation = {
  id: string;
  name: string;
  address: string;
  connected: boolean;
  local?: boolean;
};

export type SettingsPreferences = {
  /** `system` follows the operating system's light or dark setting. */
  theme?: ThemeChoice;
  /** Whole px (../shell-preferences.ts rangePreferences), kept as its digits as the presets were. */
  chatFontSize?: `${number}`;
  /** 界面字号: the sidebar title's whole px, kept apart for a 普通屏 and a 高清屏 (../shell-preferences.ts uiFontSizeKey). */
  uiFontSizeStandard?: `${number}`;
  uiFontSizeHighDpi?: `${number}`;
  chatContentWidth?: 'narrow' | 'moderate' | 'tiled';
  chatSendKey?: 'enter' | 'modifier';
  /** Whole px in 10 px steps (../shell-preferences.ts rangePreferences), kept as its digits as the presets were. */
  paneMinWidth?: `${number}`;
  compact?: boolean;
  /** 显示思考过程: a reply's thinking summary above its text; off, only 「思考中」 while the model thinks. */
  chatShowThinking?: boolean;
  /** The Shell panel's terminals (../shell-preferences.ts): lines each keeps, its cursor, its font and its colours. */
  terminalScrollback?: number;
  terminalCursorStyle?: 'block' | 'bar' | 'underline';
  terminalCursorBlink?: boolean;
  /** A preset font, or `custom`: terminalFontCustom's font stack. */
  terminalFont?: 'system' | 'menlo' | 'sf-mono' | 'jetbrains-mono' | 'fira-code' | 'cascadia-code' | 'custom';
  terminalFontCustom?: string;
  terminalFontSize?: number;
  /** The terminals' colours (../terminal-themes.ts): a palette, or `follow`, which takes one by the page's theme. */
  terminalTheme?: 'default' | 'follow' | 'one-dark' | 'dracula' | 'nord' | 'solarized-dark' | 'solarized-light' | 'gruvbox-dark'
    | 'tokyo-night' | 'github-light';
};

export type SettingsModel = {
  id: string;
  name: string;
  enabled?: boolean;
  contextTokens?: number;
  imageInput?: boolean;
  inputPrice?: number;
  outputPrice?: number;
  efforts?: readonly string[];
  reasoning?: boolean;
};

/** providerName: what a managed connection's provider key reads as, its name in 设置 (the host sets it). */
export type SettingsCatalogModel = Omit<SettingsModel, 'enabled'> & { provider?: string; providerName?: string };
/** Pi models.json fields of one managed model. null restores Pi's default; an empty efforts list means no reasoning. */
export type SettingsModelMetadata = Partial<{
  contextTokens: number | null; imageInput: boolean | null; efforts: readonly string[] | null;
  inputPrice: number | null; outputPrice: number | null;
}>;
export type SettingsHarnessCatalogs = Partial<Record<Harness, readonly SettingsCatalogModel[]>>;
export type SettingsPiAuthorization = { provider: string; method: 'api-key' | 'oauth' | 'unknown' };

export type SettingsModelConnection = {
  id: string;
  name: string;
  harness: Harness;
  authentication: 'third-party';
  status?: { label: string; tone?: 'blue' | 'green' | 'amber' };
  address?: string;
  lastCheck?: string;
  models?: readonly SettingsModel[];
};

export type SettingsHarnessDefaults = {
  harness: Harness;
  model?: string;
  modelOptions?: readonly SettingsChoice[];
  /** The new-session point: the host's preset table, worded for the harness, as a session's chip has it. */
  permission?: { requested: PermissionChoice; presets: readonly PermissionPreset[]; description?: string };
  effort?: string;
  effortOptions?: readonly SettingsChoice[];
  effortDescription?: string;
};

/** A model or Effort field's new value, or the new-session point (one the host gave, posted back as `{harness, access}`). */
export type SettingsHarnessChange =
  | { harness: Harness; field: 'model' | 'effort'; value: string }
  | { harness: Harness; access: AccessPoint };

export type SettingsCell = {
  id: string;
  name: string;
  description?: string;
  state?: string;
  server?: string;
  configPath?: string;
  workspaces?: readonly string[];
  machineId?: string;
  running?: number;
  pending?: number;
  limit?: number;
  effectiveLimit?: number;
  draining?: boolean;
  executionDisabled?: boolean;
  /** Why pf keeps the execution plane closed, when the host knows the reason (settings-service.ts executionDisabledReason). */
  executionDisabledReason?: 'no-workspace' | 'engine-down';
  heartbeat?: string;
  /** Go durations set in the Cell file; null inherits pf's default; undefined is unknown. */
  stepTimeout?: string | null;
  stallWindow?: string | null;
  /**
   * The default Cell only: `builtin` the host's built-in AIHub (shown as 「内置 AIHub」, its key the host's own),
   * `placeholder` pf's unset default (never shown). Absent for any other Cell, a default the owner pointed elsewhere too.
   */
  identity?: 'builtin' | 'placeholder';
};
export type SettingsCellTimeout = { id: string; key: 'step_timeout' | 'stall_window'; value: string | null; expected: string | null };
export type SettingsCellInput = { id: string; server: string; apiKey: string };
/** pf cell rotate-key's outcome (polyforge#289); the new key never comes back. */
export type SettingsRotateStatus = 'pending-drain' | 'applied' | 'unchanged' | 'saved' | 'overridden';
export type SettingsRotateResult = { status: SettingsRotateStatus; detail?: string };
/** pf cell set-server's outcome as the workstation reads it back: serving there, still draining, no change, or saved for the next start. */
export type SettingsServerStatus = 'switched' | 'pending' | 'unchanged' | 'saved';
/** The sidebar session filter kept in the client state (../session-filter.ts). */
export type SettingsSessionFilter = { hideRules: readonly string[]; showFiltered: boolean; recentDays: number };
/**
 * The host default chain, the one `[step_tiers]` row the host lists (`default`, polyforge#316); `builtin` always. Without
 * a row its candidates are empty (未配置): pf stores no empty row, so that placeholder is never written.
 */
export type SettingsTier = { id: string; name: string; candidates?: readonly string[]; builtin?: boolean };
/**
 * Why a settings area cannot be read; `station` is the workstation's failed start precondition (an outdated Mac app or
 * image).
 */
/** `engine`: the host's sentence while its pf engine does not run (its reason, and that it restarts once the configuration is fixed). */
/** A Host capacity key 设置 › 此主机 › 运行容量 edits. */
export type SettingsCapacityKey = 'max_concurrent_jobs' | 'max_concurrent_bars' | 'bar_load_threshold';
/** The Host's capacity: the CPUs and memory its defaults come from, and each key's file value (null: unset) and default. */
export type SettingsCapacity = {
  cpus: number; memoryMiB: number;
  rows: readonly { key: SettingsCapacityKey; value: number | null; default: number }[];
};
export type SettingsIssues = Partial<Record<'cells' | 'cellAdd' | 'tiers' | 'capacity' | 'version' | 'models' | 'claudeModels' | 'skill' | 'station' | 'engine', string>>;
/** A settings area pf did not answer: pf's cause on one line and what 「复制详情」 copies, as a list read's failure. */
export type SettingsFailures = Partial<Record<'cells' | 'tiers' | 'version', ListFailure>>;
type SettingsComponentVersions = { current: string; latest: string; previous?: string | null };
/**
 * The host's 开发版 and update channel (GET/POST /api/settings/host-info): the channel its checks start from and what may
 * be picked here — 开发版 only on a 开发版 host; all null and none on a host the Bundle does not run.
 */
export type SettingsHostInfo = { dev: boolean | null; channel: string | null; choices: string[] };
/** The host's Bundle against its channel (GET /api/settings/components); a host not run by the Bundle has no check. */
export type SettingsComponentsCheck = SettingsComponentVersions & {
  kind: 'bundle'; upgradable: boolean;
  /**
   * From M's stage 1: why the newest release cannot be installed in the app (`base-required`: it needs a newer base
   * image, level `requiredBase`), and the host's sentence saying how to get it (a new Mac app or the installer's --upgrade).
   */
  blocked?: string; requiredBase?: number; blockedMessage?: string;
  /** The channel `latest` is on (the host checks its channel and every steadier one). */
  channel?: string;
  /** The host's download of `latest`: going on, or installed and waiting for 「更新到 X」. */
  staged?: 'downloading' | 'ready';
  /** The state volume had no room for `latest`'s install, so the host did not download it. */
  space?: { needBytes: number; availableBytes: number };
};
export type SettingsSnapshot = Pick<SettingsViewProps, 'cells' | 'canAddCells' | 'tiers' | 'capacity' |
  'harnessDefaults' | 'harnessCatalogs' | 'piAuthorizations' | 'failures'> & {
  version?: string;
  bundleVersion?: string;
  bundlePreviousVersion?: string | null;
  canWriteTiers?: boolean;
  canWriteCapacity?: boolean;
  canWriteCells?: boolean;
  issues?: SettingsIssues;
};

/**
 * App owns data, persistence and network actions. Publish confirmed data via props.
 * SettingsView keeps navigation local (App learns each page through onNavigate); the Mac app's host list comes from its bridge (client-workstations.ts). It never receives
 * Claude credentials. The CLI panel sends the one-time input only to its login transport.
 */
export type SettingsViewProps = {
  open: boolean;
  onClose: () => void;
  /** Where the dialog opens; without it (or its page), on the first page, a phone's on its list. A new place opens the dialog again there. */
  place?: SettingsPlace;
  /** Each page the dialog goes to, to open on it next time (S17). */
  onNavigate?: (page: SettingsPage) => void;
  /** 设置 › 主机 › 调试 on a phone: App's 调试 panel, `active` while the page shows (debug/DebugPanel.tsx). */
  debugPanel?: (active: boolean) => ReactNode;
  workstation?: SettingsWorkstation;
  /** 设置 › AIHub › 内置: the quarantine entry the owner has seen (client-state's aihubQuarantineSeen). */
  aihubQuarantineSeen?: string;
  /** Records it (「知道了」, or after the owner's own restore or delete); rejects when the host did not store it. */
  onSeeAihubQuarantine?: (name: string) => Promise<void>;
  claudeLoginEnabled?: boolean;
  preferences?: SettingsPreferences;
  onChangePreferences?: SettingsAction<Partial<SettingsPreferences>>;
  /** 入门's steps App knows are done; a step missing here shows no mark. */
  onboarding?: Partial<Record<SettingsOnboardingStep, boolean>>;
  /** 入门's last step: closes 设置 and starts a session; missing while none can start. */
  onNewSession?: SettingsAction;
  connections?: readonly SettingsModelConnection[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  piAuthorizations?: readonly SettingsPiAuthorization[];
  onAddConnection?: SettingsAction<ConnectionDraft>;
  onEditConnection?: SettingsAction<ConnectionEdit>;
  /** Deletes a saved connection; the host refuses while a model of it is in use. */
  onRemoveConnection?: SettingsAction<ConnectionRef>;
  onTestConnection?: SettingsAction<ConnectionRef>;
  /** Adds and removes a Pi connection's models in one write. */
  onSetModels?: SettingsAction<SetModelsInput>;
  /** The host reads a gateway's model list; nothing is saved. Rejects with the host's reason. */
  onProbeModels?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModelMetadata?: SettingsAction<ConnectionRef & { modelId: string } & SettingsModelMetadata>;
  modelConnectionsError?: string;
  onSetModelEnabled?: SettingsAction<ConnectionRef & { modelId: string; enabled: boolean }>;
  /** Writes a Pi built-in provider's API key into Pi's native auth.json. */
  onSetProviderKey?: SettingsAction<{ provider: string; apiKey: string }>;
  harnessSetup?: HarnessSetup;
  harnessDefaults?: readonly SettingsHarnessDefaults[];
  sessionDefaultsRead?: { loading: boolean; error?: string };
  onChangeHarnessDefault?: SettingsAction<SettingsHarnessChange>;
  cells?: readonly SettingsCell[];
  canAddCells?: boolean;
  tiers?: readonly SettingsTier[];
  capacity?: SettingsCapacity;
  issues?: SettingsIssues;
  failures?: SettingsFailures;
  /** Read state of /api/settings, independent of model connections and session defaults. */
  polyforgeSettingsRead?: { loading: boolean; error?: string; status?: number };
  settingsLoading?: boolean;
  settingsError?: string;
  onRefreshSettings?: SettingsAction;
  bundleVersion?: string;
  /** The installed Bundle's previous version; null when it has none. */
  bundlePreviousVersion?: string | null;
  /** Asks the workstation's channel for its newest version (此主机's 「检查 Bundle 更新」). */
  /** `now`: the host checks its channels now instead of answering its last check. */
  checkComponents?: (signal: AbortSignal, now?: boolean) => Promise<SettingsComponentsCheck>;
  /** 「退出此浏览器」 at the end of 此主机; App gives it to a browser only: the Mac app signs each host in by itself. */
  onSignOut?: SettingsAction;
  onAddCell?: SettingsAction<SettingsCellInput>;
  onSetCellLimit?: SettingsAction<{ id: string; limit: number; expected: number }>;
  onSetCellTimeout?: SettingsAction<SettingsCellTimeout>;
  /** Who the host's key is on each AIHub, read while 设置 is open: AIHub › 用户 shows for an admin's AIHub. */
  usersAccess?: UsersAccessRead;
  /** Verifies and writes a Cell's new AIHub token through pf cell rotate-key. */
  onRotateCellKey?: (input: { id: string; apiKey: string }) => Promise<SettingsRotateResult>;
  /** Moves a named Cell to another address of its AIHub through pf cell set-server (the same AIHub and user only). */
  onSetCellServer?: (input: { id: string; server: string }) => Promise<{ status: SettingsServerStatus }>;
  /** Removes a Cell through pf cell remove (never default): the Host stops it and pf deletes its file. */
  onRemoveCell?: SettingsAction<{ id: string }>;
  sessionFilter?: SettingsSessionFilter;
  onChangeSessionFilter?: SettingsAction<Partial<SettingsSessionFilter>>;
  /** Registered workspaces and their Cell projects (GET /api/workspaces); App owns the reads and writes. */
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  workspaceMode?: WorkspaceMode;
  workspaceModeError?: string;
  onChooseWorkspacePath?: (path: string) => void;
  onDeregisterWorkspace?: (path: string) => Promise<WorkspaceDeregistered>;
  onRefreshWorkspaces?: () => void;
  /** Opens 添加工作空间 over 设置 (the sidebar's 「+」 dialog); the page then shows the workspace added. */
  onAddWorkspace?: () => void;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  /** Registers an unregistered pf mapping: an existing first-level folder of the root, by name (nothing made, nothing mapped). */
  onRegisterWorkspace?: (name: string) => Promise<WorkspaceAdded>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  /** Renames a workspace (the registry only; its folder keeps its name). */
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  /** 停用 (true) or 启用 (false): the registry only; pf's mappings and the folder stay. */
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  /** What deleting a workspace would do, and why it cannot now; `signal` aborts the read (its dialog closed). */
  onWorkspaceDeletePlan?: (path: string, signal: AbortSignal) => Promise<WorkspaceDeletePlan>;
  /** Deletes a workspace for good (its name typed to confirm); its sessions stay as read-only history. */
  onDeleteWorkspace?: (input: { path: string; confirmName: string; expect: Record<string, string> }) => Promise<WorkspaceDeleted>;
  /** Writes one Host capacity key against the value read (`expected`, null for unset); null unsets it (the default applies). */
  onSetHostCapacity?: SettingsAction<{ key: SettingsCapacityKey; value: number | null; expected: number | null }>;
  /** Writes the host default chain (`id` 'default') against the list read (`expected`, null for no row); an empty list removes the row. */
  onSaveTier?: SettingsAction<{ id: string; candidates: readonly string[]; expected: readonly string[] | null }>;
};
