import { readLetter } from '@polyforge/contract';
import type { HistoryNotice, Message } from '@polyforge/contract';
import { formatDuration } from '../kit/format.ts';

/** The words are the Claude adapter's (wakeNotice) and the Pi extensions' (bgTaskNotificationText, notificationText). */
export type ParsedNotice =
  | { kind: 'compaction' }
  | {
    kind: 'task' | 'agent';
    id: string;
    status: 'completed' | 'failed' | 'stopped';
    command?: string;
    label?: string;
    profile?: string;
    reason?: string;
    exitCode?: number;
    signal?: string;
    durationMs?: number;
    output?: string;
    more?: string;
  };

const head = /^Background (task|agent) `([^`\n]+)`(?: \(([^)\n]*)\))? (completed|succeeded|failed|stopped|was stopped|killed)(?:: (.*))?$/;
const statuses = { completed: 'completed', succeeded: 'completed', failed: 'failed', stopped: 'stopped', 'was stopped': 'stopped', killed: 'stopped' } as const;
const tail = /^(?:duration (\d+(?:\.\d+)?)s|exit code (-?\d+)|signal (\w+)|(?:log|transcript): (.+))$/;

export function parseNotice(text: string): ParsedNotice | undefined {
  if (text.trim() === '上下文已压缩') return { kind: 'compaction' };
  const [first, details = '', ...rest] = text.split('\n');
  const top = head.exec(first);
  if (!top) return;
  const [, kind, id, profile, verb, after] = top;
  const parsed: Extract<ParsedNotice, { id: string }> = { kind: kind as 'task' | 'agent', id, status: statuses[verb as keyof typeof statuses] };
  if (profile) parsed.profile = profile;
  if (after) parsed[kind === 'agent' ? 'label' : 'reason'] = after.trim();
  const fields = details.split(' · ');
  for (let field = fields.at(-1); field !== undefined && fields.length; field = fields.at(-1)) {
    const match = tail.exec(field);
    if (!match) break;
    fields.pop();
    const [, seconds, code, signal, output] = match;
    if (seconds !== undefined) parsed.durationMs = Math.round(Number(seconds) * 1_000);
    if (code !== undefined) parsed.exitCode = Number(code);
    if (signal !== undefined) parsed.signal = signal;
    if (output !== undefined) parsed.output = output;
  }
  const lead = fields.join(' · ');
  if (lead.startsWith('command: ')) parsed.command = lead.slice('command: '.length);
  else if (lead.startsWith('monitor: ')) parsed.label = lead.slice('monitor: '.length);
  else if (lead) return;
  const more = rest.join('\n').trim();
  if (more) parsed.more = more;
  return parsed;
}

export function noticeState(notice: Extract<ParsedNotice, { id: string }>): string {
  if (notice.status === 'completed') return '已完成';
  if (notice.status === 'stopped') return '已停止';
  return notice.exitCode !== undefined && notice.exitCode !== 0 ? `失败（退出码 ${notice.exitCode}）` : '失败';
}

export const noticeTime = (notice: Extract<ParsedNotice, { id: string }>) =>
  notice.durationMs !== undefined ? formatDuration(notice.durationMs) : undefined;

export type StartedNotice = HistoryNotice & { session?: string };
/** The words are packages/messaging/src/hand-back.ts's and packages/session/src/service/model-chain.ts's. */
const cutShort = /^(?:(被停止了，没做完。)|出错停下了：|主机中途退出，没做完。|会话已(?:归档|删除)，没做完。|任务没送进去：|几个模型都用不了：|[^\n：]+：[^]*\n没有换模型：)/;

export function resultNotice({ role, text, entryId, requestId, timestamp }: Message, started: ReadonlyMap<string, string>): StartedNotice | undefined {
  const letter = role === 'user' ? readLetter(text) : undefined;
  const id = letter?.id.startsWith('result:') ? letter.from.replace(/^session:|@localhost$/gu, '') : '', title = started.get(id);
  if (!letter || title === undefined) return;
  const cuts = letter.text.split(/^第 \d+ 件：/mu).flatMap(part => { const cut = cutShort.exec(part); return cut ? [cut] : []; });
  const status = !cuts.length ? 'completed' : cuts.some(cut => !cut[1]) ? 'failed' : 'stopped';
  return { entryId: entryId ?? requestId ?? letter.id, source: 'subagent', session: id, timestamp, text: `Background agent \`${id}\` ${status}: ${title.replace(/\s+/gu, ' ')}\n\n${letter.text}` };
}
