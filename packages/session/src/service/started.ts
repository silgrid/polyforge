import { taskArchived } from '@polyforge/contract';
import { errorText, failure as refused, PfError } from '@polyforge/kernel';
import type { Session, SessionStore } from '../store.ts';
import type { SessionOptions } from './turns.ts';

type StartedDeps = {
  options: Pick<SessionOptions, 'onEnding'>;
  store: SessionStore;
  calledOf(session: Session): string;
  refuseChanging(id: string, action: '移除' | '归档' | '删除'): void;
  stopFor(id: string, action: '移除' | '归档' | '删除'): Promise<void>;
};

export function createStarted({ options, store, calledOf, refuseChanging, stopFor }: StartedDeps) {
  const archiving = new Map<string, Promise<unknown>>();
  const started = (id: string) => [...store.sessions.values()].filter(
    row => row.startedBy === id && (!row.archived || archiving.has(row.id)),
  );
  type OpenTasks = (id: string) => string[];
  const waited = (id: string, openTasks: OpenTasks) => started(id).filter(row => openTasks(row.id).length).map(calledOf);

  async function stopStarted(id: string, stopOne: (id: string) => Promise<unknown>, openTasks?: OpenTasks): Promise<void> {
    const stop = ({ id }: Session) => archiving.get(id) ?? stopOne(id);
    const again = (row: Session, tasks: string[]): Promise<unknown> => stop(row).catch(error => {
      process.stderr.write(`${row.id}: ${errorText(error)}\n`);
      setTimeout(() => {
        const has = started(id).find(({ id }) => openTasks!(id).some(task => tasks.includes(task)));
        if (has) void again(has, tasks);
      }, 1_000).unref();
    });
    if (openTasks) return void await Promise.all(started(id).map(row => again(row, openTasks(row.id))));
    const left = await Promise.all(started(id).map(row => stop(row).then(() => [],
      (error: unknown) => [`「${calledOf(row)}」没停下：${error instanceof PfError ? error.detail : errorText(error)}`])));
    if (left.flat().length) throw refused(409, left.flat().join('\n'));
  }

  function ending(item: Session, act: () => Promise<void>, why?: string): Promise<unknown> {
    const run = () => (item.startedBy && options.onEnding ? options.onEnding(item, act, why) : act());
    if (!why) return run();
    const work = run().finally(() => {
      if (archiving.get(item.id) === work) archiving.delete(item.id);
    });
    archiving.set(item.id, work);
    return work;
  }

  /** One of the sessions this one started, by address, id or name. */
  function startedNamed(id: string, wanted: string): { id: string; name: string } {
    const all = started(id).filter(row => !archiving.has(row.id));
    const known = store.heir(wanted.replace(/^agent:|@localhost$/gu, ''));
    const list = (rows: Session[]) => rows.map(row => `${calledOf(row)}（agent:${row.id}@localhost）`).join('；');
    if (!all.length) throw refused(404, '你没有派出去的会话。');
    const found = all.filter(row => row.id === known || calledOf(row) === wanted);
    if (!found.length) throw refused(404, `你派出去的会话里没有「${wanted}」。现在有：${list(all)}`);
    if (found.length > 1) throw refused(409, `有几个「${wanted}」，写地址。${list(found)}`);
    return { id: found[0]!.id, name: calledOf(found[0]!) };
  }

  async function archive(item: Session): Promise<void> {
    refuseChanging(item.id, '归档');
    const running = archiving.get(item.id);
    if (running) return void await running;
    store.update(item, { archived: true });
    await ending(item, () => stopFor(item.id, '归档').catch(error => {
      store.update(item, { archived: undefined });
      throw error;
    }), taskArchived);
  }

  async function archiveStarted(item: Session): Promise<void> {
    const sent = started(item.id);
    await Promise.allSettled(sent.map(archive));
    const left = sent.filter(row => !row.archived);
    if (left.length) {
      throw refused(504, `会话已归档，但它派出去的${left.map(row => `「${calledOf(row)}」`).join('')}没停下、没有归档，可以在列表里单独归档。`,
        { ok: false, outcome: 'refused' });
    }
  }

  return { waited, stopStarted, ending, startedNamed, archive, archiveStarted };
}
