import { parseAgentAddress, readHandover, readLetter, runnerName, writtenWords } from '@polyforge/contract';
import type { Harness, Message } from '@polyforge/contract';

export type TicketInput = {
  from: 'system' | 'other' | 'you';
  who: string;
  line: string;
  raw?: string;
  more?: '查看原文' | '查看全文';
  note?: true;
  letter?: true;
  about?: { wi: string; run: boolean };
};

export type TicketWords = {
  stepLabel: (id: string) => string;
  title?: string;
  roundOf?: (step: string, turn: number) => number | undefined;
  members?: TicketMembers;
  runner?: string;
  run?: boolean;
  harnessOf?: (session: string) => Harness | undefined;
};

type Letter = NonNullable<ReturnType<typeof readLetter>>;
export type TicketMembers = ReadonlyMap<string, string>;

const book = '## 地址簿\n\n| 成员 | 地址 | 职责 |\n| --- | --- | --- |\n';
const updated = '手册已更新：以下面这份为准，前文里的旧手册作废。\n\n', handbook = '---\nname: butler-';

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

function bookEnd(text: string): number | undefined {
  const at = text.indexOf(book);
  const table = at < 0 ? undefined : /^(?:\|.*\n)*\| butler \| agent:\S+@localhost \| (?:启动智能体|票管家|执行者) \|(?=\n|$)/.exec(text.slice(at + book.length));
  return table ? at + book.length + table[0].length : undefined;
}

const runnerIn = ({ runner = runnerName() }: TicketWords) => runner;

function preface(text: string, sent: boolean, runner: string, run = false): { parts: TicketInput[]; rest: string } {
  const parts: TicketInput[] = [];
  let rest = text;
  const take = (end: number, who: string, line: string) => {
    parts.push({ from: 'system', who: `系统 · ${who}`, line, raw: rest.slice(0, end).trimEnd(), more: '查看全文' });
    rest = rest.slice(end).replace(/^\n+/, '');
  };
  const renewed = text.startsWith(updated);
  const end = bookEnd(text);
  const opens = renewed || text.startsWith(handbook) || (run && end !== undefined);
  if (sent ? opens && end !== undefined : opens || text.startsWith(book)) {
    const next = end ?? text.search(/\n\n(?:\[local message id=handover:|\{"hub":)/);
    take(next < 0 ? text.length : next, `${runner}手册`, renewed ? '手册更新了，前面的旧手册作废' : '手册和通讯录');
  }
  const note = readHandover(rest);
  if (!note) return { parts, rest };
  return { parts: [...parts, handoverInput(rest.slice(0, rest.length - note.rest.length), note, runner)], rest: note.rest.replace(/^\n+/, '') };
}

const handoverInput = (raw: string, { name, note }: NonNullable<ReturnType<typeof readHandover>>, runner: string): TicketInput =>
  ({ from: 'system', who: `交接说明 · 来自${name === undefined ? `上一代${runner}` : `「${name}」`}`, line: note, raw, note: true });

export function plainInput(text: string, words: TicketWords, members: TicketMembers): TicketInput {
  const handover = readHandover(text);
  return handover ? handoverInput(text, handover, runnerIn(words)) : letterInput(readLetter(text)!, words, members);
}

function parsed<T>(json: string): T | undefined {
  try { return JSON.parse(json) as T; } catch { return undefined; }
}

const causes: Record<string, string> = {
  station_restart: '主机重启', stopped: '已停止', aborted: '已中断', 'delivery failed': '说明未送达',
  exit: '进程退出了', exit_other: '进程退出了', exit_host: '主机的磁盘、权限或内存出了问题', ended_without_result: '未写交接',
  exit_model_class: '模型不可用，请检查额度、登录和型号', rate_limited: '模型限流', upstream_transient: '模型服务临时出错',
  model_error: '模型报错', model_hung: '模型一直没有回应', harness_silent: '一直没有动静', tool_hung: '工具卡住了',
  step_timeout_long_task: '超过了时长上限', step_timeout_slow_model: '模型太慢，超过了时长上限',
  'step.overtime': '超过了时长上限', no_result: '没交结果就退出了', script_error: '脚本报错了', 'step.stalled': '太久没有动静',
  output_truncated: '输出到上限被截断',
};
export const causeWords = (cause: string) => causes[cause] ?? (/^exit_\d+$/.test(cause) ? causes.exit! : cause);
type EventData = { step?: string; round?: number; cause?: string; reason?: string; result?: string };
type Place = { step: string; at: string; why?: string; ended: string; runner: string };
export const scriptWords = (result?: string, cause?: string) => (!cause && { done: '已完成', fail: '失败', ask: '停下来问' }[result ?? '']) || '未完成';
const eventWords: Record<string, [string, (place: Place) => string]> = {
  'run.opened': ['执行', () => '已开始执行，从第一步开始。'],
  'run.recovered': ['继续', ({ step }) => `主机重启后继续执行${step && `，停在${step}`}。`],
  'run.resumed': ['继续', () => '已继续执行。'],
  'run.stuck': ['没有进展', ({ runner }) => `${runner}上一轮已经结束，没有新进展。`],
  'step.handed_off': ['步骤交接', ({ at }) => `${at}交接完成。`],
  'step.ended': ['步骤结束', ({ at, why }) => `${at}未交接就停了${why ? `：${why}` : ''}。`],
  'step.overtime': ['步骤超时', ({ at }) => `${at}超过了时长上限。`],
  'step.stalled': ['步骤太久没动静', ({ at }) => `${at}太久没有动静。`],
  'step.model_wait': ['步骤在等模型', ({ at }) => `${at}被模型限流，一直没有输出。`],
  'member.failed': ['步骤失败', ({ at, why }) => `${at}尚未轮到就停了${why ? `：${why}` : ''}。`],
  'landing.lost': ['合并锁丢了', () => '合并锁丢了，要重新同步。'],
  'landing.granted': ['拿到合并锁', () => '轮到这张工单合并了，接着同步。'],
  'tool.done': ['步骤结束', ({ at, why, ended }) => `${at}${ended}${why ? `：${why}` : ''}`.replace(/[^。？！.?!]$/, '$&。')],
};

const dispatched = /^(?:还没正式轮到你，是 (\S+) 的消息叫醒了你。\n\n)?(?:Language: .*\n\n)?\S+ · (\S+)@(\d+)(?:\n|$)/;
const runnerNote = /^(?:启动智能体|管家|执行者)附言：([\s\S]+)$/;

export function turnGiven(text: string): number | undefined {
  if (runnerNote.test(text)) return undefined;
  const turn = /^正式轮次 (\d+)，当前步骤 /.exec(text)?.[1] ?? dispatched.exec(text)?.[3];
  return turn === undefined ? undefined : Number(turn);
}

export function readTicketInput({ text, requestId }: Pick<Message, 'text' | 'requestId'>, words: TicketWords, members: TicketMembers): TicketInput[] {
  const { parts, rest } = preface(text, requestId !== undefined, runnerIn(words), Boolean(words.run));
  if (parts.length && !rest) return parts;
  return [...parts, requestId === undefined ? systemInput(rest, words) : sentInput(rest, requestId, words, members)];
}

const member = (id: string, words: TicketWords) => id === 'butler' ? runnerIn(words) : words.stepLabel(id);

function sentInput(text: string, requestId: string, words: TicketWords, members: TicketMembers): TicketInput {
  const early = text.startsWith('还没轮到你\n'), letter = readLetter(early ? text.slice(text.indexOf('\n') + 1) : text);
  return letter?.id === requestId ? letterInput(letter, words, members, early) : { from: 'you', who: '你', line: text };
}

const reported = /^(?:(?:result|stopped):(run_\d+)(?::\d+)?|result:([^:\s]+):\d+|start:([^:\s]+):\S+)$/u;

export function letterInput(letter: Letter, words: TicketWords, members: TicketMembers, early = false): TicketInput {
  const { from, sender } = letter, text = writtenWords(letter), source = /^(?:came|passed):/.test(letter.id) ? undefined : letter.source;
  if (source !== 'system' && (from === 'owner' || from === 'user:owner@localhost')) return { from: 'you', who: '你', line: text };
  const id = from.slice(from.indexOf(':') + 1).replace(/@(?:localhost|aihub)$/, ''), known = words.members?.get(id) ?? members.get(id);
  const whose = sender && !sender.own && sender.owner ? `${sender.owner}的` : '';
  const who = source === 'system' ? '系统 · 通知'
    : from.startsWith('butler:') || source === 'butler' ? `${whose}${runnerIn(words)}`
    : known !== undefined ? member(known, words)
    : from.startsWith('user:') ? from.slice('user:'.length).replace(/@.*$/, '')
    : source === 'step' ? '其他步骤'
    : sender?.name ? `${whose}会话「${sender.name}」` : whose ? `${whose}会话` : '其他会话';
  const [, run, ticket, unstarted] = source === 'system' ? reported.exec(letter.id) ?? [] : [], about = run ?? ticket ?? unstarted;
  return { from: source === 'system' ? 'system' : 'other', who: `${who}${early ? ' · 还没轮到这一步' : ''}`, line: text, letter: true,
    ...(about && { about: { wi: about, run: !unstarted } }) };
}

function systemInput(text: string, words: TicketWords): TicketInput {
  const { stepLabel, title, roundOf } = words;
  const round = (step: string, turn?: number) => turn === undefined ? undefined : roundOf?.(step, turn);
  const named = (step: string, turn: string) => { const n = round(step, Number(turn)); return `${stepLabel(step)}${n ? ` · 第 ${n} 轮` : ''}`; };
  const said = (about: string, line: string, more: TicketInput['more']): TicketInput =>
    ({ from: 'system', who: `系统 · ${about}`, line, ...(line === text ? {} : { raw: text, more }) });

  const up = /^正式轮次 (\d+)，当前步骤 ([^；。\s]+)(?:；(?:启动智能体|管家|执行者)附言：([\s\S]*?))?。(?=\n\n|$)/.exec(text);
  if (up) return said('轮到这一步', `${named(up[2]!, up[1]!)}${up[3] ? `。${runnerIn(words)}附言：${up[3].replace(/。$/, '')}` : ''}`, '查看全文');

  const note = runnerNote.exec(text);
  if (note) return { from: 'system', who: `系统 · ${runnerIn(words)}附言`, line: note[1]! };

  const dispatch = dispatched.exec(text);
  if (dispatch) {
    const [, waker, step, turn] = dispatch;
    const line = waker ? `${stepLabel(step!)} · 还没轮到，${member(waker, words)}的消息先叫醒了它` : named(step!, turn!);
    return said('派发任务', `${line}${title ? `：${title}` : ''}`, '查看全文');
  }

  const list = wakes(text);
  if (list) {
    const answers = [...text.matchAll(/^# 正式答复 \S+ — \S+\n([\s\S]*?)\n冻结车道：/gm)].map(match => match[1]!);
    const rows = list.flatMap(({ kind, data = {} }): [string, string][] => {
      if (kind === 'run.recovered' && answers.length) return [];
      const known = eventWords[kind], step = data.step ? stepLabel(data.step) : '';
      const n = data.step ? round(data.step, data.round) : undefined, why = data.reason ?? data.cause;
      return [known ? [known[0], known[1]({ runner: runnerIn(words), step, at: `${step || '步骤'}${n ? `第 ${n} 轮` : ''}`, why: why && causeWords(why), ended: scriptWords(data.result, data.cause) })] : ['事件', kind]];
    });
    rows.push(...answers.map((answer): [string, string] => ['你的正式答复', `你的正式答复：${answer}`]));
    const about = new Set(rows.map(row => row[0]));
    return said(about.size === 1 ? rows[0]![0] : `${rows.length} 件事`, rows.map(row => row[1]).join('\n'), '查看原文');
  }
  return said('输入', text.trim().split('\n', 1)[0]!, '查看原文');
}

function wakes(text: string): { kind: string; data?: EventData }[] | undefined {
  if (!text.startsWith('{"hub":')) return undefined;
  const events = parsed<{ events?: { kind: string; data?: EventData }[] }>(text.split('\n', 1)[0]!)?.events;
  return Array.isArray(events) && events.length && events.every(event => typeof event?.kind === 'string') ? events : undefined;
}
