import { harnessLabel, readLetter, type Agent } from '@polyforge/contract';
import { utf8Prefix } from '@polyforge/kernel';
import { rulesOf, sessionRules } from '../adapters/session-rules.ts';
import type { Carried, Harness, Session, SessionStore } from '../store.ts';

const most = 64 * 1024;
/** Linux takes no argument over 128 KB, and an agent added later makes the rules longer. */
const mostWithRules = 120 * 1024;
const writes = /^(?:write|edit|multiedit|notebookedit)$/i;
/** What is left when nothing else has room. */
const bare: Carried = { said: [], records: [], files: [], short: true };
const mark = '\n…（后面略）';

const bytes = (text: string) => Buffer.byteLength(text);
const cut = (text: string, limit: number) => bytes(text) <= limit ? text : utf8Prefix(text, limit - bytes(mark)) + mark;
function within(rows: string[], room: number): string[] {
  return rows.filter(row => (room -= bytes(row) + 1) >= 0);
}
/** No argument of a process holds a zero byte. */
const clean = (text: string) => text.replaceAll('\0', '␀');

export const carriedText = ({ records, files, command, stopped, said, short }: Carried) => [
  '这个会话中途换了 Harness，还是同一个会话，由你接着做。' + (said.length ? '下面是换之前的对话；工具的输出、思考和图片没有带。' : '之前的对话没有带。'),
  ...stopped?.length ? [`换的时候停掉了下面这些后台任务和定时任务，后文说它们还在跑的已经过时：\n${stopped.join('\n')}`] : [],
  ...records.length ? [`完整记录在下面的文件里，最近的在前，一行一条 JSON，可能很大：要查原话时用 grep 或 tail，不要整份读。\n${records.join('\n')}`] : [],
  ...files.length ? [`改过的文件，最近的在前：\n${files.join('\n')}`] : [],
  ...command ? [`最近一条命令和它的结果：\n${command}`] : [],
  ...short && said.length ? ['对话太长，没有全带：用户说过的话先放，再放最近的回答和来信；太长的一条只留开头。缺的到记录里查。'] : [],
  ...said.map(({ text }) => text)].join('\n\n');

/** What goes along to `to`, whose rules are in the same argument, these agents among them. Nothing when they leave no room for any. */
export function carry(store: SessionStore, old: Session, to: Harness, agents?: Agent[], ended: string[] = []): Carried | undefined {
  const stretches = store.stretches(old.id).map(id => store.sessions.get(id)!), { carried: before } = stretches.at(-1)!;
  const files = new Set(before?.files.toReversed()), said = [...before?.said ?? []];
  let command = before?.command;
  for (const row of store.history(old.id, Infinity).messages) {
    if (!('role' in row)) {
      const { args = {}, toolName } = row, path = [args.file_path, args.path, args.notebook_path].find(value => typeof value === 'string');
      if (!row.ended) continue;
      if (path && !row.isError && (row.diff || writes.test(toolName))) {
        files.delete(`- ${path}`);
        files.add(`- ${path}`);
      }
      if (typeof args.command === 'string') command = clean(`${args.command}\n${row.output ?? ''}`);
    } else if (row.role !== 'notice') {
      const text = clean(row.content.flatMap(block => block.type === 'text' ? [block.text] : block.type === 'image' ? ['[图片]'] : []).join('\n'));
      const own = row.role === 'user' && (readLetter(text)?.source ?? 'user') === 'user';
      if (text) said.push({ own, text: `${row.role === 'assistant' ? `回答（${harnessLabel(row.harness ?? old.harness)}）` : own ? '用户' : '来信'}：\n${text}` });
    }
  }
  const limit = Math.max(0, Math.min(most, mostWithRules - bytes(sessionRules(undefined, old.agent?.prompt, rulesOf(to), agents, mark)) + bytes(mark))), fits = (one: Carried) => bytes(carriedText(one)) <= limit;
  const records = [...stretches.map(({ id, harness }) => `- ${store.historyFile(id)}（${harnessLabel(harness)}）`), ...before?.records ?? []], recent = [...files].reverse(), stopped = [...ended.map(clean), ...old.carried?.stopped ?? []];
  const all: Carried = { said, records, files: recent, ...(command && { command: cut(command, limit / 16) }), ...(stopped.length && { stopped: within(stopped, limit / 16) }), ...(before?.short && { short: true }) };
  const less = { ...all, records: within(records, limit / 8), files: within(recent, limit / 16) }, whole = [all, less].find(fits);
  if (whole) return whole;
  let room = limit + 2 - bytes(carriedText({ ...less, said: [{ own: true, text: '' }], short: true }));
  const latest = said.map(({ own, text }) => ({ own, text: cut(text, limit / 4) })).reverse(), own = latest.filter(row => row.own), kept = new Set<typeof said[number]>();
  for (const row of [...own.slice(-1), ...own, ...latest.filter(row => !row.own)]) {
    if (kept.has(row)) continue;
    const size = bytes(row.text) + 2;
    if (size > room) {
      if (row.own) continue;
      break;
    }
    kept.add(row);
    room -= size;
  }
  return [{ ...less, short: true, said: latest.filter(row => kept.has(row)).reverse() }, bare].find(fits);
}
