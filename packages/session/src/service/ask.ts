import { PfError } from '@polyforge/kernel';
import type { ImageAttachment } from '../adapters/types.ts';
import type { SessionStore } from '../store.ts';
import type { Sessions } from './index.ts';

export type AskInput = {
  sendId: string;
  question(): Promise<{ text: string; images: ImageAttachment[] }>;
  wanted(): boolean;
  entered(): void;
};

type AskService = Pick<Sessions, 'hostFor' | 'hosts' | 'admit' | 'onAvailable'> & {
  store: Pick<SessionStore, 'sessions'>;
};

export function askSession(
  service: AskService,
  id: string,
  { sendId, question, wanted, entered }: AskInput,
) {
  let answering = false;
  async function run() {
    let ready: Awaited<ReturnType<typeof question>> | undefined;
    for (;;) {
      const session = service.store.sessions.get(id);
      if (!session || !wanted()) return;
      if (session.archived) throw new PfError('', '会话已归档。');
      const free = service.hostFor(session).openingAvailable();
      if (free && !ready) {
        ready = await question();
        continue;
      }
      const admitted = ready && service.admit({ id, ...ready, sendId, source: 'user' });
      const result = admitted instanceof Promise ? await admitted : admitted;
      if (result?.outcome === 'refused') throw new PfError('', result.detail ?? result.reason);
      if (result?.outcome === 'accepted') {
        ready = undefined;
        answering = true;
        try {
          await result.turn.submitted;
          entered();
          return await result.turn.done;
        } finally {
          answering = false;
        }
      }
      await new Promise<void>(resolve => {
        const off = service.onAvailable(id, 'user', () => {
          off();
          resolve();
        });
      });
    }
  }
  return {
    ended: run(),
    async stop() {
      if (answering) await service.hosts.get(id)?.abort();
    },
  };
}
