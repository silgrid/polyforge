import type { Catalog, HarnessPicks, RuntimeOptions, SessionCommand } from '../../../contract/src/index.ts';
import type { HistoryImage, RawImage } from '../history-images.ts';
import type { Access } from '../access/index.ts';
import type { PiExtensionStatus } from '../picompat/index.ts';

export interface RuntimeInput {
  dispatch?: import('../driver.ts').Dispatch;
  onRecord?(line: string): void;
  id: string;
  cwd: string;
  stateDir: string;
  requested?: HarnessPicks;
  /**
   * The session's authorization point (packages/session/src/access; the host's permissions.ts), taken at launch.
   * undefined is 全部放行, as is the allow-all point itself: the adapter starts exactly as it did without a profile.
   */
  access: Access | undefined;
  /** Claude only: a truncating resume keeps the native conversation up to this entry (「从此处编辑」). */
  resumeAt?: string;
  authorizePermissionApplication?(): void;
  /** Pi only: the session's whole tool set is one extension's, its calls answered by the host (workflows.ts). */
  hosted?: HostToolsLaunch;
  /**
   * Variables the host sets for this session's runtime over its own (a butler session's PF_ACTOR and PF_PROFILE,
   * butler.ts).
   */
  env?: Readonly<Record<string, string>>;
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
  /**
   * The point this runtime runs under, once it verified that (a policy's startup proof, Claude's mode echo) —
   * the launch's `access`, allow-all for a launch without one; undefined before that and once it is closing or exited.
   */
  access?(): Access | undefined;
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
  /** Claude: the tail of background shell task `taskId`'s output (at most its last 8 KiB), read with no turn. */
  taskOutput?(taskId: string): Promise<{ output: string; totalBytes: number; truncated: boolean }>;
  /** Claude: stops background task `taskId`; its end comes as its own `background_task` report. */
  stopTask?(taskId: string): Promise<void>;
  /**
   * Claude: moves the sub-agent its call `toolCallId` runs in the foreground to the background (Ctrl+B): the call returns
   * at once and the turn goes on. Answers whether Claude moved it.
   */
  backgroundAgent?(toolCallId: string): Promise<boolean>;
  close(): void;
}

/**
 * What this host can start for a session in `cwd` with `requested` (a new-session default has no `stateDir`):
 * `refusal(access)` words why the point cannot start here (Pi not installed, say),
 * undefined when it can. The host asks it for each preset and for the saved point (host.ts, session-defaults.ts).
 */
export type AccessCapability = { refusal(access: Access): string | undefined };

/**
 * A runtime takes its authorization point at launch: a change applies when the session next starts. An adapter without
 * `accessCapability` starts only 全部放行.
 */
export interface Adapter {
  accessCapability?(cwd: string, requested?: HarnessPicks, stateDir?: string): Promise<AccessCapability>;
  /** Pi only: whether its native sessions load the Bundle's extensions (Settings shows it); undefined without a Pi. */
  extensionStatus?(): Promise<PiExtensionStatus | undefined>;
  catalog?(cwd: string): Promise<Catalog | null>;
  /**
   * The commands a session in `cwd` takes, read without one (Claude's standalone initialize, which describes them); null
   * when they could not be read. An adapter without it is asked through the session's own runtime (Runtime.commands).
   */
  commands?(cwd: string): Promise<SessionCommand[] | null>;
  available(): Promise<boolean>;
  taskLaunch?(): Promise<{ binary: string | undefined; variables?: Readonly<Record<string, string>> }>;
  start(input: RuntimeInput): Promise<Runtime>;
}

/** The notice row of a compaction that took place, as both adapters report it (message_end; store.ts projectNotice). */
export const compactionNotice = () => ({
  role: 'custom', customType: 'polyforge.compaction-notification', content: [{ type: 'text', text: '上下文已压缩' }], display: true,
  timestamp: Date.now(),
});

/**
 * The row where a round starts that a runtime began by itself with nothing ended to note — Claude woke for an agent
 * waiting on its own background work, or for a reminder (adapters/claude.ts wake()). The page only starts a round there
 * and shows nothing (session-turns.ts); an older page leaves the row out (#328).
 */
export const roundMark = () => ({
  role: 'custom', customType: 'polyforge.wake-notification', content: [{ type: 'text', text: '自行开始的一轮' }], display: false,
  timestamp: Date.now(),
});
