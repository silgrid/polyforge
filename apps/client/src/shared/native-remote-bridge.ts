import type { SshResult } from './client-app-bridge.ts';
import type { NativePreflight, NativeProgress, NativeStart } from './native-remote.ts';

export const NATIVE_REMOTE_IPC = { available: 'client-native-remote:available', action: 'client-native-remote:action' } as const;
export type NativeRemoteAction = { action: 'check' | 'poll' } | { action: 'start'; start: NativeStart } | { action: 'open'; name: string };
export type NativeRemoteBridge = {
  available(): Promise<boolean>;
  action(session: string, input: NativeRemoteAction): Promise<SshResult<{
    check?: NativePreflight; progress?: NativeProgress | null; opened?: { origin: string; version: string };
  }>>;
};
