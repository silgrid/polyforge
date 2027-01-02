import type { Project, createMailbox } from '@polyforge/messaging';
import { isTryout, type Sessions } from '@polyforge/session/host';

const goOnText = '主机刚重启过，后台任务已停。先看做到哪一步，再接着做；做完的不要重做。';

export function gateTryoutCleanup(mailbox: ReturnType<typeof createMailbox>, service: Sessions) {
  let pending: Promise<void> | null | undefined;
  const cleanup = () => {
    if (pending === undefined) {
      const hasOrphan = [...service.store.sessions.values()].some(session => isTryout(session) && !service.hosts.has(session.id));
      pending = hasOrphan ? service.cleanupTryouts().finally(() => { pending = null; }) : null;
    }
    return pending ?? undefined;
  };
  const recover = mailbox.recover;
  mailbox.recover = () => cleanup()?.then(() => recover()) ?? recover();
  return { mailbox, cleanup };
}

/** Called before the engine stops. A held letter is stored and not delivered; the next start delivers it. */
export function leaveGoOn({ service, mailbox, runForWi }: {
  service: Pick<Sessions, 'hosts' | 'store'>;
  mailbox: Pick<ReturnType<typeof createMailbox>, 'pending' | 'hold' | 'accept'>;
  runForWi(scope: Project, wi: string): { run: { status: string } } | undefined;
}) {
  for (const [id, host] of service.hosts) {
    const session = service.store.sessions.get(id)!;
    const { dispatch, butler } = session;
    const undelivered = mailbox.pending([`session:${id}`]).some(({ message }) => message.id.startsWith('go-on:'));
    if ((!host.cutShort && !undelivered) || dispatch || isTryout(session) || (butler && runForWi({ hub: butler.cell, project: butler.project }, butler.wi)?.run.status === 'active')) continue;
    void mailbox.hold(id);
    mailbox.accept({ id: `go-on:${crypto.randomUUID()}`, from: 'user:owner@localhost', to: `session:${id}`, text: goOnText,
      at: new Date().toISOString(), source: 'system' });
  }
}
