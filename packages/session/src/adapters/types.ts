import type { Catalog, HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/contract';
import type { HistoryImage, RawImage } from '../history-images.ts';
import type { Access } from '../access/index.ts';
import type { PiExtensionStatus } from '../pi-extensions.ts';

/** The arbitration order among simultaneously pending openings is system > user > agent. */
export type InputSource = 'user' | 'agent' | 'workflow-system';

/** Non-enumerable, so that the published wire shape never has it. */
export const turnMark = Symbol('polyforge.turn');
export const usageReadyMark = Symbol('polyforge.usageReady');
export function markTurn<T extends Record<string, unknown>>(event: T, turnId?: string): T {
  if (turnId) Object.defineProperty(event, turnMark, { value: turnId, enumerable: false });
  return event;
}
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
  kind?: 'butler' | 'workflow';
  requested?: HarnessPicks;
  /** The session's authorization point, taken at launch; undefined is 全部放行. */
  access: Access | undefined;
  /** Claude only: a truncating resume keeps the native conversation up to this entry, included (「从此处编辑」). */
  resumeAt?: string;
  authorizePermissionApplication?(): void;
  /** Set for this session's runtime over the host's own (a butler session's PF_ACTOR and PF_PROFILE). */
  env?: Readonly<Record<string, string>>;
  /**
   * Keeps an image with the session's history (history-images.ts) and answers what the event carries in its place: a
   * runtime puts no image's bytes in an event. Without it the event has the bare marker `{type: 'image'}`.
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

/** A message refused before anything was written: the host answers 409 with `reason`, so the page can say why and keep the draft. */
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
  /** Set when it differs from the product harness id. */
  protocol?: RuntimeProtocol;
  /** Whether a supervised Step turn can take another input at a normal prompt response boundary. */
  continuable?: boolean;
  options?(): RuntimeOptions;
  configure?(picks: HarnessPicks): Promise<void>;
  /** The point it runs under, once verified (a policy's startup proof, Claude's mode echo): undefined before that and once it closes. */
  access?(): Access | undefined;
  permissionsBusy?(): boolean;
  account?: string;
  /** What it takes after 「/」 now; undefined while it has not learned them. */
  commands?(): Promise<SessionCommand[] | undefined>;
  prompt(text: string, images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
  deliver?(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
  abort(): Promise<void>;
  answer?(id: string, value: Record<string, unknown>): Promise<void>;
  /** Claude only: at most the last 8 KiB, read with no turn. */
  taskOutput?(taskId: string): Promise<{ output: string; totalBytes: number; truncated: boolean }>;
  /** Claude only: the end comes as the task's own `background_task` report. */
  stopTask?(taskId: string): Promise<void>;
  /** Claude only, its Ctrl+B: the foreground sub-agent's call returns at once and the turn goes on. False when Claude did not move it. */
  backgroundAgent?(toolCallId: string): Promise<boolean>;
  close(): void | Promise<void>;
}

/** `refusal` words why the point cannot start here (Pi not installed, say); a new-session default has no `stateDir`. */
export type AccessCapability = { refusal(access: Access): string | undefined };

/** An access change applies when the session next starts. An adapter without `accessCapability` starts only 全部放行. */
export interface Adapter {
  /** Set when it differs from the product harness id. */
  protocol?: RuntimeProtocol;
  accessCapability?(cwd: string, requested?: HarnessPicks, stateDir?: string): Promise<AccessCapability>;
  /** Pi only; undefined without a Pi. */
  extensionStatus?(): Promise<PiExtensionStatus | undefined>;
  catalog?(cwd: string): Promise<Catalog | null>;
  /** Read without a session; null when they could not be read. An adapter without it is asked through Runtime.commands. */
  commands?(cwd: string): Promise<SessionCommand[] | null>;
  available(): Promise<boolean>;
  /** The account a runtime starts on now, where the harness keeps several: one on another is replaced at the next prompt. */
  account?(): { key: string; name: string };
  taskLaunch?(): Promise<{ binary: string | undefined; variables?: Readonly<Record<string, string>> }>;
  start(input: RuntimeInput): Promise<Runtime>;
}

/** The page finds this row by its customType (store.ts projectNotice). */
export const compactionNotice = () => ({
  role: 'custom', customType: 'polyforge.compaction-notification', content: [{ type: 'text', text: '上下文已压缩' }], display: true,
  timestamp: Date.now(),
});

/** The row before a prompt that goes to another account, or should have. */
export const accountNotice = (text: string) => ({
  role: 'custom', customType: 'polyforge.account-notification', content: [{ type: 'text', text }], display: true, timestamp: Date.now(),
});

/** Claude Code's words for a model the account in use does not have (2.1.355). */
export const modelMissing = /issue with the selected model/;

/** The first that fits. Words alone tell where a status code is missing. */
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

/** The reason is on the first line, then the runtime's error as written. */
export const turnErrorNotice = (error: string, retries = 0) => ({
  role: 'custom', customType: 'polyforge.turn-error-notification',
  content: [{ type: 'text', text: `${turnErrorReason(error)}${retries ? `，已重试 ${retries} 次` : ''}\n${error}` }], display: true,
  timestamp: Date.now(),
});

/**
 * Where a round starts that a runtime began by itself with no ended work to note. The page only starts a round there and
 * shows nothing (session-turns.ts); an older page leaves the row out.
 */
export const roundMark = () => ({
  role: 'custom', customType: 'polyforge.wake-notification', content: [{ type: 'text', text: '自行开始的一轮' }], display: false,
  timestamp: Date.now(),
});
