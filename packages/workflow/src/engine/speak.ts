import { reasonCode } from '@polyforge/contract';
import { errorText, failure, PfError } from '@polyforge/kernel';
import { runOpen, type Run } from '../model/run.ts';
import type { butlerSession, SessionOptions } from './butler-session.ts';

export type Said = { text: string; images: boolean; queued: boolean; asked?: number };
export type Taken = 'answer' | 'continue';

const owner = { kind: 'user' } as const;
const refused = (text: string, reason?: string) => failure(409, text, { accepted: false, ...(reason && { reason }) });

export function speaking({ sessions, find, stoodAt, rowOf, asks, hear, elsewhere }: {
  sessions: Pick<SessionOptions['sessions'], 'hosts' | 'resume'>;
  find(runId: string): Run | undefined;
  stoodAt(runId: string): number | undefined;
  rowOf(runId: string): Pick<ReturnType<typeof butlerSession>, 'attach'> | undefined;
  asks(run: Run): boolean;
  hear(run: Run, text: string): Promise<unknown>;
  elsewhere?(runId: string): string | undefined;
}) {
  const queues = new Map<string, Promise<unknown>>();
  function inTurn<T>(runId: string, act: () => Promise<T>, asked = stoodAt(runId)): Promise<T> {
    const mine = (queues.get(runId) ?? Promise.resolve()).then(() => {
      if (stoodAt(runId) !== asked) throw refused('已经答过了，这句没有发出', 'answered');
      return act();
    });
    const done = mine.catch(() => {}).then(() => { if (queues.get(runId) === done) queues.delete(runId); });
    queues.set(runId, done);
    return mine;
  }
  async function speak(runId: string, session: string, { text, images, queued, asked }: Said): Promise<Taken | undefined> {
    const run = find(runId), row = rowOf(runId), gone = elsewhere?.(runId);
    if (gone) throw refused(gone);
    const stood = stoodAt(runId);
    if (asked !== undefined && asked !== stood) throw refused(stood === undefined ? '已经答过了，这句没有发出' : '问题已经换了，这句没有发出', 'answered');
    if (!run || !runOpen(run)) {
      if (row) throw refused('它刚做完，正在收尾，稍等再发');
      if (!sessions.hosts.has(session)) await sessions.resume(owner, { id: session, profile: { kind: 'interactive', env: {} } });
      return;
    }
    const active = run.status === 'active';
    if (active) {
      if (!row) throw refused('它现在没有在这台主机上跑，工作空间可能停用了');
      const now = await row.attach().catch(error => { throw refused(errorText(error)); });
      if (now !== session) throw refused('启动智能体会话已退役。');
    }
    if (find(runId)?.status !== 'active' && (queued || active)) throw refused('它已经停下来了，这句是之前写的，没有当成答复', 'asked-since');
    if (active) return;
    if (images) throw refused('答复只能写字');
    const taken = asks(run) ? 'answer' : 'continue';
    await hear(run, text).catch(error => { throw error instanceof PfError && error.httpStatus < 500 ? refused(error.detail, reasonCode(error)) : error; });
    return taken;
  }
  return { inTurn, speak };
}
