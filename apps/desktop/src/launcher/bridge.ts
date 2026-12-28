import type { ClientWorkstation, SshTarget, WorkstationDraft, WorkstationId, WorkstationResult } from '../shared/client-app-bridge.ts';
import type { NativeRemoteBridge, NativeSetupSsh } from '../shared/native-remote-bridge.ts';

export const NATIVE_SETUP = {
  identity: 'launcher:native-identity', connect: 'launcher:native-connect',
  action: 'launcher:native-action', close: 'launcher:native-close',
  check: 'launcher:native-check',
  checkProgress: 'launcher:native-check-progress',
} as const;

export const STATUS = 'launcher:status';
export const WORKSTATIONS = 'launcher:workstations';
export const WORKSTATIONS_REFRESH = 'launcher:workstations-refresh';
export const WORKSTATIONS_CHANGED = 'launcher:workstations-changed';
export const OPEN_WORKSTATION = 'launcher:open-workstation';
export const ADD_WORKSTATION = 'launcher:add-workstation';
export const TEST_WORKSTATION = { invoke: 'launcher:test-workstation' } as const;
export const ABORT_WORKSTATION = { invoke: 'launcher:abort-workstation' } as const;
export const EDIT_WORKSTATION = { invoke: 'launcher:edit-workstation' } as const;
export const LOCAL_HOST = { action: 'launcher:local-action' } as const;
export const LOCAL_OP = 'launcher:local-op';
export type LocalOpView = {
  kind: 'install' | 'upgrade' | 'rollback' | 'uninstall';
  startedAt: string;
  step?: string;
  done?: 'committed' | 'rolled-back' | 'failed';
  code?: string;
  download?: { received: number; total?: number };
  version?: string;
  log?: string;
  interrupted?: { id: string; kind: 'install' | 'upgrade' | 'rollback' | 'uninstall'; step: string; startedAt: string;
    from?: string; to?: string; resumable: boolean; code?: string };
};
export const REMOVE_WORKSTATION = { invoke: 'launcher:remove-workstation' } as const;
export const MANAGE_WORKSTATION = { invoke: 'launcher:manage-workstation' } as const;
export const IMPORT_OFFER = { status: 'launcher:import-offer', run: 'launcher:import-run', skip: 'launcher:import-skip' } as const;
export type ImportStatus = { available: boolean; source?: string; hosts?: number };
export type ImportResult = { ok: true; hosts: number; copied: string[]; notice?: string } | { ok: false; message: string };
/** prefers-color-scheme does not follow nativeTheme on Linux. */
export const THEME = 'launcher:theme';
export const QUIT_LAUNCHER_SEARCH = '?view=quit';
export const QUIT_STATUS = 'launcher:quit-status';
export const FORCE_QUIT = 'launcher:force-quit';
export type QuitView = { phase: 'stopping' | 'slow'; seconds: number; remote: boolean } | { phase: 'failed'; reason: string; remote: boolean };
export type LauncherWorkstation = Omit<ClientWorkstation, 'current' | 'install'>;
export type Launcher = {
  nativeSetup: NativeSetupSsh & Pick<NativeRemoteBridge, 'action' | 'check' | 'onCheckProgress'>;
  workstations: () => Promise<LauncherWorkstation[]>;
  refreshWorkstations: () => Promise<LauncherWorkstation[]>;
  onWorkstations: (listener: (rows: LauncherWorkstation[]) => void) => void;
  openWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  addWorkstation: (input: WorkstationDraft & { cert?: string; attempt?: string }) => Promise<WorkstationResult<{ id: WorkstationId }>>;
  editWorkstation: (id: WorkstationId, change: { name?: string; origin?: string; cert?: string }) => Promise<WorkstationResult>;
  testWorkstation: (input: { origin: string; key?: string; cert?: string; attempt?: string }) => Promise<WorkstationResult>;
  abortWorkstation: (attempt: string) => Promise<void>;
  localAction: (action: 'install' | 'start' | 'resume' | 'clean') => Promise<WorkstationResult>;
  onLocalOp: (listener: (view: LocalOpView | null) => void) => void;
  removeWorkstation: (id: WorkstationId) => Promise<WorkstationResult>;
  manageWorkstation: (id: WorkstationId) => Promise<SshTarget | null>;
  importOffer: () => Promise<ImportStatus>;
  importRun: () => Promise<ImportResult>;
  importSkip: () => Promise<void>;
  onStatus: (listener: (message: string, busy: boolean) => void) => void;
  onQuit: (listener: (view: QuitView) => void) => void;
  forceQuit: () => Promise<void>;
  dark: boolean;
  onTheme: (listener: (dark: boolean) => void) => void;
};
