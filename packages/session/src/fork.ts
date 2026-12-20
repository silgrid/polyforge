import { readFile, rm } from 'node:fs/promises';
import { ClaudeForkError, claudeRewindPoint, forkClaudeSession, listClaudeForkEntries } from './adapters/claude-fork.ts';
import { PiForkError, forkPiSession, forkPreview, listPiForkAnchors, rewindPiSession } from './adapters/pi-fork.ts';
import { object as record } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';

import { projectMessage, spoken } from './store.ts';
import type { MessageProjection, Session, SessionStore } from './store.ts';

type Anchor = { entryId: string; text: string; imageCount: number };

function anchorMissing(): PfError {
  return failure(404, 'Fork point was not found on the active branch.', { accepted: false });
}

function nativeError(error: unknown): unknown {
  if (error instanceof PiForkError) {
    if (error.code === 'anchor-not-found' || error.code === 'source-missing') return anchorMissing();
    if (error.code === 'source-incompatible') return failure(409, 'Session transcript cannot be safely forked.', { accepted: false });
  }
  if (error instanceof ClaudeForkError) {
    if (error.code === 'invalid-entry' || error.code === 'invalid-input') return anchorMissing();
    if (error.code === 'invalid-transcript' || error.code === 'unsafe-prefix') {
      return failure(409, 'Session transcript cannot be safely forked.', { accepted: false });
    }
  }
  return error;
}

async function listForkAnchors(store: SessionStore, session: Session): Promise<Anchor[]> {
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  try {
    if (session.harness === 'pi') return listPiForkAnchors(source);
    return (await listClaudeForkEntries(source)).map(({ entryId, content }) => ({ entryId, ...forkPreview(content) }));
  } catch (error) { throw nativeError(error); }
}

/**
 * The native prompt behind history row `rowId`, a user message. The native prompts on the active branch line up with the
 * projected ones from the start (a fork or a rewind keeps both on the same prefix). Every prompt up to the row must have
 * the same preview as its native counterpart: a projected prompt the runtime never recorded shifts the rest, and then
 * the row has no known native prompt.
 */
async function nativePrompt(store: SessionStore, session: Session, rowId: string): Promise<string> {
  const prompts = store.userRows(session.id, rowId);
  if (!prompts) throw anchorMissing();
  const anchors = await listForkAnchors(store, session);
  if (anchors.length < prompts.length || prompts.some((message, index) => {
    const { text, imageCount } = forkPreview(spoken(message));
    return anchors[index].text !== text || anchors[index].imageCount !== imageCount;
  })) throw anchorMissing();
  return anchors[prompts.length - 1].entryId;
}

/**
 * 「从此处编辑」: moves the session's native branch to before the prompt of history row `rowId`; the caller has stopped
 * the runtime. Pi's move is written at once and the history projection is cut with it. Claude's takes effect when the
 * runtime starts with a truncating resume at `resumeAt` and records the next prompt; the caller cuts the projection then.
 */
export async function rewindSession(store: SessionStore, session: Session, rowId: string): Promise<{ resumeAt?: string }> {
  const entryId = await nativePrompt(store, session, rowId);
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  try {
    if (session.harness === 'claude') return { resumeAt: await claudeRewindPoint(source, entryId) };
    rewindPiSession(source, entryId);
  } catch (error) {
    if (error instanceof ClaudeForkError && error.code === 'unsafe-prefix') {
      throw failure(409, 'Claude 无法从这条消息续写（首条消息、压缩前的消息或未结束的工具调用），请用「新会话」。', { accepted: false });
    }
    throw nativeError(error);
  }
  if (!store.truncateHistory(session.id, rowId)) store.update(session, { firstMessage: undefined });
  return {};
}

/** A new session holding the history before the prompt of history row `rowId`. */
export async function forkSession(store: SessionStore, session: Session, rowId: string, verify: () => void): Promise<Session> {
  if (session.kind === 'workflow') throw failure(400, '工作流会话不能分叉。', { accepted: false });
  const entryId = await nativePrompt(store, session, rowId);
  verify();
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  const child = store.stage(session.harness, session.cwd, session);
  let transcriptPath: string | null = null;
  try {
    let history;
    if (session.harness === 'pi') {
      const { history: prefix, anchor } = forkPiSession(source, child, entryId);
      history = store.forkHistory(session.id, prefix, message => {
        const { text, imageCount } = forkPreview(spoken(message));
        return text === anchor.text && imageCount === anchor.imageCount;
      });
    } else {
      const anchors = await listClaudeForkEntries(source);
      const at = anchors.findIndex(anchor => anchor.entryId === entryId);
      if (at < 0) throw anchorMissing();
      verify();
      ({ transcriptPath } = await forkClaudeSession(source, child, entryId));
      const prefix = transcriptPath ? await claudePrefix(transcriptPath, anchors.slice(0, at)) : [];
      const content = JSON.stringify(anchors[at].content);
      history = store.forkHistory(session.id, prefix, message => JSON.stringify(message.content) === content);
    }
    verify();
    // The copied rows' kept images come along (history-images.ts); a rebuilt prefix names none.
    return child.publish(history, session.id);
  } catch (error) {
    // Claude publishes outside the workstation staging directory.
    try { if (transcriptPath) await rm(transcriptPath, { force: true }); }
    finally { child.discard(); }
    throw nativeError(error);
  }
}

async function claudePrefix(path: string, anchors: { entryId: string; content: MessageProjection['content'] }[]): Promise<MessageProjection[]> {
  const users = new Map(anchors.map(({ entryId, content }) => [entryId, content]));
  const history: MessageProjection[] = [];
  for (const line of (await readFile(path, 'utf8')).trimEnd().split('\n')) {
    const frame = record(JSON.parse(line));
    if (frame?.type === 'user' && typeof frame.uuid === 'string') {
      const content = users.get(frame.uuid);
      if (content) history.push({ role: 'user', content });
    } else if (frame?.type === 'assistant') {
      const message = projectMessage(frame.message);
      // The live Claude adapter projects assistant text only.
      const content = message?.content.filter(block => block.type === 'text');
      if (content?.length) history.push({ role: 'assistant', content });
    }
  }
  return history;
}
