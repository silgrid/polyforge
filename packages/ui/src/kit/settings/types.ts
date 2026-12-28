import type { ReactNode } from 'react';
import type { InitResult, LaneStep, WorkspaceIndex } from '@polyforge/contract';
import type { AccessPoint, BindingResult, Harness, ListFailure, PermissionChoice, PermissionPreset, ProjectCandidates, UsersAccess, WorkspaceBinding,
  WorkspaceDeregistered } from '@polyforge/contract';
import type { HarnessSetup } from '../useHarnessSetup.ts';
import type { SettingsModel, SettingsHarnessCatalogs } from '../model-label.ts';
import type { SettingsPreferences } from '../shell-preferences.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, ModelProbe, ModelProbeResult, SetModelsInput } from './connection-types.ts';
import type { SettingsChoice } from './inline.tsx';

/**
 * `users` is the 用户 tab of an AIHub whose key is an admin's; without one, an opening at it lands on the first AIHub.
 */
export type SettingsPage =
  | 'appearance' | 'preferences' | 'terminal'
  | 'workstation' | 'health' | 'github' | 'remote'
  | 'models'
  | 'cells' | 'projects' | 'users'
  | 'workspaces'
  | 'debug';
/**
 * What an opening puts the focus on once it shows: `key` the selected host's or AIHub's key field, `pair` 对外访问 › 手机's
 * 添加手机, `name` and `enabled` the selected workspace's name field and 启用 switch.
 */
export type SettingsFocus = 'key' | 'pair' | 'name' | 'enabled';
/**
 * Where on its page 设置 opens: each is a selection the page starts on. `host`: one of the Mac app's hosts (on 此主机: the
 * shown one, or another whose own page then shows there). `cell`: an AIHub (连接, 项目). `harness`: also for its 子代理 tab.
 * `focus` puts the caret in that field of the selection; `section` shows the tab holding the section of that id (ui.tsx
 * PageTab) and scrolls to it; 'add' on 连接 is the form adding an AIHub, on 工作空间 the folders to add one from (`workspace`
 * the folder it starts at).
 */
export type SettingsTarget = {
  host?: string;
  cell?: string;
  project?: string;
  workspace?: string;
  harness?: Harness;
  focus?: SettingsFocus;
  section?: string;
  /** The workflow the project's 工作流 tab opens at. */
  workflow?: string;
};
/** No page: a phone's first level, the list of pages (a desktop's first page). */
export type SettingsPlace = SettingsTarget & { page?: SettingsPage };
export type SettingsAction<T = void> = (input: T) => void | Promise<void>;
export type SettingsOnboardingStep = 'workstation' | 'connection' | 'session';

export type SettingsWorkstation = {
  id: string;
  name: string;
  address: string;
  connected: boolean;
  local?: boolean;
};

/** Pi's models.json fields. null restores Pi's default; an empty efforts list means no reasoning. */
export type SettingsModelMetadata = Partial<{
  contextTokens: number | null; imageInput: boolean | null; efforts: readonly string[] | null;
  inputPrice: number | null; outputPrice: number | null;
}>;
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

/** `access` is a point the host gave, posted back. */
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
  executionDisabledReason?: 'no-workspace' | 'engine-down';
  heartbeat?: string;
  /**
   * The default Cell only: `builtin` the host's built-in AIHub (shown as 「内置 AIHub」, its key the host's own),
   * `placeholder` pf's unset default (never shown). Absent for any other Cell, a default the owner pointed elsewhere
   * too.
   */
  identity?: 'builtin' | 'placeholder';
};
export type SettingsHostTimeout = { key: 'step_timeout' | 'stall_window'; value: string | null; expected: string | null };
export type SettingsCellInput = { id: string; server: string; apiKey: string };
/** The new key never comes back. */
export type SettingsRotateStatus = 'pending-drain' | 'applied' | 'unchanged' | 'saved' | 'overridden';
export type SettingsRotateResult = { status: SettingsRotateStatus; detail?: string };

export type SettingsServerStatus = 'switched' | 'pending' | 'unchanged' | 'saved';
/** As the client state keeps it (../session-filter.ts). */
export type SettingsSessionFilter = { hideRules: readonly string[]; showFiltered: boolean; recentDays: number };
/**
 * The default chain shows an empty placeholder when host.default_models is unset.
 */
export type SettingsTier = { id: string; name: string; candidates?: readonly string[]; builtin?: boolean };
/**
 * Why a settings area cannot be read; `station` is the workstation's failed start precondition (an outdated Mac app or
 * image).
 */
/** `engine`: the host's sentence while its pf engine does not run (its reason, and that it restarts once the configuration is fixed). */
export type SettingsCapacityKey = 'max_jobs' | 'max_tasks' | 'heavy_slots';
/** The CPUs and memory its defaults come from, and each key's file value (null: unset) and default. */
export type SettingsCapacity = {
  cpus: number; memoryMiB: number;
  rows: readonly { key: SettingsCapacityKey; value: number | null; default: number }[];
};
export type SettingsIssues = Partial<Record<'cells' | 'cellAdd' | 'tiers' | 'capacity' | 'version' | 'models' | 'claudeModels' | 'agyModels' | 'skill' | 'engine', string>>;
/** pf's cause on one line and what 「复制详情」 copies. */
export type SettingsFailures = Partial<Record<'cells' | 'tiers' | 'version', ListFailure>>;

/** Undefined until the first read. */
export type UsersAccessRead = { data?: UsersAccess; loading: boolean; error?: string; refresh: () => void };

/**
 * App owns data, persistence and network actions, and publishes confirmed data via props. The Mac app's host list comes
 * from its bridge (client-workstations.ts). SettingsView never receives Claude credentials: the CLI panel sends the
 * one-time input only to its login transport.
 */
export type SettingsViewProps = {
  open: boolean;
  onClose: () => void;
  /**
   * Without it (or its page), 设置 opens on the first page, a phone's on its list. A new place opens the dialog again
   * there.
   */
  place?: SettingsPlace;
  /** To open on it next time. */
  onNavigate?: (page: SettingsPage) => void;
  /** None on a phone's list: what a reload of the whole page comes back to. */
  onShown?: (page: SettingsPage | undefined) => void;
  /** `active` while the page shows it (host/debug/DebugPanel.tsx). */
  debugPanel?: (active: boolean) => ReactNode;
  workstation?: SettingsWorkstation;
  device?: boolean;
  preferences?: SettingsPreferences;
  onChangePreferences?: SettingsAction<Partial<SettingsPreferences>>;
  /** A step missing here shows no mark. */
  onboarding?: Partial<Record<SettingsOnboardingStep, boolean>>;
  /** Closes 设置 and starts a session; missing while none can start. */
  onNewSession?: SettingsAction;
  connections?: readonly SettingsModelConnection[];
  harnessCatalogs?: SettingsHarnessCatalogs;
  piAuthorizations?: readonly SettingsPiAuthorization[];
  onAddConnection?: SettingsAction<ConnectionDraft>;
  onEditConnection?: SettingsAction<ConnectionEdit>;
  /** The host refuses while a model of it is in use. */
  onRemoveConnection?: SettingsAction<ConnectionRef>;
  onTestConnection?: SettingsAction<ConnectionRef>;
  /** One write. */
  onSetModels?: SettingsAction<SetModelsInput>;
  /** Nothing is saved. Rejects with the host's reason. */
  onProbeModels?: (input: ModelProbe) => Promise<ModelProbeResult>;
  onSetModelMetadata?: SettingsAction<ConnectionRef & { modelId: string } & SettingsModelMetadata>;
  modelConnectionsError?: string;
  onSetModelEnabled?: SettingsAction<ConnectionRef & { modelId: string; enabled: boolean }>;
  /** Into Pi's native auth.json. */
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
  /** For a browser only: the Mac app signs each host in by itself. */
  onSignOut?: SettingsAction;
  onAddCell?: SettingsAction<SettingsCellInput>;
  onSetCellLimit?: SettingsAction<{ id: string; limit: number; expected: number }>;
  stepTimeout?: string | null;
  stallWindow?: string | null;
  onSetHostTimeout?: SettingsAction<SettingsHostTimeout>;
  /** Read while 设置 is open: AIHub › 用户 shows for an admin's AIHub. */
  usersAccess?: UsersAccessRead;
  /** The AIHub verifies a replacement key before the host stores it. */
  onRotateCellKey?: (input: { id: string; apiKey: string }) => Promise<SettingsRotateResult>;
  /** Only another address of the same AIHub and user. */
  onSetCellServer?: (input: { id: string; server: string }) => Promise<{ status: SettingsServerStatus }>;
  /** Never removes the default connection. */
  onRemoveCell?: SettingsAction<{ id: string }>;
  sessionFilter?: SettingsSessionFilter;
  onChangeSessionFilter?: SettingsAction<Partial<SettingsSessionFilter>>;
  /** From GET /api/workspaces. */
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  onDeregisterWorkspace?: (path: string) => Promise<WorkspaceDeregistered>;
  onRefreshWorkspaces?: () => void;
  /** Injected by the shell, which owns the transport. */
  renderWorkspaceAdd?: (props: { path?: string; onAdded: (path: string) => void }) => ReactNode;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  /** The registry only: its folder keeps its name. */
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  /** 停用 (true) or 启用 (false): the registry only; pf's mappings and the folder stay. */
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  /** Written against the value read (`expected`, null for unset); null unsets it (the default applies). */
  onSetHostCapacity?: SettingsAction<{ key: SettingsCapacityKey; value: number | null; expected: number | null }>;
  /** `id` 'default', written against the list read (`expected`, null for no row); an empty list removes the row. */
  onSaveTier?: SettingsAction<{ id: string; candidates: readonly string[]; expected: readonly string[] | null }>;
  /** The ticket butlers' 「手册」, injected by the shell. */
  renderHandbook?: (props: { cell: string; project: string }) => ReactNode;
  /** `marked`: the steps the project's 工作流 tab sets. Injected by the shell so ui-hub does not import ui-workflow. */
  renderLaneGraph?: (props: { steps: LaneStep[]; marked: boolean[]; selected?: number; onSelect: (index: number) => void }) => ReactNode;
  /** Whether a step uses a session, and so a model chain; injected by the shell for the same reason. */
  stepUsesSession?: (step: LaneStep) => boolean;
};
