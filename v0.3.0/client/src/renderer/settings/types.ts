import type { BindingResult, Harness, ListFailure, ProjectCandidates, WorkspaceAdded, WorkspaceBinding, WorkspaceDeleted } from '../../shared/contract.ts';
import type { InitResult, WorkspaceDeletePlan, WorkspaceIndex } from '../../shared/workspaces.ts';
import type { HarnessSetup } from '../useHarnessSetup.ts';
import type { ThemeChoice } from '../ui/theme.ts';
import type { ConnectionDraft, ConnectionEdit, ConnectionRef, ModelProbe, ModelProbeResult, SetModelsInput } from './connection-types.ts';

export type SettingsEntry = 'general' | 'models' | 'workstation' | 'cells' | 'projects' | 'workflow' | 'workspaces';
export type SettingsAction<T = void> = (input: T) => void | Promise<void>;
export type SettingsChoice = { value: string; label: string };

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
  chatFontSize?: '14' | '16' | '18' | '20';
  chatContentWidth?: 'narrow' | 'moderate' | 'tiled';
  chatSendKey?: 'enter' | 'modifier';
  paneMinWidth?: '280' | '320' | '380' | '440' | '640';
  compact?: boolean;
  /** The Shell panel's terminals (../shell-preferences.ts): lines each keeps, its cursor and its font. */
  terminalScrollback?: number;
  terminalCursorStyle?: 'block' | 'bar' | 'underline';
  terminalCursorBlink?: boolean;
  /** A preset font, or `custom`: terminalFontCustom's font stack. */
  terminalFont?: 'system' | 'menlo' | 'sf-mono' | 'jetbrains-mono' | 'fira-code' | 'cascadia-code' | 'custom';
  terminalFontCustom?: string;
  terminalFontSize?: number;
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
  permission?: string;
  permissionOptions?: readonly SettingsChoice[];
  permissionDescription?: string;
  effort?: string;
  effortOptions?: readonly SettingsChoice[];
  effortDescription?: string;
};

export type SettingsHarnessChange = {
  harness: Harness;
  field: 'model' | 'permission' | 'effort';
  value: string;
};

export type SettingsWorkflow = {
  id: string;
  name: string;
  title?: string;
  workspace?: string;
  description?: string;
  steps: readonly { id: string; tier?: string; skippable?: boolean; gate?: boolean; rewindOnly?: boolean; candidates?: readonly string[];
    effective?: readonly { project: string; models: readonly string[]; from: string }[] }[];
  /** Gate rewinds (on_fail.target); empty when the lane has none. */
  rewind: readonly { from: string; to: string }[];
  resumeReset?: string;
  maxRewinds?: number;
  validation?: string;
  configPath?: string;
};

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
/** The sidebar session filter kept in the client state (../session-filter.ts). */
export type SettingsSessionFilter = { hideRules: readonly string[]; showFiltered: boolean; recentDays: number };
/**
 * One [step_tiers] tier. `builtin`: `default` or a tier the Bundle's lanes name, listed even when the catalog holds no row
 * for it — then its candidates are empty (未配置): pf stores no empty tier, so that placeholder is never written.
 */
export type SettingsTier = { id: string; name: string; candidates?: readonly string[]; builtin?: boolean };
/**
 * Why a settings area cannot be read; `station` is the workstation's failed start precondition (an outdated Mac app or
 * image).
 */
export type SettingsIssues = Partial<Record<'cells' | 'cellAdd' | 'workflows' | 'tiers' | 'version' | 'models' | 'claudeModels' | 'skill' | 'station', string>>;
/** A settings area pf did not answer: pf's cause on one line and what 「复制详情」 copies, as a list read's failure. */
export type SettingsFailures = Partial<Record<'cells' | 'tiers' | 'workflows' | 'version', ListFailure>>;
type SettingsComponentVersions = { current: string; latest: string; previous?: string | null };
/** The host's Bundle against its channel (GET /api/settings/components); a host not run by the Bundle has no check. */
export type SettingsComponentsCheck = SettingsComponentVersions & {
  kind: 'bundle'; upgradable: boolean;
  /**
   * From M's stage 1: why the newest release cannot be installed in the app (`base-required`: it needs a newer base
   * image, level `requiredBase`), and the host's sentence saying how to get it (a new Mac app or the installer's --upgrade).
   */
  blocked?: string; requiredBase?: number; blockedMessage?: string;
};
export type SettingsValidation = { ok: boolean; contract: number; lanes: readonly {
  name: string; ok: boolean; errors: readonly { code: string; line?: number; path?: string }[];
}[] };
export type SettingsSnapshot = Pick<SettingsViewProps, 'cells' | 'canAddCells' | 'workflows' | 'tiers' |
  'harnessDefaults' | 'harnessCatalogs' | 'piAuthorizations' | 'failures'> & {
  version?: string;
  bundleVersion?: string;
  bundlePreviousVersion?: string | null;
  canWriteTiers?: boolean;
  canWriteCells?: boolean;
  issues?: SettingsIssues;
};

/**
 * App owns data, persistence and network actions. Publish confirmed data via props.
 * SettingsView keeps navigation local; the Mac app's host list comes from its bridge (client-workstations.ts). It never receives
 * Claude credentials. The CLI panel sends the one-time input only to its login transport.
 */
export type SettingsViewProps = {
  open: boolean;
  onClose: () => void;
  initialPage?: SettingsEntry;
  workstation?: SettingsWorkstation;
  claudeLoginEnabled?: boolean;
  preferences?: SettingsPreferences;
  onChangePreferences?: SettingsAction<Partial<SettingsPreferences>>;
  onOpenOnboarding?: SettingsAction;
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
  workflows?: readonly SettingsWorkflow[];
  onValidateWorkflow?: () => Promise<SettingsValidation>;
  /** Step capability tier suggestions picked on the Workflow page, keyed by `JSON.stringify([workflow, step])`. */
  workflowTiers?: Readonly<Record<string, string>>;
  onSuggestWorkflowTier?: (key: string, tier: string) => void;
  cells?: readonly SettingsCell[];
  canAddCells?: boolean;
  tiers?: readonly SettingsTier[];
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
  /** Asks the workstation's channel for its newest version (the 主机 page's 「检查更新」). */
  checkComponents?: (signal: AbortSignal) => Promise<SettingsComponentsCheck>;
  /** 「退出登录」 on the 主机 page; App gives it to a browser only: the Mac app signs each host in by itself. */
  onSignOut?: SettingsAction;
  onAddCell?: SettingsAction<SettingsCellInput>;
  onSetCellLimit?: SettingsAction<{ id: string; limit: number; expected: number }>;
  onSetCellTimeout?: SettingsAction<SettingsCellTimeout>;
  /** Verifies and writes a Cell's new AIHub token through pf cell rotate-key. */
  onRotateCellKey?: (input: { id: string; apiKey: string }) => Promise<SettingsRotateResult>;
  /** Removes a Cell through pf cell remove (never default): the Host stops it and pf deletes its file. */
  onRemoveCell?: SettingsAction<{ id: string }>;
  sessionFilter?: SettingsSessionFilter;
  onChangeSessionFilter?: (patch: Partial<SettingsSessionFilter>) => void;
  /** Registered workspaces and their Cell projects (GET /api/workspaces); App owns the reads and writes. */
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  /** The workspace the Polyforge page opens on, when settings open from the sidebar. */
  focusWorkspace?: string;
  /** A host that refused its saved key: 常规 → 主机 opens on it with the caret in its key field. */
  focusHost?: string;
  /** Settings → 常规 → 主机 opened at a section: 'image' is the 「镜像版本」 row (the rail's 「需要先更新镜像」). */
  focusSection?: 'image';
  onRefreshWorkspaces?: () => void;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  /** Registers an unregistered pf mapping: an existing first-level folder of the root, by name (nothing made, nothing mapped). */
  onRegisterWorkspace?: (name: string) => Promise<WorkspaceAdded>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  /** Renames a workspace (the registry only; its folder keeps its name). */
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  /** 停用 (true) or 启用 (false): the registry only; pf's mappings and the folder stay. */
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  /** What deleting a workspace would do, and why it cannot now. */
  onWorkspaceDeletePlan?: (path: string) => Promise<WorkspaceDeletePlan>;
  /** Deletes a workspace for good (its name typed to confirm); its sessions stay as read-only history. */
  onDeleteWorkspace?: (input: { path: string; confirmName: string; expect: Record<string, string> }) => Promise<WorkspaceDeleted>;
  /** Writes a tier's whole list against the one read (`expected`, null for no row); an empty list removes the row. */
  onSaveTier?: SettingsAction<{ id: string; candidates: readonly string[]; expected: readonly string[] | null }>;
};
