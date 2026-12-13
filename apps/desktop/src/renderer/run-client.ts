import type { ComponentProps } from 'react';
import type { LaneHeader, Transport } from '@polyforge/contract';
import { call, hostJson } from '@polyforge/ui/kit/browser';
import type { LiveRun } from '@polyforge/ui/execution';

type Client = Pick<ComponentProps<typeof LiveRun>, 'read' | 'readHistory'>;

export function runClient(transport: Transport, key: string, project: string): Client {
  return {
    async read(hub, wi, signal) {
      const query = new URLSearchParams({ hub, project });
      const data = await hostJson(`/api/polyforge/runs/${encodeURIComponent(wi)}?${query}`, { signal });
      const { run, ledger } = data as Pick<Awaited<ReturnType<Client['read']>>, 'run' | 'ledger'>;
      if (run?.wi !== wi || !Array.isArray(ledger)) throw new Error('主机返回了无效的运行详情。');
      return { run, ledger, header: run.lane.header as LaneHeader };
    },
    async readHistory(id, signal, before) {
      const history = await call(transport, 'history', { key, id, before }, signal);
      const rows = new Map<string, Awaited<ReturnType<Client['readHistory']>>['rows'][number]>();
      const calls = new Map<string, string>();
      for (const message of history.messages) {
        if (message.entryId) rows.set(message.entryId, { kind: 'message', message: { ...message, entryId: message.entryId } });
      }
      for (const notice of history.notices ?? []) rows.set(notice.entryId, { kind: 'notice', notice });
      for (const tool of history.tools) {
        const first = calls.get(tool.key) ?? tool.entryId;
        if (!calls.has(tool.key) || tool.ended) rows.set(first, { kind: 'tool', tool });
        calls.set(tool.key, first);
      }
      return { rows: history.entryIds.flatMap(entry => rows.get(entry) ?? []), before: history.before, hasMore: history.hasMore };
    },
  };
}
