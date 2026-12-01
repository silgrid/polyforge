import type { Catalog, Picks, RuntimeOptions } from '../harness-options.ts';
import type { PermissionProfile } from '../permissions.ts';
import type { PiExtensionStatus } from '../pi-extensions.ts';

export interface RuntimeInput {
  id: string;
  cwd: string;
  stateDir: string;
  requested?: Picks;
  permissionProfile?: PermissionProfile;
  /** Claude only: a truncating resume keeps the native conversation up to this entry (「从此处编辑」). */
  resumeAt?: string;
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
  /** Pi only: whether its native sessions load the Bundle's extensions (Settings shows it); undefined without a Pi. */
  extensionStatus?(): PiExtensionStatus | undefined;
  catalog?(cwd: string): Promise<Catalog | null>;
  available(): Promise<boolean>;
  start(input: RuntimeInput): Promise<Runtime>;
}
