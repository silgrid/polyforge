import type { RemoteInstall, SshResult, SshTarget } from './client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeRequestAction, NativeRequestTarget, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = { available: 'client-native-remote:available', action: 'client-native-remote:action' } as const;
// password: an ordinary account's sudo password for this one action; main passes it only to sudo's stdin.
export type NativeRemoteAction = { action: 'check' | 'poll' | 'check-uninstall' } | { action: 'start'; start: NativeStart; password?: string } |
  { action: 'open'; name: string } | { action: 'uninstall'; version: string } | { action: 'continue'; password?: string } |
  { action: 'request'; request: NativeRequestAction; target: NativeRequestTarget };
export type NativeSetupSsh = Pick<RemoteInstall, 'identity' | 'close'> & {
  connect(input: Pick<SshTarget, 'host' | 'port'> & { user?: string; attempt: string; trust?: string }): ReturnType<RemoteInstall['connect']>;
};
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null; opened?: { origin: string; version: string }; requested?: boolean; uninstallVersion?: string | null;
  }>>;
};
