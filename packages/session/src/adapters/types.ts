import type { Agent, Catalog, HarnessPicks, RuntimeOptions, SessionCommand } from '@polyforge/contract';
import type { HistoryImage, RawImage } from '../history-images.ts';
import type { Access } from '../access/index.ts';
import type { PiExtensionStatus } from '../pi-extensions.ts';
import type { McpState } from '../claude-account.ts';

export type InputSource = 'user' | 'agent' | 'workflow-system';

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
  agentPrompt?: string;
  carried?: string;
  /** The agents the session may start by itself. */
  agents?: readonly Pick<Agent, 'id' | 'name' | 'note' | 'models'>[];
  requested?: HarnessPicks;
  access: Access | undefined;
  resumeAt?: string;
  authorizePermissionApplication?(): void;
  env?: Readonly<Record<string, string>>;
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

export type RuntimeProtocol = 'pi' | 'claude' | 'acp' | 'codex';

export type McpServer = { name: string; state: McpState; tools: number; signIn: string };

export interface Runtime {
  protocol?: RuntimeProtocol;
  continuable?: boolean;
  options?(): RuntimeOptions;
  configure?(picks: HarnessPicks): Promise<void>;
  access?(): Access | undefined;
  permissionsBusy?(): boolean;
  account?: string;
  commands?(): Promise<SessionCommand[] | undefined>;
  mcp?(): Promise<McpServer[]>;
  prompt(text: string, images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
  deliver?(text: string, mode: 'steer' | 'followUp', images?: readonly ImageAttachment[], turnId?: string): Promise<void>;
  abort(): Promise<void>;
  answer?(id: string, value: Record<string, unknown>): Promise<void>;
  taskOutput?(taskId: string): Promise<{ output: string; totalBytes: number; truncated: boolean }>;
  stopTask?(taskId: string): Promise<void>;
  backgroundAgent?(toolCallId: string): Promise<boolean>;
  close(): void | Promise<void>;
}

export type AccessCapability = { refusal(access: Access): string | undefined };

export interface Adapter {
  protocol?: RuntimeProtocol;
  accessCapability?(cwd: string, requested?: HarnessPicks, stateDir?: string): Promise<AccessCapability>;
  extensionStatus?(): Promise<PiExtensionStatus | undefined>;
  catalog?(cwd: string): Promise<Catalog | null>;
  commands?(cwd: string): Promise<SessionCommand[] | null>;
  available(): Promise<boolean>;
  account?(): { key: string; name: string };
  taskLaunch?(): Promise<{ binary: string | undefined; variables?: Readonly<Record<string, string>> }>;
  start(input: RuntimeInput): Promise<Runtime>;
}

export const compactionNotice = () => ({
  role: 'custom', customType: 'polyforge.compaction-notification', content: [{ type: 'text', text: '上下文已压缩' }], display: true,
  timestamp: Date.now(),
});

export const accountNotice = (text: string) => ({
  role: 'custom', customType: 'polyforge.account-notification', content: [{ type: 'text', text }], display: true, timestamp: Date.now(),
});

export function reloadNote(servers: readonly McpServer[]): string {
  const { connected, 'sign-in': signIn, failed } = Object.groupBy(servers, server => server.state);
  const names = (rows: readonly McpServer[]) => rows.map(row => row.name).join('、');
  const ways = Object.entries(Object.groupBy(signIn ?? [], row => row.signIn));
  return [
    `已重新加载插件和 MCP${connected ? `：${connected.map(({ name, tools }) => `${name} ${tools} 个工具`).join('，')}` : '，没有连着的 MCP'}。`,
    signIn && `要登录：${ways.map(([way, rows]) => `${names(rows!)}，${way}`).join('；')}，登录好再加载一次。`,
    failed && `没连上：${names(failed)}。`,
  ].filter(Boolean).join('');
}

export const modelMissing = /issue with the selected model/;

function turnErrorReason(error: string): string {
  const status = Number(/^\s*(\d{3})(?::|\s*\{)/.exec(error)?.[1] ?? /\((\d{3})\)/.exec(error)?.[1]);
  if (modelMissing.test(error)) return '这个模型在当前账号不可用，请改模型';
  if (status === 402 || /insufficient[_ ](?:quota|balance|funds|credit)|credit balance is too low|(?:额度|余额)(?:不足|已?用完|已?用尽|已?耗尽)/i.test(error)) return '账号额度或余额不足';
  if (status === 429 || /rate.?limit|too many requests|限流/i.test(error)) return '模型限流了';
  if ([502, 503, 504].includes(status)) return '模型服务暂时不可用，也可能是账号限流，网关没有说明';
  if (status === 401 || status === 403) return '登录失效或没有权限';
  if (status === 400) return '模型不接受这次请求';
  return '模型出错，这一轮没有完成';
}

export const turnTruncatedText = '没做完：输出到上限被截断。说一声「继续」就接着做。';

const errorNotification = (text: string) => ({
  role: 'custom', customType: 'polyforge.turn-error-notification',
  content: [{ type: 'text', text }], display: true,
  timestamp: Date.now(),
});

export const turnErrorNotice = (error: string, retries = 0) =>
  errorNotification(`${turnErrorReason(error)}${retries ? `，已重试 ${retries} 次` : ''}\n${error}`);

export const turnTruncatedNotice = () => errorNotification(turnTruncatedText);

export const isTruncationNotice = (message: { role: string; source?: string; content: readonly { type: string; text?: string }[] }) =>
  message.role === 'notice' && message.source === 'error' && message.content[0]?.text === turnTruncatedText;

export const settledEvent = (
  type: 'agent_settled' | 'prompt_done',
  { aborted, truncated }: { aborted?: boolean; truncated?: boolean },
  token?: string,
) => markTurn({
  type,
  ...(aborted !== undefined ? { aborted } : {}),
  ...(truncated ? { truncated: true } : {}),
}, token);

export const roundMark = () => ({
  role: 'custom', customType: 'polyforge.wake-notification', content: [{ type: 'text', text: '自行开始的一轮' }], display: false,
  timestamp: Date.now(),
});
