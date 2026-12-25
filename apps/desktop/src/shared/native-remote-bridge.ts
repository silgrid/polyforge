import type { RemoteInstall, SshAuth, SshResult, SshTarget, WorkstationId } from './client-app-bridge.ts';
import type { HostOpKind, HostStartResult, HostStatus } from '@polyforge/host';
import type { NativeAihubKind, NativeCheckMode, NativeManage, NativePrepared, NativePreflight, NativeProgress, NativeRemoteProgress, NativeRequestAction, NativeRequestTarget, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = {
  available: 'client-native-remote:available',
  action: 'client-native-remote:action',
  update: 'client-native-remote:update',
  check: 'client-native-remote:check',
  checkProgress: 'client-native-remote:check-progress',
  updateChanged: 'client-native-remote:update-changed',
} as const;
/** 两种模式下检查项的固定顺序（含条件项；account/root 二者只出现其一，位置相同）。 */
export const NATIVE_CHECK_ORDER: Readonly<Record<NativeCheckMode, readonly string[]>> = {
  install: ['linux', 'account', 'root', 'glibc', 'tools', 'git', 'owner', 'legacy-units',
    'other-pf-daemon', 'ports', 'disk', 'channel', 'root-install'],
  connect: ['linux', 'account', 'root', 'owner', 'host-files', 'root-install'],
};

/** Launcher-side IPC names the launcher bridge exposes under its own constants. */
export const LAUNCHER_NATIVE_CHECK = 'launcher:native-check';
export const LAUNCHER_WORKSTATIONS_REFRESH = 'launcher:workstations-refresh';

/** What a saved host's 「检查」 asks: read the host status, or start its supervisor. */
export type HostCheckAction = { action: 'status' } | { action: 'start-host' } | { action: 'close' };
// port: the page port the user named for an install's preflight (absent: the host picks a free pair itself).
export type NativeRemoteAction = { action: 'check'; port?: number; full?: boolean; run?: string } | { action: 'poll' | 'check-uninstall' | 'station-log' | 'resume-interrupted' | 'abandon' } |
  { action: 'start'; start: NativeStart } |
  { action: 'open'; name: string; savedId?: WorkstationId; recover?: true } | { action: 'uninstall'; version: string; deleteData?: true } |
  { action: 'aihub'; kind: NativeAihubKind; snapshot?: string } |
  { action: 'readdress'; address: string; rotateCert?: true } |
  { action: 'status'; hostId?: WorkstationId } | { action: 'start-host'; hostId?: WorkstationId } |
  { action: 'request'; request: NativeRequestAction; target: NativeRequestTarget;
    /** The busy card's 「结束这个操作」: the operation being ended is not this client's own. */
    other?: { kind: HostOpKind; client: string } };
export type NativeSetupSsh = Pick<RemoteInstall, 'identity' | 'close'> & {
  connect(input: Pick<SshTarget, 'host' | 'port'> & { user?: string; attempt: string; trust?: string; replace?: boolean; auth?: SshAuth }): ReturnType<RemoteInstall['connect']>;
  onCheckProgress(listener: (event: NativeRemoteProgress) => void): () => void;
};
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null;
    /** The host an open named and saved: its origin and version, and the certificate this client has pinned. */
    opened?: { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }; requested?: boolean;
    manage?: NativeManage; stationLog?: string;
    status?: HostStatus; start?: HostStartResult;
  }>>;
  /** Runs on the saved SSH target with the app key; without one it answers code:'not-found'. */
  check(hostId: WorkstationId, input: HostCheckAction): Promise<SshResult<{ status?: HostStatus; start?: HostStartResult }>>;
  /** The update card of this page's own host: prepare and read what waits, start it, follow it. */
  update(action: 'check' | 'start' | 'poll'): Promise<SshResult<{ prepared?: NativePrepared | null; progress?: NativeProgress | null }>>;
  /** This Mac's own host began or moved an update, wherever it was started: read update('poll') now. An older app has none. */
  onUpdateChange?(listener: () => void): () => void;
  onCheckProgress(listener: (event: NativeRemoteProgress) => void): () => void;
};
