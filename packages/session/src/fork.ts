import { rm } from 'node:fs/promises';
import { ClaudeForkError, claudeForkEntries, claudeRewindPoint, forkClaudeSession, readClaudeConversation,
  type ClaudeConversation } from './adapters/claude-fork.ts';
import { PiForkError, forkPiSession, forkPreview, listPiForkAnchors, rewindPiSession } from './adapters/pi-fork.ts';
import { namedBy } from '@polyforge/contract';
import { PfError, failure } from '@polyforge/kernel';

import { spoken } from './store.ts';
import type { Session, SessionStore } from './store.ts';

function anchorMissing(): PfError {
  return failure(404, '这条消息不能续写：它是「/」命令，或已不在当前对话里。', { accepted: false });
}

function nativeError(error: unknown): unknown {
  if (error instanceof PiForkError) {
    if (error.code === 'anchor-not-found' || error.code === 'source-missing') return anchorMissing();
    if (error.code === 'source-incompatible') return failure(409, 'Session transcript cannot be safely forked.', { accepted: false });
  }
  if (error instanceof ClaudeForkError) {
    if (error.code === 'invalid-entry' || error.code === 'invalid-input') return anchorMissing();
    if (error.code === 'invalid-transcript') {
      return failure(409, 'Session transcript cannot be safely forked.', { accepted: false });
    }
  }
  return error;
}

async function nativePrompt(store: SessionStore, session: Session, rowId: string): Promise<{ entryId: string; claude?: ClaudeConversation }> {
  const prompts = store.userRows(session.id, rowId);
  if (!prompts) throw anchorMissing();
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  let claude: ClaudeConversation | undefined;
  let anchors: ReturnType<typeof listPiForkAnchors>;
  try {
    if (session.harness === 'pi') anchors = listPiForkAnchors(source);
    else {
      claude = await readClaudeConversation(source);
      anchors = claudeForkEntries(claude).map(({ entryId, content }) => ({ entryId, ...forkPreview(content) }));
    }
  } catch (error) { throw nativeError(error); }
  // A page command such as /compact has no native prompt of its own; the prompts after it still do.
  let at = -1, next = 0;
  for (const message of prompts) {
    const { text, imageCount } = forkPreview(spoken(message));
    at = anchors.findIndex((anchor, index) => index >= next && anchor.text === text && anchor.imageCount === imageCount);
    if (at >= 0) next = at + 1;
  }
  if (at < 0) throw anchorMissing();
  return { entryId: anchors[at].entryId, claude };
}

export async function rewindSession(store: SessionStore, session: Session, rowId: string, text: string): Promise<{ resumeAt?: string }> {
  const { entryId, claude } = await nativePrompt(store, session, rowId);
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  try {
    if (claude) return { resumeAt: await claudeRewindPoint(source, entryId, claude) };
    rewindPiSession(source, entryId);
  } catch (error) {
    if (error instanceof ClaudeForkError && error.code === 'unsafe-prefix') {
      throw failure(409, 'Claude 无法从这条消息续写（首条消息或压缩前的消息），请用「新会话」。', { accepted: false });
    }
    throw nativeError(error);
  }
  if (!store.truncateHistory(session.id, rowId)) store.update(session, { firstMessage: namedBy(text) });
  return {};
}

export async function forkSession(store: SessionStore, session: Session, rowId: string, verify: () => void): Promise<Session> {
  if (session.kind === 'workflow') throw failure(400, '工作流会话不能分叉。', { accepted: false });
  const { entryId, claude } = await nativePrompt(store, session, rowId);
  verify();
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  const child = store.stage(session.harness, session.cwd, { ...session, public: session.public ?? false });
  let transcriptPath: string | null = null;
  try {
    let history;
    if (!claude) {
      const { history: prefix, anchor } = forkPiSession(source, child, entryId);
      history = store.forkHistory(session.id, prefix, message => {
        const { text, imageCount } = forkPreview(spoken(message));
        return text === anchor.text && imageCount === anchor.imageCount;
      });
    } else {
      ({ transcriptPath } = await forkClaudeSession(source, child, entryId, claude));
      history = transcriptPath ? store.historyBefore(session.id, rowId) : [];
    }
    verify();
    return child.publish(history, session.id);
  } catch (error) {
    try { if (transcriptPath) await rm(transcriptPath, { force: true }); }
    finally { child.discard(); }
    throw nativeError(error);
  }
}
