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

/**
 * A runtime's refusal of a message for the turn in progress, before it wrote anything: the host answers 409 with
 * `accepted: false` and `reason`, so the page can say why and keep the draft.
 */
export class DeliveryRefused extends Error {
  readonly reason: string;

  constructor(reason: string, message: string) {
    super(message);
    this.reason = reason;
  }
}

export interface Runtime {
  options?(): RuntimeOptions;
  configure?(picks: Picks): Promise<void>;
  permissionProfile?(): PermissionProfile | undefined;
  permissionsBusy?(): boolean;
  prompt(text: string, images?: readonly ImageAttachment[]): Promise<void>;
  deliver?(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[]): Promise<void>;
  abort(): Promise<void>;
  answer?(id: string, value: Record<string, unknown>): Promise<void>;
  close(): void;
}

export type PermissionCapability = { profiles: readonly PermissionProfile[]; reason?: string };

/**
 * A runtime takes its permission profile at launch: a change applies when the session next starts. An adapter without
 * `permissionCapability` offers no profile.
 */
export interface Adapter {
  permissionCapability?(cwd: string, requested?: Picks, stateDir?: string): Promise<PermissionCapability>;
  /** Pi only: whether its native sessions load the Bundle's extensions (Settings shows it); undefined without a Pi. */
  extensionStatus?(): PiExtensionStatus | undefined;
  catalog?(cwd: string): Promise<Catalog | null>;
  available(): Promise<boolean>;
  start(input: RuntimeInput): Promise<Runtime>;
}
