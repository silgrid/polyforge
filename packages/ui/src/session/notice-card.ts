import { formatDuration } from '../kit/format.ts';

/**
 * What a notice row says, read from its words: the one place that knows how the Claude adapter (wakeNotice) and the Pi
 * extensions (bgTaskNotificationText, notificationText) word background work that ended, and a compaction. Words no
 * rule here knows read as none: the card then shows them as they are.
 */
export type ParsedNotice =
  | { kind: 'compaction' }
  | {
    kind: 'task' | 'agent';
    id: string;
    status: 'completed' | 'failed' | 'stopped';
    /** A command's own line, or what a monitor or a sub-agent was asked to do. */
    command?: string;
    label?: string;
    /** A Pi sub-agent's profile. */
    profile?: string;
    /** Why it failed, when the words say. */
    reason?: string;
    exitCode?: number;
    signal?: string;
    durationMs?: number;
    /** Where its output is: a Pi command's log, a Pi sub-agent's transcript. */
    output?: string;
    /** The rest of the words: a Pi sub-agent's error and result. */
    more?: string;
  };

const head = /^Background (task|agent) `([^`\n]+)`(?: \(([^)\n]*)\))? (completed|succeeded|failed|stopped|was stopped|killed)(?:: (.*))?$/;
const statuses = { completed: 'completed', succeeded: 'completed', failed: 'failed', stopped: 'stopped', 'was stopped': 'stopped', killed: 'stopped' } as const;
// A details line's fields after its first (`command: …`), from its end: a command may hold 「 · 」 itself.
const tail = /^(?:duration (\d+(?:\.\d+)?)s|exit code (-?\d+)|signal (\w+)|(?:log|transcript): (.+))$/;

export function parseNotice(text: string): ParsedNotice | undefined {
  if (text.trim() === '上下文已压缩') return { kind: 'compaction' };
  const [first, details = '', ...rest] = text.split('\n');
  const top = head.exec(first);
  if (!top) return;
  const [, kind, id, profile, verb, after] = top;
  const parsed: Extract<ParsedNotice, { id: string }> = { kind: kind as 'task' | 'agent', id, status: statuses[verb as keyof typeof statuses] };
  if (profile) parsed.profile = profile;
  // A sub-agent's head names what it was asked to do; a command's names why it failed.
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

/** A parsed notice's state as a card names it: 已完成, 失败 (with its exit code), 已停止. */
export function noticeState(notice: Extract<ParsedNotice, { id: string }>): string {
  if (notice.status === 'completed') return '已完成';
  if (notice.status === 'stopped') return '已停止';
  return notice.exitCode !== undefined && notice.exitCode !== 0 ? `失败（退出码 ${notice.exitCode}）` : '失败';
}

/** Its time as the page writes times: 「8 分 37 秒」. */
export const noticeTime = (notice: Extract<ParsedNotice, { id: string }>) =>
  notice.durationMs !== undefined ? formatDuration(notice.durationMs) : undefined;
