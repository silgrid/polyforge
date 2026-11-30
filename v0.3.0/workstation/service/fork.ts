import { readFile, rm } from 'node:fs/promises';
import { ClaudeForkError, forkClaudeSession, listClaudeForkEntries } from './adapters/claude-fork.ts';
import { PiForkError, forkPiSession, listPiForkAnchors } from './adapters/pi-fork.ts';
import { HttpError, record } from './http.ts';
import { projectMessage } from './store.ts';
import type { MessageProjection, Session, SessionStore } from './store.ts';

type Anchor = { entryId: string; text: string; imageCount: number };

function preview(content: MessageProjection['content']): Omit<Anchor, 'entryId'> {
  const limit = 240;
  let text = '';
  let imageCount = 0;
  for (const block of content) {
    if (block.type === 'image') imageCount++;
    else if (text.length <= limit) {
      if (text) text += '\n';
      text += block.text.slice(0, limit + 1 - text.length);
    }
  }
  if (text.length > limit) text = `${text.slice(0, limit).replace(/[\uD800-\uDBFF]$/u, '')}…`;
  return { text, imageCount };
}

function anchorMissing(): HttpError {
  return new HttpError(404, 'Fork point was not found on the active branch.', { accepted: false });
}

function nativeError(error: unknown): unknown {
  if (error instanceof PiForkError) {
    if (error.code === 'anchor-not-found' || error.code === 'source-missing') return anchorMissing();
    if (error.code === 'source-incompatible') return new HttpError(409, 'Session transcript cannot be safely forked.', { accepted: false });
  }
  if (error instanceof ClaudeForkError) {
    if (error.code === 'invalid-entry' || error.code === 'invalid-input') return anchorMissing();
    if (error.code === 'invalid-transcript' || error.code === 'unsafe-prefix') {
      return new HttpError(409, 'Session transcript cannot be safely forked.', { accepted: false });
    }
  }
  return error;
}

export async function listForkAnchors(store: SessionStore, session: Session): Promise<Anchor[]> {
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  try {
    if (session.harness === 'pi') return listPiForkAnchors(source);
    return (await listClaudeForkEntries(source)).map(({ entryId, content }) => ({ entryId, ...preview(content) }));
  } catch (error) { throw nativeError(error); }
}

export async function forkSession(store: SessionStore, session: Session, entryId: string, verify: () => void): Promise<Session> {
  const source = { ...session, stateDir: store.runtimeDir(session.id) };
  const child = store.stage(session.harness, session.cwd, session);
  let transcriptPath: string | null = null;
  try {
    let history;
    if (session.harness === 'pi') {
      const { history: prefix } = forkPiSession(source, child, entryId);
      const anchor = listPiForkAnchors(source).find(anchor => anchor.entryId === entryId);
      if (!anchor) throw anchorMissing();
      history = store.forkHistory(session.id, prefix, message => {
        const { text, imageCount } = preview(message.content);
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
    return child.publish(history);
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
