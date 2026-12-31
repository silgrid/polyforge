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
  find(wi: string): Run | undefined;
  stoodAt(wi: string): number | undefined;
  rowOf(wi: string): Pick<ReturnType<typeof butlerSession>, 'attach'> | undefined;
  asks(run: Run): boolean;
  hear(run: Run, text: string): Promise<unknown>;
  elsewhere?(wi: string): string | undefined;
}) {
  const queues = new Map<string, Promise<unknown>>();
  function inTurn<T>(wi: string, act: () => Promise<T>, asked = stoodAt(wi)): Promise<T> {
    const mine = (queues.get(wi) ?? Promise.resolve()).then(() => {
      if (stoodAt(wi) !== asked) throw refused('已经答过了，这句没有发出', 'answered');
      return act();
    });
    const done = mine.catch(() => {}).then(() => { if (queues.get(wi) === done) queues.delete(wi); });
    queues.set(wi, done);
    return mine;
  }
  async function speak(wi: string, session: string, { text, images, queued, asked }: Said): Promise<Taken | undefined> {
    const run = find(wi), row = rowOf(wi), gone = elsewhere?.(wi);
    if (gone) throw refused(gone);
    const stood = stoodAt(wi);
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
    if (find(wi)?.status !== 'active' && (queued || active)) throw refused('它已经停下来了，这句是之前写的，没有当成答复', 'asked-since');
    if (active) return;
    if (images) throw refused('答复只能写字');
    const taken = asks(run) ? 'answer' : 'continue';
    await hear(run, text).catch(error => { throw error instanceof PfError && error.httpStatus < 500 ? refused(error.detail, reasonCode(error)) : error; });
    return taken;
  }
  return { inTurn, speak };
}
