// Who gave a step's or a ticket butler's session each of its inputs, and what it says in a line. The host writes them all
// into the session as user messages in a few fixed shapes; one it changes reads as its first line, never as nothing.
import { parseAgentAddress, readLetter } from '@polyforge/contract';
import type { Message } from '@polyforge/contract';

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
};

/** The ticket's members by session id: a step, or `butler`. */
export type TicketMembers = ReadonlyMap<string, string>;

const book = '## 地址簿\n\n| 成员 | 地址 | 职责 |\n| --- | --- | --- |\n';
const handover = '上一代管家交接：{';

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

/** The handbooks and the handover ahead of a butler's first input, and where that input starts. */
function preface(text: string): { parts: TicketInput[]; rest: string } {
  const parts: TicketInput[] = [];
  let rest = text;
  const take = (end: number, who: string, line: string) => {
    parts.push({ from: 'system', who: `系统 · ${who}`, line, raw: rest.slice(0, end).trimEnd(), more: '看全文' });
    rest = rest.slice(end).replace(/^\n+/, '');
  };
  const updated = text.startsWith('手册已更新：');
  if (updated || text.startsWith('---\nname: butler-') || text.startsWith(book)) {
    const at = text.indexOf(book);
    // The book ends the preface; without one, what follows is told by its shape.
    const table = at < 0 ? undefined : /^(?:\|.*(?:\n|$))*/.exec(text.slice(at + book.length))![0].length + at + book.length;
    const next = table ?? text.search(/\n\n(?:上一代管家交接：\{|\{"hub":|\[local message id=)/);
    take(next < 0 ? text.length : next, '票管家手册', updated ? '手册更新了，前面的旧手册作废' : '手册和通讯录');
  }
  if (rest.startsWith(handover)) {
    const end = rest.indexOf('\n');
    take(end < 0 ? rest.length : end, '上一代的交接', '上一代票管家留下的记录');
  }
  return { parts, rest };
}

const causes: Record<string, string> = {
  station_restart: '主机重启', exit_other: '进程退出了', ended_without_result: '没写交接', 'delivery failed': '说明没送到',
};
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
  'tool.done': ['步骤结束', ({ at, why }) => `${at}没跑完${why ? `：${why}` : ''}。`],
};

export function readTicketInput({ text, requestId }: Pick<Message, 'text' | 'requestId'>, words: TicketWords, members: TicketMembers): TicketInput[] {
  const { parts, rest } = preface(text);
  if (parts.length && !rest) return parts;
  return [...parts, requestId === undefined ? systemInput(rest, words) : sentInput(rest, words, members)];
}

const member = (id: string, words: TicketWords) => id === 'butler' ? '票管家' : words.stepLabel(id);

function sentInput(text: string, words: TicketWords, members: TicketMembers): TicketInput {
  const early = text.startsWith('还没轮到你\n'), letter = readLetter(early ? text.slice(text.indexOf('\n') + 1) : text);
  if (!letter) return { from: 'you', who: '你', line: text };
  const { from, source } = letter;
  if (source !== 'system' && (from === 'owner' || from === 'user:owner@localhost')) return { from: 'you', who: '你', line: letter.text };
  const known = members.get(from.slice(from.indexOf(':') + 1).replace(/@localhost$/, ''));
  const who = source === 'system' ? '系统 · 通知'
    : from.startsWith('butler:') || source === 'butler' ? '票管家'
    : known !== undefined ? member(known, words)
    : from.startsWith('user:') ? from.slice('user:'.length).replace(/@.*$/, '')
    : source === 'step' ? '别的步骤' : '别的会话';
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

  const dispatch = /^(?:还没正式轮到你，是 (\S+) 的消息叫醒了你。\n\n)?(?:Language: .*\n\n)?\S+ · (\S+)@(\d+)(?:\n|$)/.exec(text);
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
      return [known ? [known[0], known[1]({ step, at: `${step || '步骤'}${n ? `第 ${n} 轮` : ''}`, why: why && (causes[why] ?? why) })] : ['事件', kind]];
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
  try {
    const { events } = JSON.parse(text.split('\n', 1)[0]!) as { events?: { kind: string; data?: EventData }[] };
    return events?.length && events.every(event => typeof event.kind === 'string') ? events : undefined;
  } catch { return undefined; }
}
