import { object as record } from '@polyforge/contract';
import type { Pair } from '@polyforge/workspace';
import { remember } from '@polyforge/memory';
import type { AihubClient } from '@polyforge/hub';
import type { WorkContext } from '@polyforge/contract/host';
import { jsonOf, type PfCallOptions, type PfHub } from '@polyforge/contract/host';
export const maxHandbookBytes = 256 * 1024;
export const butlerHandbookParts = ['common', 'ticket'] as const;
export type ButlerHandbookPart = (typeof butlerHandbookParts)[number];
export const butlerHandbookPreface: readonly ButlerHandbookPart[] = ['ticket', 'common'];
export const ticketRepoRulesLine = 'First read each `repos/<repo>/AGENTS.md` (else `CLAUDE.md`): '
  + 'its project rules bind too and win any conflict, noted in your artifact.';

export const ticketHandbookType = 'rule.butler-ticket';
const pfTimeoutMs = 20_000;
export async function readTicketHandbook(hub: Pick<AihubClient, 'searchMemories' | 'getMemoryContent'>, project: string) {
  const page = record(jsonOf(await hub.searchMemories({ project, q: '', type: ticketHandbookType, limit: 1, sort: 'updated' })));
  const first = record(Array.isArray(page?.items) ? page.items[0] : undefined);
  if (typeof first?.id !== 'string') return undefined;
  const text = (await hub.getMemoryContent(first.id)).toString('utf8');
  return { text, ...(typeof first.updated_at === 'string' ? { updatedAt: first.updated_at } : {}) };
}
export function butlerPf(pf: {
  hub<R>(op: string, at: PfHub, body: (ctx: WorkContext<AihubClient>) => Promise<R>, options?: PfCallOptions): Promise<R>;
}) {
  const at = (pair: Pair) => ({ profile: pair.profile, cwd: pair.workspace });
  return {
    handbook: {
      read: (pair: Pair) => pf.hub('butler handbook', at(pair), ctx => readTicketHandbook(ctx.hub, pair.project), { timeoutMs: pfTimeoutMs }),
      write: async (pair: Pair, text: string) => {
        if (!text.trim()) throw new Error('项目手册不能为空。');
        await pf.hub('butler handbook write', at(pair), ctx => remember(ctx, { project: pair.project, type: ticketHandbookType,
          title: `${pair.project} 项目手册（票管家）`, content: text }), { timeoutMs: pfTimeoutMs });
      },
    },
  };
}
