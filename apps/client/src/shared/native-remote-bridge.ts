import type { RemoteInstall, SshResult, SshTarget } from './client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeRequestAction, NativeRequestTarget, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = { available: 'client-native-remote:available', action: 'client-native-remote:action' } as const;
export type NativeRemoteAction = { action: 'check' | 'poll' | 'check-uninstall' | 'retry' } | { action: 'start'; start: NativeStart } | { action: 'open'; name: string } |
  { action: 'uninstall'; version: string } | { action: 'request'; request: NativeRequestAction; target: NativeRequestTarget };
export type NativeSetupSsh = Pick<RemoteInstall, 'identity' | 'close'> & {
  connect(input: Pick<SshTarget, 'host' | 'port'> & { user?: string; attempt: string; trust?: string }): ReturnType<RemoteInstall['connect']>;
  installOrdinary?(session: string, retry: boolean): Promise<SshResult>;
};
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null; opened?: { origin: string; version: string }; requested?: boolean; uninstallVersion?: string | null;
  }>>;
};
