import type { ReactNode } from 'react';
import type { InitResult, LaneStep, WorkspaceIndex } from '@polyforge/contract';
import type { BindingResult, Harness, ListFailure, ProjectCandidates, UsersAccess, WorkspaceBinding,
  WorkspaceDeregistered } from '@polyforge/contract';
import type { SettingsPreferences } from '../shell-preferences.ts';

export type SettingsPage =
  | 'appearance' | 'preferences' | 'terminal'
  | 'workstation' | 'health' | 'github' | 'remote'
  | 'models'
  | 'cells' | 'projects' | 'users'
  | 'workspaces'
  | 'debug';
export type SettingsFocus = 'key' | 'pair' | 'name' | 'enabled';
export type SettingsTarget = {
  host?: string;
  cell?: string;
  project?: string;
  workspace?: string;
  harness?: Harness;
  focus?: SettingsFocus;
  section?: string;
  workflow?: string;
};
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
  identity?: 'builtin' | 'placeholder';
};
export type SettingsHostTimeout = { key: 'step_timeout' | 'stall_window'; value: string | null; expected: string | null };
export type SettingsCellInput = { id: string; server: string; apiKey: string };
export type SettingsRotateStatus = 'pending-drain' | 'applied' | 'unchanged' | 'saved' | 'overridden';
export type SettingsRotateResult = { status: SettingsRotateStatus; detail?: string };

export type SettingsServerStatus = 'switched' | 'pending' | 'unchanged' | 'saved';
export type SettingsSessionFilter = { hideRules: readonly string[]; showFiltered: boolean; recentDays: number };
export type SettingsCapacityKey = 'max_jobs' | 'max_tasks' | 'heavy_slots';
export type SettingsCapacity = {
  cpus: number; memoryMiB: number;
  rows: readonly { key: SettingsCapacityKey; value: number | null; default: number }[];
};
export type SettingsIssues = Partial<Record<'cells' | 'cellAdd' | 'tiers' | 'capacity' | 'version' | 'models' | 'claudeModels' | 'agyModels' | 'codexModels' | 'skill' | 'engine', string>>;
export type SettingsFailures = Partial<Record<'cells' | 'tiers' | 'version', ListFailure>>;

export type UsersAccessRead = { data?: UsersAccess; loading: boolean; error?: string; refresh: () => void };

export type SettingsViewProps = {
  open: boolean;
  onClose: () => void;
  place?: SettingsPlace;
  onNavigate?: (page: SettingsPage) => void;
  onShown?: (page: SettingsPage | undefined) => void;
  debugPanel?: (active: boolean) => ReactNode;
  liaisonModels?: ReactNode;
  workstation?: SettingsWorkstation;
  device?: boolean;
  preferences?: SettingsPreferences;
  onChangePreferences?: SettingsAction<Partial<SettingsPreferences>>;
  onboarding?: Partial<Record<SettingsOnboardingStep, boolean>>;
  onNewSession?: SettingsAction;
  cells?: readonly SettingsCell[];
  canAddCells?: boolean;
  capacity?: SettingsCapacity;
  issues?: SettingsIssues;
  failures?: SettingsFailures;
  polyforgeSettingsRead?: { loading: boolean; error?: string; status?: number };
  settingsLoading?: boolean;
  settingsError?: string;
  onRefreshSettings?: SettingsAction;
  bundleVersion?: string;
  onSignOut?: SettingsAction;
  onAddCell?: SettingsAction<SettingsCellInput>;
  onSetCellLimit?: SettingsAction<{ id: string; limit: number; expected: number }>;
  stepTimeout?: string | null;
  stallWindow?: string | null;
  onSetHostTimeout?: SettingsAction<SettingsHostTimeout>;
  usersAccess?: UsersAccessRead;
  onRotateCellKey?: (input: { id: string; apiKey: string }) => Promise<SettingsRotateResult>;
  onSetCellServer?: (input: { id: string; server: string }) => Promise<{ status: SettingsServerStatus }>;
  onRemoveCell?: SettingsAction<{ id: string }>;
  sessionFilter?: SettingsSessionFilter;
  onChangeSessionFilter?: SettingsAction<Partial<SettingsSessionFilter>>;
  workspaces?: WorkspaceIndex;
  workspacesRead?: { loading: boolean; error?: string };
  onDeregisterWorkspace?: (path: string) => Promise<WorkspaceDeregistered>;
  onRefreshWorkspaces?: () => void;
  renderWorkspaceAdd?: (props: { path?: string; onAdded: (path: string) => void }) => ReactNode;
  onLoadProjects?: (profile: string) => Promise<ProjectCandidates>;
  onBindWorkspace?: (input: WorkspaceBinding) => Promise<BindingResult>;
  onInitWorkspace?: (path: string, profile: string | null) => Promise<InitResult>;
  onRenameWorkspace?: (path: string, name: string) => Promise<void>;
  onSetWorkspaceDisabled?: (path: string, disabled: boolean) => Promise<void>;
  onSetHostCapacity?: SettingsAction<{ key: SettingsCapacityKey; value: number | null; expected: number | null }>;
  publicSessions?: boolean;
  onSetPublicSessions?: SettingsAction<boolean>;
  renderHandbook?: (props: { cell: string; project: string }) => ReactNode;
  renderLaneGraph?: (props: { steps: LaneStep[]; marked: boolean[]; selected?: number; onSelect: (index: number) => void }) => ReactNode;
  stepUsesSession?: (step: LaneStep) => boolean;
};
