import { PfError } from '@polyforge/kernel';
import { LANE_VERDICTS, scriptOf, type LaneStep } from '@polyforge/contract';
import { ERROR_CODES } from '@polyforge/contract/host';
import {
  checkDone as check, checkKey, commandText, factsOf, failedEvidence, handoffs, isFresh, laneItems,
  oweKey, oweParts, ownerReply, passed, settle, type Evidence, type Facts, type Item, type RunParts,
} from '@polyforge/workflow/host';
import { ticketWords } from '../butler/words.ts';
import { capsuleDir, type Run } from '../guard/index.ts';
import { noChecksWhy, owesOf, planFor, type Planned } from './check.ts';
import { frozenLane, headOf, headsOf, rowVersion, stampOf, type Heads } from './snapshot.ts';
import type { ToolOptions } from './index.ts';

export { running } from '@polyforge/workflow/host';

const short = (sha: string | undefined) => sha?.slice(0, 7) ?? '未知';

export function repoLabel(run: Run, row: Pick<Evidence, 'repo' | 'cwd'>): string | undefined {
  const repo = row.repo ?? (frozenLane(run.lane).repos ?? []).find(({ dir }) => row.cwd === dir || row.cwd.startsWith(dir + '/'))?.name;
  return repo ? `仓 ${repo}` : undefined;
}

export function staleHeads({ current }: Facts, last: Evidence): string {
  const now = headsOf(current);
  const atLast = headsOf(last);
  const moved = Object.keys(now).filter(name => now[name]!.head !== atLast[name]?.head);
  const at = (from: Heads) => moved.map(name => (Object.keys(now).length > 1 ? `${name} ` : '') + short(from[name]?.head)).join('、');
  return `最后一次跑在 ${at(atLast)}，现在是 ${at(now)}`;
}

export function ticketCheckFields(step: LaneStep | undefined, header: Record<string, string>) {
  const allowed = LANE_VERDICTS as readonly string[];
  if (step?.metric === 'review' && header.verdict && !allowed.includes(header.verdict)) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, 'Invalid verdict');
  }
}

export function ticketFieldPass(name: string, value: string, step: LaneStep | undefined): string | undefined {
  if (name === 'verdict' && !step?.fields?.verdict?.pass && value === 'redo') return '评审结论是 redo';
}

function planEvidence(facts: Facts, key: string, step: string, planned: Planned): Item {
  const why: string[] = [];
  if (planned.unconfigured.length) why.push(noChecksWhy(facts.run, planned.unconfigured));
  if (!planned.commands.length) {
    return why.length ? { key, why: why.join('；') } : { key, note: '当前计划里没有要跑的命令' };
  }
  const ran = facts.rows.filter(e => e.label === oweParts(key).name);
  const fresh = ran.filter(e => isFresh(facts.current.version, rowVersion(e)));
  if (!fresh.length) {
    why.push(ran.length ? staleHeads(facts, ran.at(-1)!) : `步骤 ${step} 没有跑过`);
    return { key, why: why.join('；') };
  }
  const last = new Map(fresh.map(e => [checkKey(e), e]));
  for (const c of planned.commands) {
    const row = last.get(checkKey(c));
    if (!row) why.push(`${commandText(c.argv)} 没跑（仓 ${c.repo}）`);
    else if (!passed(row)) why.push(failedEvidence(facts, row, repoLabel));
  }
  return { key, ...(why.length && { why: why.join('；') }) };
}

export async function ticketJudge(facts: Facts, key: string, taken: readonly LaneStep[]): Promise<Item | undefined> {
  const { kind, name } = oweParts(key);
  if (kind !== 'evidence') return undefined;
  let planned: Planned | undefined;
  try { planned = await planFor(facts.run, facts.dir, taken[0]?.id ?? '', name); }
  catch (error) { return { key, why: `计划算不出来：${(error as Error).message.replace(/\s+/g, ' ')}` }; }
  if (!planned) return undefined;
  return planEvidence(facts, key, taken.map(s => s.id).join('、'), planned);
}

export function scriptSteps(run: Run): Set<string> {
  return new Set(
    frozenLane(run.lane).header.steps
      .filter(step => step.run === 'tool:script' || scriptOf(step) !== undefined)
      .map(step => step.id),
  );
}

function proof({ run, dir, rows }: Facts, name: string, commits: string[], what: string): Item {
  const scripts = scriptSteps(run);
  const proofs = [
    ...rows.filter(row => !row.synthetic && passed(row)),
    ...handoffs(dir).filter(h => h.status === 'done' && !scripts.has(h.step)),
  ];
  const unproven = commits.filter(head => !proofs.some(p => headOf(p, name) === head));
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
    stamp: stampOf,
    rowVersion,
    judge: ticketJudge,
    fieldPass: ticketFieldPass,
    where: repoLabel,
    stale: staleHeads,
    owed: ticketOwes(options),
  }, input);
}

export async function checkMerge(options: ToolOptions, run: Run, { step, repos, perOwner }: { step: string; repos: string[]; perOwner?: string }) {
  await ownerReply(options, { words: ticketWords }, run, perOwner);
  if (!repos.length) return [];
  const facts = await factsOf(options, { dir: wi => capsuleDir(options.root, wi), stamp: stampOf }, run);
  const { steps, done = [] } = frozenLane(run.lane).header;
  const before = steps.slice(0, steps.findIndex(s => s.id === step));
  const keys = done.map(oweKey).filter(key => before.some(s => owesOf(s).includes(key)));
  const currentHeads = headsOf(facts.current);
  const planned = await laneItems({
    judge: ticketJudge, fieldPass: ticketFieldPass, rowVersion, where: repoLabel, stale: staleHeads, words: ticketWords,
  }, facts, keys, before);
  const proofs = repos.map(name => proof(facts, name, [currentHeads[name]!.head], '要合入的提交'));
  const items = [...planned, ...proofs];
  return settle(items, perOwner).waived;
}
