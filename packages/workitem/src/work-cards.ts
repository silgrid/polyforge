import { deriveWorkItemState, emptyLocalCardFacts, type CardRow, type CardsTruncated, type LocalCardFacts } from '@polyforge/contract';
import { failureReport, queueOrder, readFailure, wistatus, type ReadFailure } from '@polyforge/contract/host';
import { errorText } from '@polyforge/kernel';
import { cellsOf, mapLimited, type Cell, type Pair } from '@polyforge/workspace';
import { cardFactsFor, readHostLaneNames } from './card-facts.ts';
import { heldStep, projectCellCards } from './card-rows.ts';
import { pairConcurrency, type WorkCtx } from './work-ctx.ts';
import {
  decodeCursor, encodeCursor, finished, pagedList, summaryPage, viewDisplays, viewReads, type QueueView,
} from './work-paging.ts';
import {
  cardWorkRow, decoded, distinctPairs, projectRows, taskRow, taskUnavailable, workUnavailable,
  type CardWorkRow, type Verify,
} from './work-rows.ts';
import { activeJobs } from './work-watch.ts';

const wideLimit = 200;
const jobsUnavailable = '无法读取运行工单。';

export async function localFacts(ctx: WorkCtx, cell: Cell): Promise<{ facts: LocalCardFacts; error?: string }> {
  const { source, at } = ctx;
  try { return { facts: await source.localCards?.(at(cell)) ?? emptyLocalCardFacts() }; }
  catch (error) {
    console.error(`[work-items] 无法读取此主机状态 ${cell.profile}：${errorText(error)}`);
    return { facts: emptyLocalCardFacts(), error: errorText(error) };
  }
}

async function readCellTasks(ctx: WorkCtx, cell: Cell, verify: Verify) {
  const { source, at, listTimeoutMs } = ctx;
  const result = await source.tasks(at(cell, listTimeoutMs));
  verify();
  const raw = decoded(result)?.tasks;
  return Array.isArray(raw) ? { rows: projectRows(raw, value => taskRow(value, cell)) }
    : { failure: readFailure(cell.profile, '读取任务列表', 'task list', cell, listTimeoutMs, result, '任务列表（tasks）') };
}

function failureReason(failure: ReadFailure) {
  if (!failure.refusal) return `pf 的输出缺少${failure.shape}`;
  if (failure.refusal.timedOut) return `pf 未在 ${failure.timeout / 1000} 秒内返回`;
  return failure.refusal.code ? `pf 返回 ${failure.refusal.code}：${failure.refusal.detail}` : failure.refusal.detail || failure.step;
}

export async function cards(ctx: WorkCtx, selected: Pair[], verify: Verify) {
  const { source } = ctx;
  const cells = cellsOf(selected);
  const pairs = distinctPairs(selected);
  const workspaceOf = new Map([...selected].reverse().map(pair => [`${pair.profile}\n${pair.project}`, pair.workspace]));
  const [localReads, actives, taskLists, lanes] = await Promise.all([
    mapLimited(cells, pairConcurrency, cell => localFacts(ctx, cell)),
    mapLimited(cells, pairConcurrency, cell => activeJobs(ctx, cell, verify)),
    mapLimited(cells, pairConcurrency, cell => readCellTasks(ctx, cell, verify)),
    readHostLaneNames(source.listLanes),
  ]);
  const failures = new Map<string, { profile: string; project?: string; reason: string }>();
  const allFailures: ReadFailure[] = [];
  const addFailure = (profile: string, project: string | undefined, failure: ReadFailure) => {
    allFailures.push(failure);
    const key = `${profile}\n${project ?? ''}`, reason = failureReason(failure), existing = failures.get(key);
    if (existing) { if (!existing.reason.includes(reason)) existing.reason = `${existing.reason}；${reason}`; }
    else failures.set(key, { profile, ...(project ? { project } : {}), reason });
  };
  const failedCells = new Set<number>();
  const factsList = localReads.map((read, index) => {
    if (read.error) {
      const key = `${cells[index].profile}\n`, reason = `无法读取此主机状态：${read.error}`, existing = failures.get(key);
      if (existing) existing.reason = `${existing.reason}；${reason}`;
      else failures.set(key, { profile: cells[index].profile, reason });
    }
    return read.facts;
  });
  actives.forEach((active, index) => { if (!active.jobs && active.failure) { failedCells.add(index); addFailure(cells[index].profile, undefined, active.failure); } });
  taskLists.forEach((list, index) => { if (list.failure) addFailure(cells[index].profile, undefined, list.failure); });
  if (cells.length && failedCells.size === cells.length) {
    if (allFailures.length) failureReport(allFailures, jobsUnavailable);
    return { cards: null, error: jobsUnavailable, failures: [...failures.values()] };
  }
  const rowByKey = new Map<string, CardWorkRow>(), truncated: CardsTruncated[] = [];
  const pairPages = await mapLimited(pairs, pairConcurrency, async pair => {
    const hasLocal = factsList.some(facts => facts.runs.some(run => run.project === pair.project)
      || facts.submitted.some(row => row.project === pair.project));
    const read = await Promise.all([
      summaryPage(ctx, { pair, status: wistatus.StatusNeedsOwner, limit: wideLimit, after: '', verify }),
      ...['parked', 'draft', 'ready', ...(hasLocal ? ['running', 'paused', 'wrapping'] : [])].map(async status => {
        const page = await summaryPage(ctx, { pair, status, limit: wideLimit, after: '', verify, briefs: false });
        if (page.next && (status === 'draft' || status === 'ready')) truncated.push({ profile: pair.profile, project: pair.project, status });
        return page;
      }),
    ]);
    return { pair, read };
  });
  for (const { pair, read } of pairPages) {
    for (const page of read) {
      if (page.failure) { addFailure(pair.profile, pair.project, page.failure); continue; }
      for (const item of projectRows(page.items, value => cardWorkRow(value, pair))) if (!rowByKey.has(`${item.profile}\n${item.id}`)) rowByKey.set(`${item.profile}\n${item.id}`, item);
    }
  }
  type CardTask = NonNullable<ReturnType<typeof taskRow>>;
  const taskRowsByCell: CardTask[][] = taskLists.map(list => (list.rows ?? []).filter((row): row is CardTask => row !== undefined));
  const out: CardRow[] = [];
  cells.forEach((cell, index) => {
    if (failedCells.has(index)) return;
    out.push(...projectCellCards({
      cell,
      facts: factsList[index],
      lanes,
      jobs: actives[index].jobs ?? [],
      rowByKey,
      tasks: taskRowsByCell[index],
      workspaceOf,
    }));
  });
  if (allFailures.length) failureReport(allFailures, jobsUnavailable);
  const queue = queueOrder(out.filter(card => card.group === 'queue'), card => {
    const row = rowByKey.get(`${card.profile}\n${card.wi}`), named = (slug: string) => `${card.profile}\n${slug}`;
    return { status: card.status, slug: named(card.slug ?? ''), priority: row?.priority ?? '', createdAt: row?.createdAt ?? '', after: (row?.after ?? []).map(named) };
  });
  return { cards: [...out.filter(card => card.group !== 'queue'), ...queue], failures: [...failures.values()], ...(truncated.length ? { truncated } : {}) };
}

export async function listing(ctx: WorkCtx, selected: Pair[], view: QueueView, cursor: string | null, verify: Verify) {
  const pairs = distinctPairs(selected);
  const cells = cellsOf(selected);
  const displays = viewDisplays(view) ?? [];
  const reads = viewReads(view, displays);
  const statuses = reads.statuses;
  const lists = cursor === null ? pairs.flatMap(pair => statuses.map(status => ({ pair, status, after: '' })))
    : decodeCursor(cursor, view, pairs);
  const frames = statuses.every(status => (finished as readonly string[]).includes(status));
  const [localReads, actives, page] = await Promise.all([
    mapLimited(cells, pairConcurrency, cell => localFacts(ctx, cell)),
    frames ? Promise.resolve(cells.map(() => ({ jobs: [] }))) : mapLimited(cells, pairConcurrency, cell => activeJobs(ctx, cell, verify)),
    pagedList(ctx, lists, verify),
  ]);
  verify();
  const factsByProfile = new Map(cells.map((cell, index) => [cell.profile, localReads[index].facts]));
  const jobs = new Map(cells.flatMap((cell, index) => (actives[index].jobs ?? []).map(job =>
    [JSON.stringify([cell.profile, job.id, job.slug]), job] as const)));
  const items = page.items.map(item => {
    const job = jobs.get(JSON.stringify([item.profile, item.id, item.slug]));
    const facts = factsByProfile.get(item.profile) ?? emptyLocalCardFacts();
    const { blockers: _blockers, waitsOnOwner: _waits, ...shown } = item;
    const withStep = { ...shown, ...(job?.currentStep ? { currentStep: job.currentStep } : {}), ...heldStep(item.id, item.project, facts) };
    return { ...withStep, displayStatus: deriveWorkItemState(cardFactsFor(item, facts)).status };
  }).filter(item => view === 'all' || displays.includes(item.displayStatus));
  const report = failureReport(page.failures, workUnavailable);
  if (!page.read && page.failures.length) return { items: [], unavailable: workUnavailable, ...report };
  const failed = [...new Set(page.failures.map(failure => failure.where))];
  return { items, ...(page.next.length ? { nextCursor: encodeCursor(view, page.next) } : {}),
    ...(failed.length ? { unavailable: `无法读取 ${failed.join('、')} 的工单。` } : {}), ...report };
}

export async function tasks(ctx: WorkCtx, cells: Cell[], verify: Verify) {
  const { source, at, listTimeoutMs } = ctx;
  const lists = await mapLimited(cells, pairConcurrency, async cell => {
    const result = await source.tasks(at(cell, listTimeoutMs));
    verify();
    const raw = decoded(result)?.tasks;
    return Array.isArray(raw) ? { rows: projectRows(raw, value => taskRow(value, cell)) }
      : { failure: readFailure(cell.profile, '读取任务列表', 'task list', cell, listTimeoutMs, result, '任务列表（tasks）') };
  });
  const failures = lists.flatMap(list => list.failure ? [list.failure] : []);
  const report = failureReport(failures, taskUnavailable);
  if (failures.length === cells.length) return { tasks: [], unavailable: taskUnavailable, ...report };
  return { tasks: lists.flatMap(list => list.rows ?? []),
    ...(failures.length ? { unavailable: `无法读取 ${failures.map(failure => failure.where).join('、')} 的任务。` } : {}), ...report };
}
