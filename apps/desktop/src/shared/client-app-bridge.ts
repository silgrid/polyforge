import type { MobileAccessBridge, PageBridge } from '@polyforge/ui/kit/browser';
import type { AihubCheck, AihubUpgradeInput, AihubUpgradeJob } from './aihub-upgrade.ts';
export type { AppHost, AppHostSwitchResult, PhoneHostBridge } from '@polyforge/ui/kit/browser';

export const androidDownloadUrl = 'https://polyforge.silgrid.ai/#android';
export const tailscaleLoginHost = 'login.tailscale.com';

export type WorkstationId = string;

export type WorkstationStatus = 'online' | 'offline' | 'host-mismatch' | 'unchecked';
export type WorkstationOfflineReason = 'unreachable' | 'cert-untrusted' | 'cert-mismatch' | 'incompatible' | 'auth-expired' | 'https-required' | 'disconnected';

export type ClientWorkstation = {
  id: WorkstationId;
  local: boolean;
  name: string;
  origin: string;
  current: boolean;
  status: WorkstationStatus;
  offlineReason?: WorkstationOfflineReason;
  certificate?: { fingerprint256: string; validTo?: string };
  proxy?: 'system' | 'direct';
  localPhase?: 'absent' | 'unfinished' | 'stopped' | 'running';
};

export type WorkstationFailureCode =
  | 'invalid' | 'duplicate' | 'not-found' | 'busy'
  | 'unreachable' | 'timeout' | 'tls' | 'not-workstation' | 'host-mismatch' | 'https-required'
  | 'key-rejected' | 'rate-limited' | 'load-failed'
  | 'cancelled';

export type WorkstationFailure = {
  ok: false;
  code: WorkstationFailureCode;
  message: string;
  field?: 'name' | 'origin' | 'key' | 'install';
  retryAfter?: number;
  certificate?: { pem: string; fingerprint256: string; validTo?: string };
  log?: string;
};
export type WorkstationResult<T extends object = object> = ({ ok: true } & T) | WorkstationFailure;

export type WorkstationDraft = { name: string; origin: string; key: string; cert?: string; attempt?: string };
export type WorkstationChange = { name?: string; origin?: string; key?: string; proxy?: 'system' | 'direct' };

export type ClientWorkstations = {
  list(): Promise<ClientWorkstation[]>;
  refresh(): Promise<ClientWorkstation[]>;
  reportConnection(down: boolean): void;
  onChange(listener: (rows: ClientWorkstation[]) => void): () => void;
  generateKey(): Promise<string>;
  test(input: { origin: string; key?: string; id?: WorkstationId; cert?: string; attempt?: string }): Promise<WorkstationResult>;
  add(draft: WorkstationDraft & { attempt?: string }): Promise<WorkstationResult<{ id: WorkstationId }>>;
  abort(attempt: string): Promise<void>;
  open(id: WorkstationId): Promise<WorkstationResult>;
  localAction(action: 'install' | 'start'): Promise<WorkstationResult>;
  update(id: WorkstationId, change: WorkstationChange, options?: { open?: boolean }): Promise<WorkstationResult>;
  remove(id: WorkstationId): Promise<WorkstationResult>;
  signInAgain(options?: { reload: false }): Promise<WorkstationResult>;
};

export type RemoteInstallField = 'name' | 'address' | 'port' | 'key' | 'sshHost' | 'sshPort' | 'sshUser' | 'password';

export type SshTarget = { host: string; port: number; user: string };
export type SshHostKey = { algorithm: string; fingerprint: string };
export type SshAuth = { method: 'key' } | { method: 'password'; password: string };

export type SshFailureCode =
  | 'invalid' | 'busy' | 'not-found' | 'unreachable' | 'timeout'
  | 'host-unknown' | 'host-changed'
  | 'auth-rejected' | 'password-not-allowed' | 'key-not-accepted'
  | 'not-root' | 'disconnected' | 'cancelled' | 'remote-failed' | 'install-failed'
  | 'rolled-back';

export type SshFailure = {
  ok: false;
  code: SshFailureCode;
  message: string;
  field?: RemoteInstallField;
  hostKey?: SshHostKey;
  knownHostKey?: SshHostKey;
  fix?: string;
  detail?: string;
  reason?: 'not-installed' | 'root-install';
};
export type SshResult<T extends object = object> = ({ ok: true } & T) | SshFailure;

export type SshIdentity = {
  publicKey: string;
  fingerprint: string;
  appendCommand: string;
  regenerated?: boolean;
};

export type RemoteInstall = {
  identity(): Promise<SshIdentity>;
  targets(): Promise<Record<WorkstationId, SshTarget>>;
  connect(input: SshTarget & { auth: SshAuth; trust?: string; replace?: boolean; attempt?: string }):
    Promise<SshResult<{ session: string; hostKey: SshHostKey; keyAdded: boolean }>>;
  aihubTargets(): Promise<Record<string, SshTarget>>;
  saveAihubTarget(session: string, aihub: string): Promise<SshResult<{ target: SshTarget }>>;
  forgetAihubTarget(aihub: string): Promise<void>;
  checkAihubUpgrade(aihub: string): Promise<SshResult<AihubCheck>>;
  startAihubUpgrade(aihub: string, input: AihubUpgradeInput & { follow?: boolean }): Promise<SshResult<{ job: AihubUpgradeJob; attached: boolean }>>;
  aihubUpgradeJob(aihub: string): Promise<AihubUpgradeJob | null>;
  dismissAihubUpgrade(aihub: string): Promise<void>;
  onAihubUpgrade(listener: (aihub: string, job: AihubUpgradeJob | null) => void): () => void;
  onCheckProgress(listener: (event: import('./native-remote.ts').NativeRemoteProgress) => void): () => void;
  close(session: string): Promise<void>;
};

export type ClientAppBridge = PageBridge & {
  linuxSandbox?(): Promise<import('./linux-sandbox.ts').LinuxSandbox>;
  workstations: ClientWorkstations;
  mobileAccess?: MobileAccessBridge;
  remoteInstall: RemoteInstall;
  nativeRemote: import('./native-remote-bridge.ts').NativeRemoteBridge;
  onSettingsRequest(listener: () => void): () => void;
  appUpdate?: ClientAppUpdate;
  updateChannel?: ClientUpdateChannel;
};

export type ClientAppUpdate = {
  state(): Promise<string | null>;
  onChange(listener: (version: string | null) => void): () => void;
  check(): Promise<void>;
};

export const CLIENT_APP_UPDATE = {
  state: 'client-app-update:state',
  check: 'client-app-update:check',
  changed: 'client-app-update:changed',
} as const;

import type { ChannelName, UpdateChannel } from '@polyforge/contract';
export type { ChannelName, UpdateChannel };
export const UPDATE_CHANNEL_LABELS: Readonly<Record<ChannelName, string>> = { release: '正式版', rc: '预览版', dev: '开发' };

export type ClientUpdateChannel = {
  get(): Promise<{ channel: ChannelName; choices: ChannelName[] }>;
  set(channel: ChannelName): Promise<{ ok: true } | { ok: false; message: string }>;
};

export const CLIENT_UPDATE_CHANNEL = {
  get: 'client-update-channel:get',
  set: 'client-update-channel:set',
} as const;

export const CLIENT_WORKSTATIONS = {
  list: 'client-workstations:list',
  refresh: 'client-workstations:refresh',
  reportConnection: 'client-workstations:report-connection',
  changed: 'client-workstations:changed',
  generateKey: 'client-workstations:generate-key',
  test: 'client-workstations:test',
  add: 'client-workstations:add',
  open: 'client-workstations:open',
  localAction: 'client-workstations:local-action',
  update: 'client-workstations:update',
  remove: 'client-workstations:remove',
  signInAgain: 'client-workstations:sign-in-again',
  abort: 'client-workstations:abort',
} as const;

export const CLIENT_SETTINGS = {
  ready: 'client-settings:ready',
  request: 'client-settings:request',
} as const;

export const CLIENT_MOBILE_ACCESS = {
  state: 'client-mobile-access:state',
  setEnabled: 'client-mobile-access:set-enabled',
  login: 'client-mobile-access:login',
} as const;

export const CLIENT_REMOTE_INSTALL = {
  identity: 'client-remote-install:identity',
  targets: 'client-remote-install:targets',
  connect: 'client-remote-install:connect',
  aihubTargets: 'client-remote-install:aihub-targets',
  saveAihubTarget: 'client-remote-install:save-aihub-target',
  forgetAihubTarget: 'client-remote-install:forget-aihub-target',
  checkAihubUpgrade: 'client-remote-install:check-aihub-upgrade',
  startAihubUpgrade: 'client-remote-install:start-aihub-upgrade',
  aihubUpgradeJob: 'client-remote-install:aihub-upgrade-job',
  dismissAihubUpgrade: 'client-remote-install:dismiss-aihub-upgrade',
  aihubUpgradeEvent: 'client-remote-install:aihub-upgrade',
  close: 'client-remote-install:close',
} as const satisfies Record<Exclude<keyof RemoteInstall, 'onAihubUpgrade' | 'onCheckProgress'> | 'aihubUpgradeEvent', string>;
