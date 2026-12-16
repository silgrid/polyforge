import type { RemoteInstall, SshAuth, SshResult, SshTarget, WorkstationId } from './client-app-bridge.ts';
import type { HostOpKind } from '@polyforge/host';
import type { NativeAihubKind, NativeManage, NativePrepared, NativePreflight, NativeProgress, NativeRequestAction, NativeRequestTarget, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = { available: 'client-native-remote:available', action: 'client-native-remote:action', update: 'client-native-remote:update' } as const;
// password: an ordinary account's sudo password for this one action; main passes it only to sudo's stdin.
// port: the page port the user named for an install's preflight (absent: the host picks a free pair itself).
export type NativeRemoteAction = { action: 'check'; port?: number; full?: boolean } | { action: 'poll' | 'check-uninstall' | 'station-log' | 'resume-interrupted' | 'abandon' } |
  { action: 'start'; start: NativeStart; password?: string } |
  { action: 'open'; name: string; savedId?: WorkstationId } | { action: 'uninstall'; version: string; deleteData?: true } | { action: 'continue'; password?: string } |
  { action: 'aihub'; kind: NativeAihubKind; snapshot?: string } |
  { action: 'readdress'; address: string; rotateCert?: true } |
  { action: 'request'; request: NativeRequestAction; target: NativeRequestTarget;
    /** The busy card's 「结束这个操作」: the operation being ended is not this client's own. */
    other?: { kind: HostOpKind; client: string } };
export type NativeSetupSsh = Pick<RemoteInstall, 'identity' | 'close'> & {
  connect(input: Pick<SshTarget, 'host' | 'port'> & { user?: string; attempt: string; trust?: string; auth?: SshAuth; savedHostId?: string }): ReturnType<RemoteInstall['connect']>;
};
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null;
    /** The host an open named and saved: its origin and version, and the certificate this client has pinned. */
    opened?: { origin: string; version: string; cert?: { fingerprint256: string; validTo?: string } }; requested?: boolean;
    manage?: NativeManage; stationLog?: string;
  }>>;
  /** The update card of this page's own host: prepare and read what waits, start it, follow it. */
  update(action: 'check' | 'start' | 'poll'): Promise<SshResult<{ prepared?: NativePrepared | null; progress?: NativeProgress | null }>>;
};
