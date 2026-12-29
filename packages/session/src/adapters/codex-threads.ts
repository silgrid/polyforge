import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { write } from '@polyforge/kernel';
import { codexCall } from '../codex-rpc.ts';
import { forkPreview } from './pi-fork.ts';

const file = 'codex-session.json';
const timeoutMs = 30_000;
/** A page holds whole turns, each with the output of its commands, and must stay under the line limit. */
const pageTurns = 10;

type TurnRow = { id: string; items: { type: string; content?: { type: string; text?: string }[] }[] };
export type CodexAnchor = { entryId: string; before?: string; steered: boolean; text: string; imageCount: number };

/** Codex keeps a thread only from its first turn on, so a session is given one here no earlier. */
export const codexThread = async (stateDir: string): Promise<string | undefined> => (await kept(stateDir))?.threadId;
export const codexTranscript = async (stateDir: string): Promise<string | undefined> => (await kept(stateDir))?.path;

async function kept(stateDir: string): Promise<{ threadId: string; path?: string } | undefined> {
  try { return JSON.parse(await readFile(join(stateDir, file), 'utf8')) as { threadId: string; path?: string }; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

export const saveCodexThread = (stateDir: string, threadId: string, path?: string): void =>
  write(join(stateDir, file), Buffer.from(JSON.stringify({ version: 1, threadId, path })), 0o600);

/** Every message the user sent, with the turn it opened or was put into. */
export function codexAnchors(binary: string, threadId: string): Promise<CodexAnchor[]> {
  return codexCall(binary, async rpc => {
    const anchors: CodexAnchor[] = [];
    let before: string | undefined;
    let cursor: string | null = null;
    do {
      const page: { data: TurnRow[]; nextCursor: string | null } = await rpc.call('thread/turns/list',
        { threadId, cursor, limit: pageTurns, sortDirection: 'asc', itemsView: 'full', deferImages: true });
      for (const { id, items } of page.data) {
        const sent = items.filter(item => item.type === 'userMessage');
        for (const [index, { content = [] }] of sent.entries()) {
          const text = content.flatMap(block => block.type === 'text' ? [block.text!] : []);
          const { length: imageCount } = content.filter(({ type }) => type === 'image');
          anchors.push({ entryId: id, before, steered: index > 0, ...forkPreview(text.map(text => ({ type: 'text' as const, text }))), imageCount });
        }
        before = id;
      }
      cursor = page.nextCursor;
    } while (cursor);
    return anchors;
  }, { timeoutMs });
}

/** `keep` gets the new thread's id; when it fails, the thread goes again. */
export function forkCodexThread<T>(binary: string, threadId: string, lastTurnId: string, keep: (threadId: string) => T): Promise<T> {
  return codexCall(binary, async rpc => {
    const { thread } = await rpc.call<{ thread: { id: string } }>('thread/fork', { threadId, lastTurnId, excludeTurns: true });
    try { return keep(thread.id); }
    catch (error) {
      await rpc.call('thread/delete', { threadId: thread.id });
      throw error;
    }
  }, { timeoutMs });
}

export async function deleteCodexThread(binary: string, threadId: string): Promise<void> {
  await codexCall(binary, rpc => rpc.call('thread/delete', { threadId }), { timeoutMs });
}
