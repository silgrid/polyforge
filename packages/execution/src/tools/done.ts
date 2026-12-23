import { join } from 'node:path';
import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import type { FrozenSettings } from '@polyforge/workspace';
import { oweKey } from '@polyforge/workflow';
import { project as replay, type Guard, type Run } from '../guard/index.ts';
import { checkKey, hasFile, isFresh, oweParts, owesOf, planFor } from './check.ts';
import { evidence, handoffs, type Evidence, type Heads } from './records.ts';
import { frozenLane, heads } from './snapshot.ts';
import type { ToolOptions } from './index.ts';

/** `why` says what is missing; without it the item is there. Only a waivable item can be let through by the owner. */
type Item = { key: string; why?: string; note?: string; waivable?: boolean };
type Facts = { run: Run; dir: string; current: Heads; rows: Evidence[]; ledger: ReturnType<Guard['ledger']> };

const short = (sha: string | undefined) => sha?.slice(0, 7) ?? '未知';
const passed = (e: Evidence) => e.expect === 'fail' ? e.exit !== 0 : e.exit === 0;
// A refusal is read line by line, so a command never brings its own line breaks.
const command = (argv: string[]) => (argv[0] === 'sh' && argv[1] === '-c' ? argv[2]! : argv.join(' ')).replace(/\s+/g, ' ').trim();
function red({ run }: Facts, e: Evidence): string {
  const repo = e.repo ?? frozenLane(run.lane).repos.find(({ dir }) => e.cwd === dir || e.cwd.startsWith(dir + '/'))?.name;
  return `${command(e.argv)} 没通过（${repo ? `仓 ${repo}，` : ''}退出码 ${e.exit}，证据 ${e.id}）`;
}

/** The session, tool or woken steps still at work on the ticket. */
export function running(guard: Guard, wi: string): string[] {
  const { session, tool, step } = guard.get(wi);
  return [
    ...(session ? [`步骤 ${step} 还在跑`] : []), ...(tool ? [`工具 ${tool} 还在跑`] : []),
    ...Object.entries(guard.members(wi).woken).filter(([, woken]) => woken.live).map(([id]) => `步骤 ${id} 还醒着`),
  ];
}

function stale({ current }: Facts, last: Evidence): string {
  const moved = Object.keys(current).filter(name => current[name]!.head !== last.heads[name]?.head);
  const at = (from: Heads) => moved.map(name => (Object.keys(current).length > 1 ? `${name} ` : '') + short(from[name]?.head)).join('、');
  return `最后一次跑在 ${at(last.heads)}，现在是 ${at(current)}`;
}

async function planEvidence(facts: Facts, key: string, step: string, planned: NonNullable<Awaited<ReturnType<typeof planFor>>>): Promise<Item> {
  if (!planned.commands.length) return { key, note: '当前计划里没有要跑的命令' };
  const ran = facts.rows.filter(e => e.label === oweParts(key).name);
  const fresh = ran.filter(e => isFresh(facts.current, e.heads));
  if (!fresh.length) return { key, why: ran.length ? stale(facts, ran.at(-1)!) : `步骤 ${step} 没有跑过` };
  const last = new Map(fresh.map(e => [checkKey(e), e]));
  const why = planned.commands.flatMap(c => {
    const row = last.get(checkKey(c));
    return !row ? [`${command(c.argv)} 没跑（仓 ${c.repo}）`] : passed(row) ? [] : [red(facts, row)];
  });
  return { key, ...(why.length && { why: why.join('；') }) };
}

/** Evidence of any other label: the last run of each check in the last round of the steps that owe it. */
function roundEvidence(facts: Facts, key: string, step: string, owing: Set<string>): Item {
  let replayed: Run | undefined, round = 0;
  for (const entry of facts.ledger) {
    replayed = replay(facts.run.wi, replayed, entry);
    if (entry.change.kind === 'step.started' && owing.has(replayed.step)) round = replayed.round;
  }
  const ran = facts.rows.filter(e => e.label === oweParts(key).name && owing.has(e.step) && e.round === round);
  const fresh = ran.filter(e => isFresh(facts.current, e.heads));
  if (!fresh.length) return { key, why: ran.length ? stale(facts, ran.at(-1)!) : `步骤 ${step} 最后一轮没有跑过` };
  const why = [...new Map(fresh.map(e => [e.unit ? `unit ${e.unit}` : checkKey(e), e])).values()].filter(e => !passed(e)).map(e => red(facts, e));
  return { key, ...(why.length && { why: why.join('；') }) };
}

async function declared(facts: Facts, key: string): Promise<Item[]> {
  const { run, dir } = facts;
  const settings: FrozenSettings = run.settings;
  const owing = frozenLane(run.lane).header.steps.filter(s => owesOf(s).includes(key));
  const taken = owing.filter(s => !settings.step?.[s.id]?.skip);
  if (owing.length && !taken.length) return [];
  const { kind, name } = oweParts(key);
  if (kind === 'file') return [{ key, ...(!hasFile(dir, name) && { why: '没有这个文件' }) }];
  const step = taken.map(s => s.id).join('、');
  const ids = new Set(taken.map(s => s.id));
  if (kind === 'handoff') {
    const last = handoffs(dir).findLast(h => ids.has(h.step));
    const why = !last ? `步骤 ${step} 没有交接` : last.status !== 'done' ? `步骤 ${last.step} 最后一次交接是 ${last.status}`
      : !last.header[name] ? `步骤 ${last.step} 最后一次交接没写 ${name}`
      : name === 'verdict' && last.header[name] === 'redo' ? '评审结论是 redo' : undefined;
    return [{ key, why }];
  }
  let planned;
  try { planned = await planFor(run, dir, taken[0]?.id ?? '', name); }
  catch (error) { return [{ key, why: `计划算不出来：${(error as Error).message.replace(/\s+/g, ' ')}` }]; }
  return [planned ? await planEvidence(facts, key, step, planned) : roundEvidence(facts, key, step, ids)];
}

/** Each merged repository needs passing evidence, or a step that handed off done, on the commit that went in. */
function merged({ dir, rows, ledger }: Facts): Item[] {
  const heads = new Map<string, Set<string>>();
  for (const { change } of ledger) {
    if (change.kind !== 'tool.done' || change.tool !== 'merge' || !change.result) continue;
    for (const { name, head, commit } of (change.result as { repos: { name: string; head: string; commit?: string }[] }).repos) {
      if (commit) heads.set(name, (heads.get(name) ?? new Set()).add(head));
    }
  }
  const proofs = [...rows.filter(passed), ...handoffs(dir).filter(h => h.status === 'done')];
  return [...heads].map(([name, all]) => {
    const unproven = [...all].filter(head => !proofs.some(p => p.heads[name]?.head === head));
    return { key: `merge:${name}`, waivable: true, ...(unproven.length && { why: `合入的提交 ${unproven.map(short).join('、')} 没有验证过` }) };
  });
}

async function wrapReport({ workItem }: ToolOptions, wi: string): Promise<Item> {
  if (!workItem) throw new Error('Work item service unavailable');
  const item = await workItem(wi).catch(cause => {
    throw new PfError(ERROR_CODES.ErrDaemonHubUnavailable, '连不上 AIHub，稍后重试', undefined, { cause });
  });
  return { key: 'wrap_report', ...(!item.attrs?.wrap_report && { why: '还没登记收尾，先执行 pf run wrap' }) };
}

/**
 * Checks a run before `--done` is written and changes nothing. Returns the reason to record and the item lines;
 * refuses with the fixed lines the conversation page reads.
 */
export async function checkDone(options: ToolOptions, { wi, why, perOwner }: { wi: string; why: string; perOwner?: string }) {
  const { guard, root } = options;
  const run = guard.get(wi);
  if (perOwner) {
    const message = await options.mailbox?.ownerMessage?.({ hub: options.hub, project: run.lane.project }, perOwner);
    if (!message || (message.workItem ?? message.ref?.wi) !== wi) {
      throw new PfError(ERROR_CODES.ErrDaemonBadInput, `不能放行：${perOwner} 不是所有者对这张票的正式答复`);
    }
  }
  const report = await wrapReport(options, wi);
  const dir = join(root, wi);
  const facts: Facts = { run, dir, current: await heads(run), rows: evidence(dir), ledger: guard.ledger(wi) };
  const items: Item[] = [];
  for (const key of (frozenLane(run.lane).header.done ?? []).map(oweKey)) {
    items.push(...(await declared(facts, key)).map(item => ({ ...item, waivable: true })));
  }
  items.push(report, ...merged(facts));
  // Read last: mail can wake a step while the plan is worked out, and that moves no round for --expect to catch.
  const busy = running(guard, wi);
  if (busy.length) items.unshift({ key: 'idle', why: busy.join('；') });
  const waived = perOwner ? items.filter(item => item.why && item.waivable) : [];
  const missing = items.filter(item => item.why && !waived.includes(item));
  const lines = [...missing, ...items.filter(item => !item.why)].map(({ key, why, note }) =>
    why ? `- 缺 ${key}：${why}` : `- 有 ${key}${note ? `：${note}` : ''}`);
  if (missing.length) throw new PfError(ERROR_CODES.ErrDaemonConflict, [`完成检查没过，缺 ${missing.length} 项`, ...lines].join('\n'));
  return { why: waived.length ? `${why}（所有者放行：${waived.map(item => item.key).join('、')}）` : why, checks: lines };
}
