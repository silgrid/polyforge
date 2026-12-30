import { harnessLabel, readLetter } from '@polyforge/contract';
import { utf8Prefix } from '@polyforge/kernel';
import type { Session, SessionStore } from '../store.ts';

const most = 64 * 1024;
/** Linux takes no argument over 128 KB, and an agent added later makes the rules longer. */
const mostWithRules = 120 * 1024;
const writes = /^(?:write|edit|multiedit|notebookedit)$/i;
const missing = '对话太长，没有全带：用户说过的话先放，再放最近的回答和来信；太长的一条只留开头。缺的到记录里查。';

const size = (text: string) => Buffer.byteLength(text) + 2;
const cut = (text: string, limit: number) => size(text) <= limit ? text : `${utf8Prefix(text, limit)}\n…（后面略）`;

/** The conversation so far, for the harness that goes on with it; `rules` go in the same argument. */
export function carry(store: SessionStore, old: Session, rules: string): string {
  const stretches = store.stretches(old.id).map(id => store.sessions.get(id)!), files = new Set<string>();
  const before = stretches.at(-1)!.carried;
  let said = before ? [{ own: false, text: before }] : [], command: string | undefined;
  for (const row of store.history(old.id, Infinity).messages) {
    if (!('role' in row)) {
      const { args = {}, toolName } = row, path = [args.file_path, args.path, args.notebook_path].find(value => typeof value === 'string');
      if (!row.ended) continue;
      if (path && !row.isError && (row.diff || writes.test(toolName))) files.add(path as string);
      if (typeof args.command === 'string') command = `${args.command}\n${row.output ?? ''}`;
    } else if (row.role !== 'notice') {
      const text = row.content.flatMap(block => block.type === 'text' ? [block.text] : block.type === 'image' ? ['[图片]'] : []).join('\n');
      const own = row.role === 'user' && (readLetter(text)?.source ?? 'user') === 'user';
      if (text) said.push({ own, text: `${row.role === 'assistant' ? `回答（${harnessLabel(row.harness ?? old.harness)}）` : own ? '用户' : '来信'}：\n${text}` });
    }
  }
  const head = ['这个会话中途换了 Harness，还是同一个会话，由你接着做。下面是换之前的对话；工具的输出、思考和图片没有带。',
    `完整记录在下面的文件里，一行一条 JSON，可能很大：要查原话时用 grep 或 tail，不要整份读。\n${stretches.map(({ id, harness }) => `- ${store.historyFile(id)}（${harnessLabel(harness)}）`).join('\n')}`,
    ...files.size ? [`改过的文件：\n${[...files].slice(-60).map(path => `- ${path}`).join('\n')}`] : [],
    ...command ? [`最近一条命令和它的结果：\n${cut(command, 4096)}`] : []].join('\n\n');
  const limit = Math.min(most, mostWithRules - Buffer.byteLength(rules));
  let room = limit - size(head) - size(missing);
  if (said.reduce((sum, { text }) => sum + size(text), 0) <= room) return [head, ...said.map(({ text }) => text)].join('\n\n');
  said = said.map(({ own, text }) => ({ own, text: cut(text, limit / 4) }));
  const latest = said.toReversed(), own = latest.filter(row => row.own), kept = new Set<typeof said[number]>();
  for (const row of [...own.slice(-1), ...own, ...latest.filter(row => !row.own)]) {
    if (kept.has(row)) continue;
    if (size(row.text) > room) {
      if (row.own) continue;
      break;
    }
    kept.add(row);
    room -= size(row.text);
  }
  return [head, missing, ...said.flatMap(row => kept.has(row) ? [row.text] : [])].join('\n\n');
}
