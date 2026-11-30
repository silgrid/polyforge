import type { Catalog, Picks, RuntimeOptions } from '../harness-options.ts';
import type { PermissionProfile } from '../permissions.ts';

export interface RuntimeInput {
  id: string;
  cwd: string;
  stateDir: string;
  requested?: Picks;
  permissionProfile?: PermissionProfile;
  authorizePermissionApplication?(): void;
  onEvent(event: Record<string, unknown>): void;
  onExit(error?: Error): void;
}

export interface ImageAttachment {
  type: 'image';
  data: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp';
}

export interface Runtime {
  options?(): RuntimeOptions;
  configure?(picks: Picks): Promise<void>;
  permissionProfile?(): PermissionProfile | undefined;
  permissionsBusy?(): boolean;
  configurePermissions?(profile: PermissionProfile): Promise<void>;
  prompt(text: string, images?: readonly ImageAttachment[]): Promise<void>;
  deliver?(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[]): Promise<void>;
  abort(): Promise<void>;
  answer?(id: string, value: Record<string, unknown>): Promise<void>;
  close(): void;
}

export type PermissionCapability = { profiles: readonly PermissionProfile[]; reason?: string };

export interface Adapter {
  permissionProfiles?: readonly PermissionProfile[];
  permissionCapability?(cwd: string, requested?: Picks, stateDir?: string): Promise<PermissionCapability>;
  permissionChangesRequireRestart?: boolean;
  catalog?(cwd: string): Promise<Catalog | null>;
  available(): Promise<boolean>;
  start(input: RuntimeInput): Promise<Runtime>;
}
