import type { Catalog, HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/shared';
import type { HistoryImage, RawImage } from '../history-images.ts';
import type { PermissionProfile } from '../permissions.ts';
import type { PiExtensionStatus } from '@polyforge/harness/picompat';

export interface RuntimeInput {
  id: string;
  cwd: string;
  stateDir: string;
  requested?: HarnessPicks;
  permissionProfile?: PermissionProfile;
  /** Claude only: a truncating resume keeps the native conversation up to this entry (「从此处编辑」). */
  resumeAt?: string;
  authorizePermissionApplication?(): void;
  /** Pi only: the session's whole tool set is one extension's, its calls answered by the host (workflows.ts). */
  hosted?: HostToolsLaunch;
  /**
   * Keeps an image of a user message or a tool result (base64 `data` and its `mimeType`) with the session's history
   * (history-images.ts) and answers what the event carries in its place: its reference, or why it was left out. A runtime
   * puts no image's bytes in an event; without this it reports the bare marker `{type: 'image'}`.
   */
  saveImage?(image: RawImage): HistoryImage;
  onEvent(event: Record<string, unknown>): void;
  onExit(error?: Error): void;
}

/**
 * A Pi session whose only tools are one extension's (the workflow-author session, workflows.ts): Pi loads nothing of
 * the operator's but its models and credentials, runs in `cwd` under the system prompt file `systemPrompt`, and starts
 * only after the extension's session_start handshake `{polyforgeExtension: id, nonce, tools}` names exactly `tools`.
 * Each tool call reaches the host as an input dialog titled `bridge` whose placeholder is the request; `call` answers it
 * instead of the page.
 */
export type HostToolsLaunch = {
  id: string;
  extension: string;
  tools: readonly string[];
  cwd: string;
  systemPrompt: string;
  env: Record<string, string>;
  nonce: string;
  bridge: string;
  call(request: string): Promise<string>;
};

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
  configure?(picks: HarnessPicks): Promise<void>;
  permissionProfile?(): PermissionProfile | undefined;
  permissionsBusy?(): boolean;
  /**
   * The commands this runtime takes as a message that starts with `/name`, as it reports them now (Pi's get_commands;
   * the names of Claude's last init frame). Undefined while it has not learned them.
   */
  commands?(): Promise<SessionCommand[] | undefined>;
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
  permissionCapability?(cwd: string, requested?: HarnessPicks, stateDir?: string): Promise<PermissionCapability>;
  /** Pi only: whether its native sessions load the Bundle's extensions (Settings shows it); undefined without a Pi. */
  extensionStatus?(): Promise<PiExtensionStatus | undefined>;
  catalog?(cwd: string): Promise<Catalog | null>;
  /**
   * The commands a session in `cwd` takes, read without one (Claude's standalone initialize, which describes them); null
   * when they could not be read. An adapter without it is asked through the session's own runtime (Runtime.commands).
   */
  commands?(cwd: string): Promise<SessionCommand[] | null>;
  available(): Promise<boolean>;
  start(input: RuntimeInput): Promise<Runtime>;
}
