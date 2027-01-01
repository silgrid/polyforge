import { PfError } from '@polyforge/kernel';
import { ERROR_CODES } from '@polyforge/contract/host';
import { actionOf, scriptOf, type LaneActionMeta, type LaneStep } from '@polyforge/contract';
import { oweKey } from '../model/header.ts';
import { lastRound, type Run } from '../model/run.ts';
import { checkKey, hasFile, isFresh, oweParts, owesOf } from './check.ts';
import type { Guard } from './guard.ts';
import { evidence, handoffs, passed, type Evidence, type VersionMark } from './records.ts';
import { laneHeader } from './snapshot.ts';
import type { RunOptions, RunParts, StepSettings } from './step.ts';

export type Item = { key: string; why?: string; note?: string; waivable?: boolean };
export type Facts = {
  run: Run;
  dir: string;
  current: VersionMark;
  rows: Evidence[];
  ledger: ReturnType<Guard['ledger']>;
  actions?: Readonly<Record<string, LaneActionMeta>>;
};

export function commandText(argv: string[]) {
  return (argv[0] === 'sh' && argv[1] === '-c' && argv[2] !== undefined ? argv[2] : argv.join(' ')).replace(/\s+/g, ' ').trim();
}
export function failedEvidence({ run }: Facts, e: Evidence, where?: RunParts['where']): string {
  const at = where?.(run, e);
  return `${commandText(e.argv)} 没通过（${at ? `${at}，` : ''}退出码 ${e.exit}，证据 ${e.id}）`;
}

export function running(guard: Guard, runId: string): string[] {
  const { session, tool, step } = guard.get(runId);
  const action = tool ? guard.action(tool) : undefined;
  return [
    ...(session ? [`步骤 ${step} 还在运行`] : []),
    ...(tool ? [action?.mode === 'background' ? `${action.label} ${step} 还在运行` : `工具 ${tool} 还在运行`] : []),
    ...Object.entries(guard.members(runId).woken).filter(([, woken]) => woken.live).map(([id]) => `步骤 ${id} 还醒着`),
  ];
}

function roundEvidence(
  parts: Pick<RunParts, 'rowVersion' | 'where' | 'stale' | 'words'>,
  facts: Facts, key: string, step: string, owing: Set<string>,
): Item {
  const round = lastRound(facts.run.wi, facts.ledger, id => owing.has(id), facts.actions);
  const ran = facts.rows.filter(e => e.label === oweParts(key).name && owing.has(e.step) && e.round === round);
  const fresh = ran.filter(e => isFresh(facts.current.version, parts.rowVersion?.(e) ?? e.version));
  if (!fresh.length) {
    return { key, why: ran.length ? (parts.stale?.(facts, ran.at(-1)!) ?? parts.words.stale) : `步骤 ${step} 最后一轮没有跑过` };
  }
  const latest = [...new Map(fresh.map(e => [e.unit ? `unit ${e.unit}` : checkKey(e), e])).values()];
  const why = latest.filter(e => !passed(e)).map(e => failedEvidence(facts, e, parts.where));
  return { key, ...(why.length && { why: why.join('；') }) };
}

async function declared(
  parts: Pick<RunParts, 'judge' | 'fieldPass' | 'rowVersion' | 'where' | 'stale' | 'words'>,
  facts: Facts, key: string, steps: readonly LaneStep[],
): Promise<Item[]> {
  const { run, dir } = facts;
  const settings: StepSettings = run.settings;
  const owing = steps.filter(s => owesOf(s).includes(key));
  const taken = owing.filter(s => !settings.step?.[s.id]?.skip);
  if (owing.length && !taken.length) return [];
  const custom = await parts.judge?.(facts, key, taken);
  if (custom !== undefined) return [custom];
  const { kind, name } = oweParts(key);
  if (kind === 'file') return [{ key, ...(!hasFile(dir, name) && { why: '没有这个文件' }) }];
  const step = taken.map(s => s.id).join('、');
  const ids = new Set(taken.map(s => s.id));
  if (kind === 'handoff') {
    const programs = new Set(taken.filter(step => {
      const name = actionOf(step);
      return Boolean(scriptOf(step) || (name && facts.actions?.[name]?.mode === 'background'));
    }).map(s => s.id));
    const last = handoffs(dir).findLast(h =>
      ids.has(h.step) && (!programs.has(h.step) || h.round === lastRound(run.wi, facts.ledger, id => id === h.step, facts.actions)));
    const spec = last ? taken.find(s => s.id === last.step) : undefined;
    const pass = spec?.fields?.[name]?.pass;
    const value = last?.header[name];
    const why = !last ? `步骤 ${step} 没有交接`
      : last.status !== 'done' ? `步骤 ${last.step} 最后一次交接是 ${last.status}`
      : !value ? `步骤 ${last.step} 最后一次交接没写 ${name}`
      : pass ? (!pass.includes(value) ? `${name} 是 ${value}，不算通过` : undefined)
      : parts.fieldPass?.(name, value, spec);
    return [{ key, why }];
  }
  return [roundEvidence(parts, facts, key, step, ids)];
}

export async function ownerReply({ mailbox, hub }: RunOptions, { words }: Pick<RunParts, 'words'>, { wi: runId, lane }: Run, perOwner: string | undefined) {
  if (!perOwner) return;
  const message = await mailbox?.ownerMessage?.({ hub, project: lane.project }, perOwner);
  if (!message || (message.workItem ?? message.ref?.wi) !== runId) {
    throw new PfError(ERROR_CODES.ErrDaemonBadInput, words.notReply(perOwner));
  }
}

export async function factsOf(
  { guard }: RunOptions, { dir: dirOf, stamp: markOf }: Pick<RunParts, 'dir' | 'stamp'>, run: Run,
): Promise<Facts> {
  const dir = dirOf(run.wi);
  return { run, dir, current: await markOf?.(run) ?? {}, rows: evidence(dir), ledger: guard.ledger(run.wi), actions: guard.actionMeta() };
}

export async function laneItems(
  parts: Pick<RunParts, 'judge' | 'fieldPass' | 'rowVersion' | 'where' | 'stale' | 'words'>,
  facts: Facts, keys: string[], steps: readonly LaneStep[],
): Promise<Item[]> {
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

export async function checkDone(
  options: RunOptions,
  parts: Pick<RunParts, 'dir' | 'stamp' | 'rowVersion' | 'judge' | 'fieldPass' | 'where' | 'stale' | 'owed' | 'words'>,
  { wi: runId, why, perOwner }: { wi: string; why: string; perOwner?: string },
) {
  const { guard } = options;
  const run = guard.get(runId);
  await ownerReply(options, parts, run, perOwner);
  const more = await parts.owed?.(runId);
  const facts = await factsOf(options, parts, run);
  const { steps, done = [] } = laneHeader(run.lane);
  const items = [...await laneItems(parts, facts, done.map(oweKey), steps), ...more?.(facts) ?? []];
  const busy = running(guard, runId);
  if (busy.length) items.unshift({ key: 'idle', why: busy.join('；') });
  const { waived, lines } = settle(items, perOwner);
  return { why: waived.length ? `${why}（用户放行：${waived.join('、')}）` : why, checks: lines };
}
