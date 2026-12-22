import { harnessFacts, object as record, readCandidate } from '@polyforge/contract';
import type { HarnessPicks, ModelRef } from '@polyforge/contract';
import type { Pair } from '@polyforge/workspace';
import type { Harness } from '@polyforge/session/service';
import { readMemory, recall, remember } from '@polyforge/memory';
import type { AihubClient } from '@polyforge/hub';
import type { WorkContext } from '@polyforge/contract/host';
import { jsonOf, type PfCallOptions, type PfHub } from '@polyforge/contract/host';
export const maxHandbookBytes = 256 * 1024;

/** One parsed candidate's model reference: a provider/model split when the harness requires a provider, or the bare model. */
function candidateModelRef({ harness, model }: { harness: Harness; model: string }): { provider?: string; id: string } {
  const slash = harnessFacts[harness]?.model.requiresProvider ? model.indexOf('/') : -1;
  return slash < 0 ? { id: model } : { provider: model.slice(0, slash), id: model.slice(slash + 1) };
}

/**
 * One parsed candidate's session picks: its model reference with its effort. The model reference's id empty is
 * no picks (undefined): the one shared by the butler and a step's candidate (tools/start.ts).
 */
export function candidatePicksOf({ harness, model, effort }: { harness: Harness; model: string; effort: string }):
  { harness: Harness; requested: { model: ModelRef; effort?: string } } | undefined {
  const ref = candidateModelRef({ harness, model });
  if (!ref.id) return;
  return { harness, requested: { model: ref, ...(effort ? { effort } : {}) } };
}

export function candidatePicks(candidate: string): { harness: Harness; requested: HarnessPicks; model: string } | undefined {
  const read = readCandidate(candidate, { efforts: 'harness', strict: false });
  if (!read.ok) return;
  const picks = candidatePicksOf(read);
  return picks && { ...picks, model: read.model };
}

export const projectHandbookType = 'rule.butler';
export const ticketHandbookType = 'rule.butler-ticket';
const handbookTypes = { project: projectHandbookType, ticket: ticketHandbookType };
const handbookTitles = { project: '项目手册（项目管家）', ticket: '项目手册（票管家）' };
export type HandbookRole = keyof typeof handbookTypes;
const pfTimeoutMs = 20_000;
export function butlerPf(pf: {
  hub<R>(op: string, at: PfHub, body: (ctx: WorkContext<AihubClient>) => Promise<R>, options?: PfCallOptions): Promise<R>;
}) {
  const at = (pair: Pair) => ({ profile: pair.profile, cwd: pair.workspace });
  return {
    handbook: {
      read: (pair: Pair, role: HandbookRole) => pf.hub('butler handbook', at(pair), async ctx => {
        const page = record(jsonOf(await recall(ctx, { project: pair.project, type: handbookTypes[role], limit: 1, sort: 'updated' })));
        const first = record(Array.isArray(page?.items) ? page.items[0] : undefined);
        if (typeof first?.id !== 'string') return undefined;
        const shown = await readMemory(ctx, first.id);
        return { text: shown.body.toString('utf8'), ...(typeof first.updated_at === 'string' ? { updatedAt: first.updated_at } : {}) };
      }, { timeoutMs: pfTimeoutMs }),
      write: async (pair: Pair, text: string, role: HandbookRole) => {
        if (!text.trim()) throw new Error('项目手册不能为空。');
        await pf.hub('butler handbook write', at(pair), ctx => remember(ctx, { project: pair.project, type: handbookTypes[role],
          title: `${pair.project} ${handbookTitles[role]}`, content: text }), { timeoutMs: pfTimeoutMs });
      },
    },
  };
}
