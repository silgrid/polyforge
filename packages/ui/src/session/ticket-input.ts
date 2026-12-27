// Who gave a step's or a ticket butler's session each of its inputs, and what it says in a line. The host writes them all
// into the session as user messages in a few fixed shapes; one it changes reads as its first line, never as nothing.
import { parseAgentAddress, readLetter } from '@polyforge/contract';
import type { Harness, Message } from '@polyforge/contract';

export type TicketInput = {
  /** 系统; another AI or person; the owner. */
  from: 'system' | 'other' | 'you';
  /** The sender, and what a system's input is about: 「系统 · 步骤交接」. */
  who: string;
  line: string;
  /** The text as the session got it, where `line` says it in other words. */
  raw?: string;
  more?: '看原文' | '看全文';
};

/** What the ticket's page knows of the steps the inputs name. */
export type TicketWords = {
  stepLabel: (id: string) => string;
  title?: string;
  /** The round the page shows for the run's turn a step was given: the run counts its decisions too. */
  roundOf?: (step: string, turn: number) => number | undefined;
  /** The ticket's members as the host lists them. */
  members?: TicketMembers;
  /** The Harness a step's session runs on. */
  harnessOf?: (session: string) => Harness | undefined;
};

/** The ticket's members by the id their letters go to: a step, or `butler`. */
export type TicketMembers = ReadonlyMap<string, string>;

const book = '## 地址簿\n\n| 成员 | 地址 | 职责 |\n| --- | --- | --- |\n';
const updated = '手册已更新：以下面这份为准，前文里的旧手册作废。\n\n', handbook = '---\nname: butler-';
const handover = '上一代管家交接：';

/** The members the address books in these texts list; a later book replaces an earlier one's rows. */
export function membersIn(texts: readonly string[]): TicketMembers {
  const members = new Map<string, string>();
  for (const text of texts) {
    const at = text.indexOf(book);
    for (const row of at < 0 ? [] : text.slice(at + book.length).split('\n')) {
      const cells = /^\| (\S+) \| (\S+) \| /.exec(row), id = cells && parseAgentAddress(cells[2])?.id;
      if (!id) break;
      members.set(id, cells[1]!);
    }
  }
  return members;
}

/** Where the address book the host wrote ends, whose last row is the butler's; undefined for a text without one. */
function bookEnd(text: string): number | undefined {
  const at = text.indexOf(book);
  const table = at < 0 ? undefined : /^(?:\|.*\n)*\| butler \| agent:\S+@localhost \| 票管家 \|(?=\n|$)/.exec(text.slice(at + book.length));
  return table ? at + book.length + table[0].length : undefined;
}

/**
 * The handbooks and the handover ahead of a butler's first input, and where that input starts. Under what somebody
 * `sent` they are told by the whole of their shape, so that words opening like them stay the sender's.
 */
function preface(text: string, sent: boolean): { parts: TicketInput[]; rest: string } {
  const parts: TicketInput[] = [];
  let rest = text;
  const take = (end: number, who: string, line: string) => {
    parts.push({ from: 'system', who: `系统 · ${who}`, line, raw: rest.slice(0, end).trimEnd(), more: '看全文' });
    rest = rest.slice(end).replace(/^\n+/, '');
  };
  const renewed = text.startsWith(updated), opens = renewed || text.startsWith(handbook), end = bookEnd(text);
  if (sent ? opens && end !== undefined : opens || text.startsWith(book)) {
    // The book ends the preface; without one, what follows is told by its shape.
    const next = end ?? text.search(/\n\n(?:上一代管家交接：\{|\{"hub":)/);
    take(next < 0 ? text.length : next, '票管家手册', renewed ? '手册更新了，前面的旧手册作废' : '手册和通讯录');
  }
  if (rest.startsWith(handover)) {
    const line = rest.split('\n', 1)[0]!;
    if (Array.isArray(parsed<{ rows?: unknown }>(line.slice(handover.length))?.rows)) take(line.length, '上一代的交接', '上一代票管家留下的记录');
  }
  return { parts, rest };
}

function parsed<T>(json: string): T | undefined {
  try { return JSON.parse(json) as T; } catch { return undefined; }
}

/** Why the host ended a step, as it writes it; a reason not listed is the failure's own words. */
const causes: Record<string, string> = {
  station_restart: '主机重启', stopped: '被停下了', aborted: '被中断了', 'delivery failed': '说明没送到',
  exit: '进程退出了', exit_other: '进程退出了', exit_host: '主机的磁盘、权限或内存出了问题', ended_without_result: '没写交接',
  exit_model_class: '模型用不了，看额度、登录和型号', rate_limited: '模型限流', upstream_transient: '模型服务临时出错',
  model_error: '模型报错', model_hung: '模型一直没有回应', harness_silent: '一直没有动静', tool_hung: '工具卡住了',
  step_timeout_long_task: '超过了时长上限', step_timeout_slow_model: '模型太慢，超过了时长上限',
  'step.overtime': '超过了时长上限', 'step.stalled': '太久没有动静',
};
const causeWords = (cause: string) => causes[cause] ?? (/^exit_\d+$/.test(cause) ? causes.exit! : cause);
type EventData = { step?: string; round?: number; cause?: string; reason?: string };
type Place = { step: string; at: string; why?: string };
/** What each event that wakes a ticket butler is about, and its sentence. */
const eventWords: Record<string, [string, (place: Place) => string]> = {
  'run.opened': ['开票', () => '票开跑了，从第一步开始。'],
  'run.recovered': ['接着跑', ({ step }) => `主机重启后接着跑${step && `，停在${step}`}。`],
  'run.resumed': ['接着跑', () => '票接着跑了。'],
  'run.stuck': ['没有进展', () => '票管家上一轮已经结束，票没有新进展。'],
  'step.handed_off': ['步骤交接', ({ at }) => `${at}交接完成。`],
  'step.ended': ['步骤结束', ({ at, why }) => `${at}没有交接就停了${why ? `：${why}` : ''}。`],
  'step.overtime': ['步骤超时', ({ at }) => `${at}超过了时长上限。`],
  'step.stalled': ['步骤太久没动静', ({ at }) => `${at}太久没有动静。`],
  'step.model_wait': ['步骤在等模型', ({ at }) => `${at}被模型限流，一直没有输出。`],
  'member.failed': ['步骤没跑成', ({ at, why }) => `${at}还没轮到就停了${why ? `：${why}` : ''}。`],
  'landing.lost': ['合并锁丢了', () => '合并锁丢了，要重新同步。'],
  'landing.granted': ['拿到合并锁', () => '轮到这张票合并了，接着同步。'],
  'tool.done': ['步骤结束', ({ at, why }) => `${at}没跑完${why ? `：${why}` : ''}。`],
};

const dispatched = /^(?:还没正式轮到你，是 (\S+) 的消息叫醒了你。\n\n)?(?:Language: .*\n\n)?\S+ · (\S+)@(\d+)(?:\n|$)/;

/** The run's turn an input gives its step, which opens one of the step's rounds. The start of its text is enough. */
export function turnGiven(text: string): number | undefined {
  const turn = /^正式轮次 (\d+)，当前步骤 /.exec(text)?.[1] ?? dispatched.exec(text)?.[3];
  return turn === undefined ? undefined : Number(turn);
}

export function readTicketInput({ text, requestId }: Pick<Message, 'text' | 'requestId'>, words: TicketWords, members: TicketMembers): TicketInput[] {
  const { parts, rest } = preface(text, requestId !== undefined);
  if (parts.length && !rest) return parts;
  return [...parts, requestId === undefined ? systemInput(rest, words) : sentInput(rest, requestId, words, members)];
}

const member = (id: string, words: TicketWords) => id === 'butler' ? '票管家' : words.stepLabel(id);

function sentInput(text: string, requestId: string, words: TicketWords, members: TicketMembers): TicketInput {
  const early = text.startsWith('还没轮到你\n'), letter = readLetter(early ? text.slice(text.indexOf('\n') + 1) : text);
  // A letter is sent under its own id; one quoted by the owner is the owner's words.
  if (letter?.id !== requestId) return { from: 'you', who: '你', line: text };
  const { from, source, sender } = letter;
  if (source !== 'system' && (from === 'owner' || from === 'user:owner@localhost')) return { from: 'you', who: '你', line: letter.text };
  const id = from.slice(from.indexOf(':') + 1).replace(/@(?:localhost|aihub)$/, ''), known = words.members?.get(id) ?? members.get(id);
  // A teammate's letter says whose it is; the owner's own sessions go by their names alone.
  const whose = sender && !sender.own && sender.owner ? `${sender.owner}的` : '';
  const who = source === 'system' ? '系统 · 通知'
    : from.startsWith('butler:') || source === 'butler' ? `${whose}票管家`
    : known !== undefined ? member(known, words)
    : from.startsWith('user:') ? from.slice('user:'.length).replace(/@.*$/, '')
    : source === 'step' ? '别的步骤'
    : sender?.name ? `${whose}会话「${sender.name}」` : whose ? `${whose}会话` : '别的会话';
  return { from: source === 'system' ? 'system' : 'other', who: `${who}${early ? ' · 还没轮到这一步' : ''}`, line: letter.text };
}

function systemInput(text: string, words: TicketWords): TicketInput {
  const { stepLabel, title, roundOf } = words;
  const round = (step: string, turn?: number) => turn === undefined ? undefined : roundOf?.(step, turn);
  const named = (step: string, turn: string) => { const n = round(step, Number(turn)); return `${stepLabel(step)}${n ? ` · 第 ${n} 轮` : ''}`; };
  const said = (about: string, line: string, more: TicketInput['more']): TicketInput =>
    ({ from: 'system', who: `系统 · ${about}`, line, ...(line === text ? {} : { raw: text, more }) });

  const up = /^正式轮次 (\d+)，当前步骤 ([^；。\s]+)(?:；管家附言：([\s\S]*?))?。(?=\n\n|$)/.exec(text);
  if (up) return said('轮到这一步', `${named(up[2]!, up[1]!)}${up[3] ? `。票管家附言：${up[3].replace(/。$/, '')}` : ''}`, '看全文');

  const dispatch = dispatched.exec(text);
  if (dispatch) {
    const [, waker, step, turn] = dispatch;
    const line = waker ? `${stepLabel(step!)} · 还没轮到，${member(waker, words)}的消息先叫醒了它` : named(step!, turn!);
    return said('派发任务', `${line}${title ? `：${title}` : ''}`, '看全文');
  }

  const list = wakes(text);
  if (list) {
    const answers = [...text.matchAll(/^# 正式答复 \S+ — \S+\n([\s\S]*?)\n冻结车道：/gm)].map(match => match[1]!);
    const rows = list.flatMap(({ kind, data = {} }): [string, string][] => {
      // The owner's answer wakes the butler as a recovered run.
      if (kind === 'run.recovered' && answers.length) return [];
      const known = eventWords[kind], step = data.step ? stepLabel(data.step) : '';
      const n = data.step ? round(data.step, data.round) : undefined, why = data.reason ?? data.cause;
      return [known ? [known[0], known[1]({ step, at: `${step || '步骤'}${n ? `第 ${n} 轮` : ''}`, why: why && causeWords(why) })] : ['事件', kind]];
    });
    rows.push(...answers.map((answer): [string, string] => ['你的正式答复', `你的正式答复：${answer}`]));
    const about = new Set(rows.map(row => row[0]));
    return said(about.size === 1 ? rows[0]![0] : `${rows.length} 件事`, rows.map(row => row[1]).join('\n'), '看原文');
  }
  return said('输入', text.trim().split('\n', 1)[0]!, '看原文');
}

/** The events a ticket butler was woken with, which open its input on a line of their own. */
function wakes(text: string): { kind: string; data?: EventData }[] | undefined {
  if (!text.startsWith('{"hub":')) return undefined;
  const events = parsed<{ events?: { kind: string; data?: EventData }[] }>(text.split('\n', 1)[0]!)?.events;
  return Array.isArray(events) && events.length && events.every(event => typeof event?.kind === 'string') ? events : undefined;
}
