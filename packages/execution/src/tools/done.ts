import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { checkDone as check, factsOf, handoffs, laneItems, oweKey, ownerReply, passed, settle, short, type Evidence, type Facts, type Item, type RunParts } from '@polyforge/workflow/host';
import { ticketWords } from '../butler/words.ts';
import { capsuleDir, type Run } from '../guard/index.ts';
import { owesOf, planFor } from './check.ts';
import { frozenLane, heads } from './snapshot.ts';
import type { ToolOptions } from './index.ts';

export { running } from '@polyforge/workflow/host';

export function repoLabel(run: Run, row: Pick<Evidence, 'repo' | 'cwd'>): string | undefined {
  const repo = row.repo ?? (frozenLane(run.lane).repos ?? []).find(({ dir }) => row.cwd === dir || row.cwd.startsWith(dir + '/'))?.name;
  return repo ? `仓 ${repo}` : undefined;
}

function proof({ dir, rows }: Facts, name: string, commits: string[], what: string): Item {
  const proofs = [...rows.filter(passed), ...handoffs(dir).filter(h => h.status === 'done')];
  const unproven = commits.filter(head => !proofs.some(p => p.heads[name]?.head === head));
  return { key: `merge:${name}`, waivable: true, ...(unproven.length && { why: `${what} ${unproven.map(short).join('、')} 没有验证过` }) };
}

function merged(facts: Facts): Item[] {
  const heads = new Map<string, Set<string>>();
  for (const { change } of facts.ledger) {
    if (change.kind !== 'tool.done' || change.tool !== 'merge' || !change.result) continue;
    for (const { name, head, commit } of (change.result as { repos: { name: string; head: string; commit?: string }[] }).repos) {
      if (commit) heads.set(name, (heads.get(name) ?? new Set()).add(head));
    }
  }
  return [...heads].map(([name, all]) => proof(facts, name, [...all], '合入的提交'));
}

async function wrapReport({ workItem }: ToolOptions, wi: string): Promise<Item> {
  if (!workItem) throw new Error('Work item service unavailable');
  const item = await workItem(wi).catch(cause => {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, '连不上 AIHub，稍后重试', undefined, { cause });
  });
  return { key: 'wrap_report', ...(!item.attrs?.wrap_report && { why: '还没登记收尾，先执行 pf run wrap' }) };
}

export function ticketOwes(options: ToolOptions): NonNullable<RunParts['owed']> {
  return async wi => {
    const report = await wrapReport(options, wi);
    return facts => [report, ...merged(facts)];
  };
}

export function checkDone(options: ToolOptions, input: Parameters<typeof check>[2]) {
  return check(options, {
    dir: wi => capsuleDir(options.root, wi),
    words: ticketWords,
    heads,
    plan: planFor,
    where: repoLabel,
    owed: ticketOwes(options),
  }, input);
}

export async function checkMerge(options: ToolOptions, run: Run, { step, repos, perOwner }: { step: string; repos: string[]; perOwner?: string }) {
  await ownerReply(options, { words: ticketWords }, run, perOwner);
  if (!repos.length) return [];
  const facts = await factsOf(options, { dir: wi => capsuleDir(options.root, wi), heads }, run);
  const { steps, done = [] } = frozenLane(run.lane).header;
  const before = steps.slice(0, steps.findIndex(s => s.id === step));
  const keys = done.map(oweKey).filter(key => before.some(s => owesOf(s).includes(key)));
  const planned = await laneItems({ plan: planFor, where: repoLabel }, facts, keys, before);
  const proofs = repos.map(name => proof(facts, name, [facts.current[name]!.head], '要合入的提交'));
  const items = [...planned, ...proofs];
  return settle(items, perOwner).waived;
}
