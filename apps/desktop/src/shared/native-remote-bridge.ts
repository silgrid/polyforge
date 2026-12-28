import type { RemoteInstall, SshAuth, SshResult, SshTarget, WorkstationId } from './client-app-bridge.ts';
import type { HostOpKind, HostStartResult, HostStatus } from '@polyforge/host';
import type { NativeAihubKind, NativeCheckMode, NativeManage, NativePrepared, NativePreflight, NativeProgress, NativeRemoteProgress, NativeRequestAction, NativeRequestTarget, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = {
  available: 'client-native-remote:available',
  action: 'client-native-remote:action',
  check: 'client-native-remote:check',
  checkProgress: 'client-native-remote:check-progress',
} as const;
export const NATIVE_CHECK_ORDER: Readonly<Record<NativeCheckMode, readonly string[]>> = {
  install: ['linux', 'account', 'root', 'glibc', 'tools', 'git', 'owner', 'other-pf-daemon',
    'ports', 'disk', 'channel', 'root-install'],
  connect: ['linux', 'account', 'root', 'owner', 'host-files', 'root-install'],
};

export type HostCheckAction = { action: 'status' } | { action: 'start-host' } | { action: 'close' };
export type NativeRemoteAction = { action: 'check'; port?: number; full?: boolean; run?: string } | { action: 'poll' | 'check-uninstall' | 'station-log' | 'resume-interrupted' | 'abandon' } |
  { action: 'start'; start: NativeStart } |
  { action: 'open'; name: string; savedId?: WorkstationId; recover?: true } | { action: 'uninstall'; version: string; deleteData?: true } |
  { action: 'aihub'; kind: NativeAihubKind; snapshot?: string } |
  { action: 'readdress'; address: string; rotateCert?: true } |
  { action: 'status'; hostId?: WorkstationId } | { action: 'start-host'; hostId?: WorkstationId } |
  { action: 'request'; request: NativeRequestAction; target: NativeRequestTarget;
    other?: { kind: HostOpKind; client: string } };
export type NativeSetupSsh = Pick<RemoteInstall, 'identity' | 'close'> & {
  connect(input: Pick<SshTarget, 'host' | 'port'> & { user?: string; attempt: string; trust?: string; replace?: boolean; auth?: SshAuth }): ReturnType<RemoteInstall['connect']>;
  onCheckProgress(listener: (event: NativeRemoteProgress) => void): () => void;
};
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null;
    opened?: { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }; requested?: boolean;
    manage?: NativeManage; stationLog?: string;
    status?: HostStatus; start?: HostStartResult;
  }>>;
  check(hostId: WorkstationId, input: HostCheckAction): Promise<SshResult<{ status?: HostStatus; start?: HostStartResult }>>;
  /** Only an older Mac host's page still asks, and would not open without this member. */
  update(action: 'check' | 'start' | 'poll'): Promise<SshResult<{ prepared?: NativePrepared | null; progress?: NativeProgress | null }>>;
  onCheckProgress(listener: (event: NativeRemoteProgress) => void): () => void;
};
