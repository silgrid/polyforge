import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { scriptOf, type LaneStep } from '@polyforge/contract';
import { oweKey } from '../model/header.ts';
import { project as replay, startsStep, type Run } from '../model/run.ts';
import { checkKey, hasFile, isFresh, oweParts, owesOf } from './check.ts';
import type { Guard } from './guard.ts';
import { evidence, handoffs, passed, type Evidence, type Heads } from './records.ts';
import { frozenLane, reposOf } from './snapshot.ts';
import type { Planned, RunOptions, RunParts, StepSettings } from './step.ts';

export type Item = { key: string; why?: string; note?: string; waivable?: boolean };
export type Facts = { run: Run; dir: string; current: Heads; rows: Evidence[]; ledger: ReturnType<Guard['ledger']> };

export const short = (sha: string | undefined) => sha?.slice(0, 7) ?? '未知';
const command = (argv: string[]) => (argv[0] === 'sh' && argv[1] === '-c' ? argv[2]! : argv.join(' ')).replace(/\s+/g, ' ').trim();
function red({ run }: Facts, e: Evidence): string {
  const repo = e.repo ?? reposOf(run.lane).find(({ dir }) => e.cwd === dir || e.cwd.startsWith(dir + '/'))?.name;
  return `${command(e.argv)} 没通过（${repo ? `仓 ${repo}，` : ''}退出码 ${e.exit}，证据 ${e.id}）`;
}

export function running(guard: Guard, wi: string): string[] {
  const { session, tool, step } = guard.get(wi);
  return [
    ...(session ? [`步骤 ${step} 还在跑`] : []), ...(tool ? [tool === 'script' ? `脚本 ${step} 还在跑` : `工具 ${tool} 还在跑`] : []),
    ...Object.entries(guard.members(wi).woken).filter(([, woken]) => woken.live).map(([id]) => `步骤 ${id} 还醒着`),
  ];
}

function stale({ current }: Facts, last: Evidence): string {
  const moved = Object.keys(current).filter(name => current[name]!.head !== last.heads[name]?.head);
  const at = (from: Heads) => moved.map(name => (Object.keys(current).length > 1 ? `${name} ` : '') + short(from[name]?.head)).join('、');
  return `最后一次跑在 ${at(last.heads)}，现在是 ${at(current)}`;
}

async function planEvidence(facts: Facts, key: string, step: string, planned: Planned): Promise<Item> {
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

function lastRound({ ledger, run }: Facts, of: (step: string) => boolean): number {
  let replayed: Run | undefined, round = 0;
  for (const entry of ledger) {
    replayed = replay(run.wi, replayed, entry);
    if (startsStep(entry.change) && of(replayed.step)) round = replayed.round;
  }
  return round;
}

function roundEvidence(facts: Facts, key: string, step: string, owing: Set<string>): Item {
  const round = lastRound(facts, id => owing.has(id));
  const ran = facts.rows.filter(e => e.label === oweParts(key).name && owing.has(e.step) && e.round === round);
  const fresh = ran.filter(e => isFresh(facts.current, e.heads));
  if (!fresh.length) return { key, why: ran.length ? stale(facts, ran.at(-1)!) : `步骤 ${step} 最后一轮没有跑过` };
  const why = [...new Map(fresh.map(e => [e.unit ? `unit ${e.unit}` : checkKey(e), e])).values()].filter(e => !passed(e)).map(e => red(facts, e));
  return { key, ...(why.length && { why: why.join('；') }) };
}

async function declared({ plan }: Pick<RunParts, 'plan'>, facts: Facts, key: string, steps: readonly LaneStep[]): Promise<Item[]> {
  const { run, dir } = facts;
  const settings: StepSettings = run.settings;
  const owing = steps.filter(s => owesOf(s).includes(key));
  const taken = owing.filter(s => !settings.step?.[s.id]?.skip);
  if (owing.length && !taken.length) return [];
  const { kind, name } = oweParts(key);
  if (kind === 'file') return [{ key, ...(!hasFile(dir, name) && { why: '没有这个文件' }) }];
  const step = taken.map(s => s.id).join('、');
  const ids = new Set(taken.map(s => s.id));
  if (kind === 'handoff') {
    const programs = new Set(taken.filter(scriptOf).map(s => s.id));
    const last = handoffs(dir).findLast(h => ids.has(h.step) && (!programs.has(h.step) || h.round === lastRound(facts, id => id === h.step)));
    const why = !last ? `步骤 ${step} 没有交接` : last.status !== 'done' ? `步骤 ${last.step} 最后一次交接是 ${last.status}`
      : !last.header[name] ? `步骤 ${last.step} 最后一次交接没写 ${name}`
      : name === 'verdict' && last.header[name] === 'redo' ? '评审结论是 redo' : undefined;
    return [{ key, why }];
  }
  let planned;
  try { planned = await plan(run, dir, taken[0]?.id ?? '', name); }
  catch (error) { return [{ key, why: `计划算不出来：${(error as Error).message.replace(/\s+/g, ' ')}` }]; }
  return [planned ? await planEvidence(facts, key, step, planned) : roundEvidence(facts, key, step, ids)];
}

export async function ownerReply({ mailbox, hub }: RunOptions, { words }: Pick<RunParts, 'words'>, { wi, lane }: Run, perOwner: string | undefined) {
  if (!perOwner) return;
  const message = await mailbox?.ownerMessage?.({ hub, project: lane.project }, perOwner);
  if (!message || (message.workItem ?? message.ref?.wi) !== wi) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, words.notReply(perOwner));
  }
}

export async function factsOf({ guard }: RunOptions, { dir: dirOf, heads }: Pick<RunParts, 'dir' | 'heads'>, run: Run): Promise<Facts> {
  const dir = dirOf(run.wi);
  return { run, dir, current: await heads(run), rows: evidence(dir), ledger: guard.ledger(run.wi) };
}

export async function laneItems(parts: Pick<RunParts, 'plan'>, facts: Facts, keys: string[], steps: readonly LaneStep[]): Promise<Item[]> {
  const items: Item[] = [];
  for (const key of keys) items.push(...(await declared(parts, facts, key, steps)).map(item => ({ ...item, waivable: true })));
  return items;
}

export function settle(items: Item[], perOwner: string | undefined) {
  const waived = perOwner ? items.filter(item => item.why && item.waivable) : [];
  const missing = items.filter(item => item.why && !waived.includes(item));
  const lines = [...missing, ...items.filter(item => !item.why)].map(({ key, why, note }) =>
    why ? `- 缺 ${key}：${why}` : `- 有 ${key}${note ? `：${note}` : ''}`);
  if (missing.length) throw new PfError(ERROR_CODES.ErrDaemonConflict, [`完成检查没过，缺 ${missing.length} 项`, ...lines].join('\n'));
  return { waived: waived.map(item => item.key), lines };
}

export async function checkDone(options: RunOptions, parts: Pick<RunParts, 'dir' | 'heads' | 'plan' | 'owed' | 'words'>, { wi, why, perOwner }: { wi: string; why: string; perOwner?: string }) {
  const { guard } = options;
  const run = guard.get(wi);
  await ownerReply(options, parts, run, perOwner);
  const more = await parts.owed?.(wi);
  const facts = await factsOf(options, parts, run);
  const { steps, done = [] } = frozenLane(run.lane).header;
  const items = [...await laneItems(parts, facts, done.map(oweKey), steps), ...more?.(facts) ?? []];
  const busy = running(guard, wi);
  if (busy.length) items.unshift({ key: 'idle', why: busy.join('；') });
  const { waived, lines } = settle(items, perOwner);
  return { why: waived.length ? `${why}（所有者放行：${waived.join('、')}）` : why, checks: lines };
}
