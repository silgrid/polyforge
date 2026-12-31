import { letterText } from './letter.ts';

export const handoverPrompt = `请写一份交接说明，给接手的新会话看，它看不到这里的对话。写清六件事：
1. 在做什么，做到什么算完；
2. 已经做完的：改了哪些文件、分支和工单；
3. 还没做完的，下一步做什么；
4. 定下来的事、踩过的坑、还在等谁回信；
5. 定时任务：每个写清做什么、什么时候跑，新会话要自己重建；
6. 最后在等用户回答什么：照抄那句原话，没有就写「没有」。

只写说明，不要改任何东西，也不要接着做。`;

const end = '\n\n交接说明到这里。';
const fromSession = (name: string, from: string) => `交接说明，来自上一个会话「${name}」（agent:${from}@localhost）。它已经归档，写给它的信会转给你。\n\n`;
const fromButler = '交接说明，来自上一代启动智能体。\n\n';
const oldFromButler = '交接说明，来自上一代票管家。\n\n';
const guide = (history: string) => `它的完整记录在 ${history}，一行一条 JSON，可能很大：要查原话时用 grep 或 tail，不要整份读。
先读完说明。有在等用户回答的，先把那个问题再问一遍，等用户回答，别自己往下做；没有就接着做没做完的；都没有，就用一两句话说你接上了，等用户说话。`;

/** `session`: of an ordinary session; a ticket butler's handbook says the rest. */
export function handoverText({ from, note, session }: { from: string; note: string; session?: { name: string; history: string } }): string {
  return letterText({ id: `handover:${from}`, from: `session:${from}`, source: 'system' },
    `${session ? fromSession(session.name, from) : fromButler}${note}${end}${session ? guide(session.history) : ''}`);
}

const [beforeName, afterName] = fromSession('\0', '\0').split('\0') as [string, string];
const written = new RegExp(
  `^\\[local message id=handover:(\\S+) from=session:\\1 source=system\\]\\n(?:${fromButler}|${oldFromButler}|${beforeName}([^]*?)${afterName}\\1@localhost）.*\\n\\n)([^]*?)${end}(?:它的完整记录在 .*\\n.*)?`,
  'u',
);

/** `rest`: what a ticket butler's first message holds after it. */
export function readHandover(text: string): { from: string; name?: string; note: string; rest: string } | undefined {
  const found = written.exec(text);
  if (!found) return undefined;
  const [all, from, name, note] = found as unknown as [string, string, string | undefined, string];
  return { from, ...(name !== undefined && { name }), note, rest: text.slice(all.length) };
}

/** `off`: 0 leaves the line out. */
export const handoverRanges = { handoverThreshold: { min: 50_000, max: 2_000_000 }, messages: { min: 100, max: 100_000, off: true }, megabytes: { min: 10, max: 100_000, off: true } };
type Range = { min: number; max: number; off?: boolean };
export const inRange = ({ min, max, off }: Range, value: unknown): value is number => Number.isSafeInteger(value) && ((off && value === 0) || ((value as number) >= min && (value as number) <= max));
export const rangeText = ({ min, max, off }: Range) => `请输入 ${min} 到 ${max} 之间的整数${off ? '，填 0 就不看这一条' : ''}。`;
