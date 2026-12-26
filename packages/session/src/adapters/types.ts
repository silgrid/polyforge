import type { Catalog, HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/contract';
import type { HistoryImage, RawImage } from '../history-images.ts';
import type { Access } from '../access/index.ts';
import type { PiExtensionStatus } from '../pi-extensions.ts';

/** Who submitted an input: the arbitration order among simultaneously pending openings is system > user > agent. */
export type InputSource = 'user' | 'agent' | 'workflow-system';

/** Non-enumerable round marker on settlement events: host-side correlation, never part of the published wire shape. */
export const turnMark = Symbol('polyforge.turn');
export const usageReadyMark = Symbol('polyforge.usageReady');
export function markTurn<T extends Record<string, unknown>>(event: T, turnId?: string): T {
  if (turnId) Object.defineProperty(event, turnMark, { value: turnId, enumerable: false });
  return event;
}
/** Carries the round's asynchronous usage completion without adding it to the published event shape. */
export function markUsageReady<T extends Record<string, unknown>>(event: T, ready: Promise<void>): T {
  Object.defineProperty(event, usageReadyMark, { value: ready, enumerable: false });
  return event;
}

export interface RuntimeInput {
  dispatch?: import('../driver.ts').Dispatch;
  onRecord?(line: string): void;
  id: string;
  cwd: string;
  stateDir: string;
  /** The persistent session kind whose rules the runtime appends to its system prompt. */
  kind?: 'butler' | 'workflow';
  requested?: HarnessPicks;
  /**
   * The session's authorization point (packages/session/src/access; the host's permissions.ts), taken at launch.
   * undefined is 全部放行, as is the allow-all point itself: the adapter starts exactly as it did without a profile.
   */
  access: Access | undefined;
  /** Claude only: a truncating resume keeps the native conversation up to this entry (「从此处编辑」). */
  resumeAt?: string;
  authorizePermissionApplication?(): void;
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
  onDeliverable?(): void;
  onExit(error?: Error, diagnostic?: string): void;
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

export type NextDispatchInput = {
  text: string;
  sendId?: string;
  images?: readonly ImageAttachment[];
  dispatch?: unknown;
};

export type RuntimeProtocol = 'pi' | 'claude' | 'acp';

export interface Runtime {
  /** The wire protocol this runtime speaks when it differs from its product harness id (explicit adapters). */
  protocol?: RuntimeProtocol;
  /** Whether a supervised Step turn can continue with another input at a normal prompt response boundary. */
  continuable?: boolean;
  options?(): RuntimeOptions;
  configure?(picks: HarnessPicks): Promise<void>;
  /**
   * The point this runtime runs under, once it verified that (a policy's startup proof, Claude's mode echo) —
   * the launch's `access`, allow-all for a launch without one; undefined before that and once it is closing or exited.
   */
  access?(): Access | undefined;
  permissionsBusy?(): boolean;
  /** The account it was started on (Adapter.account). */
  account?: string;
  /**
   * The commands this runtime takes as a message that starts with `/name`, as it reports them now (Pi's get_commands;
   * the names of Claude's last init frame). Undefined while it has not learned them.
   */
  commands?(): Promise<SessionCommand[] | undefined>;
  prompt(text: string, images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
  deliver?(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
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
  close(): void | Promise<void>;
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
  /** The wire protocol this adapter speaks when it differs from its product harness id (explicit test injection). */
  protocol?: RuntimeProtocol;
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
  /** The account a runtime starts on now, where the harness keeps several: one on another is replaced at the next prompt. */
  account?(): { key: string; name: string };
  taskLaunch?(): Promise<{ binary: string | undefined; variables?: Readonly<Record<string, string>> }>;
  start(input: RuntimeInput): Promise<Runtime>;
}

/** The notice row of a compaction that took place, as both adapters report it (message_end; store.ts projectNotice). */
export const compactionNotice = () => ({
  role: 'custom', customType: 'polyforge.compaction-notification', content: [{ type: 'text', text: '上下文已压缩' }], display: true,
  timestamp: Date.now(),
});

/** The row before a prompt that says which account it goes to, when that changed or should have. */
export const accountNotice = (text: string) => ({
  role: 'custom', customType: 'polyforge.account-notification', content: [{ type: 'text', text }], display: true, timestamp: Date.now(),
});

/** Claude Code's words for a model the account in use does not have (2.1.355). */
export const modelMissing = /issue with the selected model/;

/** Why a turn's model failed, in the owner's words; the first that fits. Words alone tell where a status code is missing. */
function turnErrorReason(error: string): string {
  // Only where a provider writes its status: any other number of three digits is something else.
  const status = Number(/^\s*(\d{3})(?::|\s*\{)/.exec(error)?.[1] ?? /\((\d{3})\)/.exec(error)?.[1]);
  if (modelMissing.test(error)) return '这个模型在当前账号不可用，请改模型';
  if (status === 402 || /insufficient[_ ](?:quota|balance|funds|credit)|credit balance is too low|(?:额度|余额)(?:不足|已?用完|已?用尽|已?耗尽)/i.test(error)) return '账号额度或余额不足';
  if (status === 429 || /rate.?limit|too many requests|限流/i.test(error)) return '模型限流了';
  if ([502, 503, 504].includes(status)) return '模型服务暂时不可用，也可能是账号限流，网关没有说明';
  if (status === 401 || status === 403) return '登录失效或没有权限';
  if (status === 400) return '模型不接受这次请求';
  return '模型出错，这一轮没有完成';
}

/** The row at the end of a turn whose model failed: the reason on its first line, then the runtime's error as written. */
export const turnErrorNotice = (error: string, retries = 0) => ({
  role: 'custom', customType: 'polyforge.turn-error-notification',
  content: [{ type: 'text', text: `${turnErrorReason(error)}${retries ? `，已重试 ${retries} 次` : ''}\n${error}` }], display: true,
  timestamp: Date.now(),
});

/**
 * The row where a round starts that a runtime began by itself with nothing ended to note — Claude woke for an agent
 * waiting on its own background work, or for a reminder (adapters/claude.ts wake()). The page only starts a round there
 * and shows nothing (session-turns.ts); an older page leaves the row out.
 */
export const roundMark = () => ({
  role: 'custom', customType: 'polyforge.wake-notification', content: [{ type: 'text', text: '自行开始的一轮' }], display: false,
  timestamp: Date.now(),
});
