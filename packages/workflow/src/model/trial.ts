import { LANE_TRIAL_PATHS, scriptOf, type LaneHeader, type LaneStep, type LaneTrialPath } from '@polyforge/contract';
import { errorText } from '@polyforge/kernel';
import { parse } from 'yaml';
import { oweKey } from './header.ts';

export type TrialFlags = Partial<Record<string, readonly string[]>>;
export type TrialSays = {
  flags?: Record<string, boolean>;
  handoff?: Record<string, string>;
  red?: string[];
  missing?: string[];
  status?: 'fail' | 'ask';
};
export type TrialItem = { step: string; says: TrialSays };
export type TrialScript =
  | { items: TrialItem[]; end: 'done' | 'ask' | 'fail' }
  | { reason: string }
  | { at?: string; error: string; flag?: string };
export type TrialData = { paths: Partial<Record<LaneTrialPath, TrialScript>>; problems: string[] };

class TrialError extends Error {
  readonly at?: string;
  readonly flag?: string;
  constructor(message: string, at?: string, flag?: string) {
    super(message);
    this.at = at;
    this.flag = flag;
  }
}

const names = Object.keys(LANE_TRIAL_PATHS) as LaneTrialPath[];
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every(item => typeof item === 'string' && item);
const scalar = (value: unknown) => ['string', 'number', 'boolean'].includes(typeof value) && value !== '';

function readSays(step: LaneStep, value: unknown, extra: TrialFlags): TrialSays {
  const session = step.run === 'session';
  const script = scriptOf(step) !== undefined;
  const fail = (what: string) => new TrialError(`${step.id} ${what}`, step.id);
  const flagKeys = extra[step.run] ?? [];
  const baseKeys = session ? ['handoff', 'red', 'missing', 'status'] : script ? ['handoff', 'status'] : ['status'];
  const keys = [...flagKeys, ...baseKeys];
  if (!record(value)) throw fail(`要写成 {${step.id}: {…}}；可用的：${keys.join('、')}`);
  const unknown = Object.keys(value).find(key => !keys.includes(key));
  if (unknown) throw fail(`有不认识的写法 ${unknown}；可用的：${keys.join('、')}`);
  const flags: Record<string, boolean> = {};
  for (const key of flagKeys) {
    if (value[key] === undefined) continue;
    if (typeof value[key] !== 'boolean') throw new TrialError(`${step.id} 的 ${key} 只能写 true、false`, step.id, key);
    flags[key] = value[key];
  }
  const { handoff, red, missing, status } = value;
  if (handoff !== undefined && !(record(handoff) && Object.values(handoff).every(scalar))) throw fail('的 handoff 要写成 {字段: 值}');
  if (red !== undefined && !strings(red)) throw fail('的 red 要写成证据名的列表');
  if (missing !== undefined && !strings(missing)) throw fail("的 missing 要写成列表，例如 ['file:artifacts/a.md']");
  const statuses = session || script ? ['fail', 'ask'] : ['fail'];
  if (status !== undefined && !statuses.includes(status as string)) throw fail(`的 status 只能写 ${statuses.join('、')}`);
  const owes = (step.owes ?? []).map(oweKey);
  const extraMissing = missing?.find(key => !owes.includes(key));
  if (extraMissing) throw fail(`不欠 ${extraMissing}；可用的：${owes.join('、') || '（这一步什么都不欠）'}`);
  return {
    ...(Object.keys(flags).length && { flags }),
    ...(handoff && { handoff: Object.fromEntries(Object.entries(handoff).map(([key, field]) => [key, String(field)])) }),
    ...(red && { red }),
    ...(missing && { missing }),
    ...(status !== undefined && { status: status as 'fail' | 'ask' }),
  };
}

function readPath(name: LaneTrialPath, value: unknown, header: LaneHeader, extra: TrialFlags): TrialScript {
  if (value === undefined) return { error: `试跑数据里没有写 ${name}；不适用就写一句原因` };
  if (typeof value === 'string' && value.trim()) return { reason: value.trim() };
  if (!Array.isArray(value) || !value.length) return { error: `${name} 要写成步骤的列表，或一句不适用的原因` };
  const items: TrialItem[] = [];
  try {
    for (const [index, item] of value.entries()) {
      const entry = typeof item === 'string'
        ? [item, {}]
        : record(item) && Object.keys(item).length === 1 ? Object.entries(item)[0]! : undefined;
      if (!entry) throw new TrialError(`${name} 的第 ${index + 1} 项要写成步骤名，或 {步骤名: {…}}`);
      const [id, says] = entry as [string, unknown];
      const step = header.steps.find(s => s.id === id);
      if (step) items.push({ step: id, says: readSays(step, says, extra) });
      else if (item !== 'ask' && item !== 'fail') {
        throw new TrialError(`试跑数据里的 ${id} 在工作流里没有了；可用的步骤：${header.steps.map(s => s.id).join('、')}`, id);
      } else if (index < value.length - 1) throw new TrialError(`${item} 只能写在最后`, item);
      else return { items, end: item };
    }
  } catch (error) {
    if (error instanceof TrialError) {
      return { error: error.message, ...(error.at !== undefined && { at: error.at }), ...(error.flag !== undefined && { flag: error.flag }) };
    }
    throw error;
  }
  return { items, end: 'done' };
}

export function parseTrial(text: string, header: LaneHeader, extra: TrialFlags = {}): TrialData {
  let doc: unknown;
  try {
    doc = parse(text);
  } catch (error) {
    return { paths: {}, problems: [`trial.yaml 读不出来：${errorText(error)}`] };
  }
  if (!record(doc)) return { paths: {}, problems: [`trial.yaml 要写 ${names.join('、')} 四条路`] };
  const data = doc;
  return {
    paths: Object.fromEntries(names.map(name => [name, readPath(name, data[name], header, extra)])),
    problems: Object.keys(data).filter(key => !names.includes(key as LaneTrialPath))
      .map(key => `试跑数据有不认识的键 ${key}；可用的：${names.join('、')}`),
  };
}
