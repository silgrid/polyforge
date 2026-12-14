import { object as record, readCandidate } from '@polyforge/contract';
import type { HarnessPicks } from '@polyforge/contract';
import type { Pair } from '@polyforge/workspace';
import type { Harness } from '@polyforge/session/service';
import { readMemory, recall, remember } from '@polyforge/memory';
import type { AihubClient } from '@polyforge/hub';
import type { WorkContext } from '@polyforge/contract/host';
import { jsonOf, type PfCallOptions, type PfHub } from '@polyforge/contract/host';
export const maxHandbookBytes = 256 * 1024;
export function candidatePicks(candidate: string): { harness: Harness; requested: HarnessPicks; model: string } | undefined {
  const read = readCandidate(candidate, { efforts: 'harness', strict: false });
  if (!read.ok) return;
  const { harness, model, effort } = read;
  const slash = harness === 'pi' ? model.indexOf('/') : -1;
  const ref = slash > 0 ? { provider: model.slice(0, slash), id: model.slice(slash + 1) } : { id: model };
  if (!ref.id) return;
  return { harness, model, requested: { model: ref, ...(effort ? { effort } : {}) } };
}

export const projectHandbookType = 'rule.butler';
const pfTimeoutMs = 20_000;
export function butlerPf(pf: {
  hub<R>(op: string, at: PfHub, body: (ctx: WorkContext<AihubClient>) => Promise<R>, options?: PfCallOptions): Promise<R>;
}) {
  const at = (pair: Pair) => ({ profile: pair.profile, cwd: pair.workspace });
  return {
    handbook: {
      read: (pair: Pair) => pf.hub('butler handbook', at(pair), async ctx => {
        const page = record(jsonOf(await recall(ctx, { project: pair.project, type: projectHandbookType, limit: 1, sort: 'updated' })));
        const first = record(Array.isArray(page?.items) ? page.items[0] : undefined);
        if (typeof first?.id !== 'string') return undefined;
        const shown = await readMemory(ctx, first.id);
        return { text: shown.body.toString('utf8'), ...(typeof first.updated_at === 'string' ? { updatedAt: first.updated_at } : {}) };
      }, { timeoutMs: pfTimeoutMs }),
      write: async (pair: Pair, text: string) => {
        if (!text.trim()) throw new Error('项目手册不能为空。');
        await pf.hub('butler handbook write', at(pair), ctx => remember(ctx, { project: pair.project, type: projectHandbookType,
          title: `${pair.project} 管家项目手册`, content: text }), { timeoutMs: pfTimeoutMs });
      },
    },
  };
}
