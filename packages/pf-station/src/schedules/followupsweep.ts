// followupsweep.ts — the built-in followup-sweep: once a project's follow-up ledger holds the threshold of unclaimed
// items (the schedule's `threshold`, 50 unless set), it files one sweep ticket — a draft with no lane, listing every
// unclaimed item by area — that claims them in its create's own transaction, so an item is never listed by a ticket
// that does not hold it. The ticket's preparation splits the work into tickets by area; those children are filed as
// an AI's, so each waits for a maintainer's consent.
//
// One sweep ticket at a time: the create carries open_max 1, which AIHub counts in that same transaction, and an
// idempotency key made of the items it claims, so hosts sweeping at once — or a rerun after a crash — file it once.
// A run never rejects; what kept it from filing is logged once per cause.

import { createHash } from 'node:crypto';
import type { CreateWorkItemRequest, FollowupFilter } from '@polyforge/pf-core/aihub';
import { wistatus, type api } from '@polyforge/pf-core/contract';
import { asPfError, errorText } from '@polyforge/pf-core/errors';
import type { BuiltinRun } from './landingbatches.ts';

export const BuiltinFollowupSweep = 'followup-sweep';

/** The threshold when the schedule sets none (or none that reads as a whole number of at least 1). */
export const SweepThresholdDefault = 50;
/** The most items one create may claim (AIHub's FollowupClaimsMax). */
export const SweepClaimsMax = 500;
/** One list page (AIHub's FollowupListMax). */
const pageLimit = 200;

/** The AIHub calls a sweep makes (the Cell's own client; pf-core AihubClient satisfies it). */
export interface FollowupSweepHub {
  followups(project: string, f?: FollowupFilter): Promise<api.FollowupsList>;
  /** source: the station's stamp, sent signed so AIHub takes it */
  createWorkItemIdempotent(req: CreateWorkItemRequest, source?: string): Promise<{ workItem: api.WorkItem; created: boolean }>;
}

export interface FollowupSweepDeps {
  hub: FollowupSweepHub;
  log(line: string): void;
}

function reasonOf(err: unknown): string {
  const pe = asPfError(err);
  if (pe === null || pe.extra === undefined) return '';
  try {
    const v = JSON.parse(pe.extra.text) as Record<string, unknown>;
    return typeof v.reason === 'string' ? v.reason : '';
  } catch {
    return '';
  }
}

/** sweepThreshold: the schedule's threshold param, or the default when it is absent or not a whole number ≥ 1. */
export function sweepThreshold(params: Readonly<Record<string, string>>): number {
  const raw = (params.threshold ?? '').trim();
  return /^[1-9][0-9]*$/.test(raw) ? Number(raw) : SweepThresholdDefault;
}

/** sweepContent: the ticket's body — the items grouped by area (the unnamed area last), each with its weight and origin. */
export function sweepContent(name: string, items: readonly api.Followup[], total: number): string {
  const byArea = new Map<string, api.Followup[]>();
  for (const it of items) {
    const area = it.area ?? '';
    const list = byArea.get(area) ?? [];
    list.push(it);
    byArea.set(area, list);
  }
  const areas = [...byArea.keys()].sort((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));
  const out = [
    `由内置定时任务 ${name} 起票：跟进台账里有 ${total} 条未认领的尾巴，本票认领了下面 ${items.length} 条${total > items.length ? `（一张票最多认领 ${SweepClaimsMax} 条，余下的等下一张）` : ''}。`,
    '',
    '准备期按组件把它们拆成几张票（每张票写明认领哪些条目）；拆出的票要维护者同意才立项。不值得做的条目在台账里驳回并写明理由。',
    '',
  ];
  for (const area of areas) {
    const list = byArea.get(area)!;
    out.push(`## ${area === '' ? '未分组' : area}（${list.length} 条）`, '');
    for (const it of list) {
      const from = (it.sources ?? []).map((s) => s.slug || s.work_item_id).filter((s, i, a) => s !== '' && a.indexOf(s) === i);
      const origin = from.length === 0 ? '' : `；来自 ${from.slice(0, 3).join('、')}${from.length > 3 ? ` 等 ${from.length} 张` : ''}`;
      out.push(`- [${it.severity}] ${it.title}（${it.id}，出现 ${it.occurrences} 次${origin}）`);
    }
    out.push('');
  }
  return out.join('\n');
}

/** followupSweep: the handler the scheduler calls once per project. */
export function followupSweep(d: FollowupSweepDeps): (run: BuiltinRun) => Promise<void> {
  const said = new Map<string, string>();
  const once = (project: string, line: string): void => {
    if (said.get(project) === line) return;
    said.set(project, line);
    d.log(line);
  };
  return async (run: BuiltinRun): Promise<void> => {
    const project = run.project;
    const threshold = sweepThreshold(run.params);
    try {
      const first = await d.hub.followups(project, { state: 'unclaimed', limit: pageLimit });
      if (first.total < threshold) {
        said.delete(project);
        return;
      }
      const items = [...(first.followups ?? [])];
      let after = first.next ?? '';
      while (after !== '' && items.length < SweepClaimsMax) {
        const page = await d.hub.followups(project, { state: 'unclaimed', limit: pageLimit, after });
        items.push(...(page.followups ?? []));
        after = page.next ?? '';
      }
      const claimed = items.slice(0, SweepClaimsMax);
      if (claimed.length === 0) return;
      const ids = claimed.map((it) => it.id).sort();
      const req: CreateWorkItemRequest = {
        project,
        goal: `尾巴清扫：${claimed.length} 条未认领的跟进`,
        content: sweepContent(run.name, claimed, first.total),
        claims_followups: ids,
        open_max: 1,
        idempotency_key: `${run.name}:${createHash('sha256').update(ids.join('\n')).digest('hex').slice(0, 32)}`,
      };
      const r = await d.hub.createWorkItemIdempotent(req, wistatus.SourceSchedulePrefix + run.name);
      said.delete(project);
      if (r.created) d.log(`daemon: schedule ${run.name} (${project}): ${first.total} unclaimed follow-up(s): filed ${r.workItem.slug || r.workItem.id}, claiming ${claimed.length}`);
    } catch (err) {
      const why = reasonOf(err);
      if (why === 'OPEN_LIMIT') {
        once(project, `daemon: schedule ${run.name} (${project}): the threshold is reached but a sweep ticket is still open; none filed`);
        return;
      }
      if (why === 'FOLLOWUP_CLAIMED' || why === 'FOLLOWUP_DISMISSED') return;
      once(project, `daemon: schedule ${run.name} (${project}): ${errorText(err)}`);
    }
  };
}
