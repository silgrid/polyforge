import {
  actionOf, findForwardCycle, isNonEmptyText, isRecord, isTextList, knownAction, LANE_FORMAT, scriptOf, stepUsesSession,
  type CoreLaneHeader, type CoreLaneStep, type LaneActionMeta, type LaneFields, type LaneHeader, type LaneOwe, type LaneStep,
} from '@polyforge/contract';
import { isMap, isNode, isPair, isScalar, isSeq, LineCounter, parse, parseDocument, stringify } from 'yaml';
export type { LaneHeader, LaneFiles, LaneStep, LanePin, LaneFields } from '@polyforge/contract';

export type ParsedInput =
  | { kind: 'param'; name: string; optional: boolean }
  | { kind: 'handoff'; step: string; field: string; optional: boolean }
  | { kind: 'file'; path: string; optional: boolean };

export function splitHead(md: string) {
  const match = /^---\r?\n(?:([\s\S]*?)\r?\n)??---(?:\r?\n|$)/.exec(md);
  return match ? { yaml: match[1] ?? '', body: md.slice(match[0].length) } : undefined;
}

export function splitLane(md: string) {
  const split = splitHead(md);
  if (!split) throw new Error('LANE.md 需要 --- 包围的 YAML 头');
  return split;
}

export function formatLane(header: LaneHeader, body: string) {
  return `---\n${stringify(header)}---\n${body}`;
}

function check(condition: unknown, field: string): asserts condition {
  if (!condition) throw new Error(`LANE.md 格式错误：${field}`);
}

function isRelativePath(name: string) {
  return isNonEmptyText(name) && name.split(/[\\/]/).every(s => s && s !== '.' && s !== '..');
}

function owe(value: unknown) {
  if (typeof value === 'string') return /^(file|handoff|evidence):\s*\S/.test(value);
  if (!isRecord(value) || Object.keys(value).length !== 1) return false;
  const [key, name] = Object.entries(value)[0];
  return ['file', 'handoff', 'evidence'].includes(key) && isNonEmptyText(name);
}

function fieldRule(value: unknown) {
  if (!isRecord(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every(k => k === 'in' || k === 'pass')) return false;
  const list = (items: unknown): items is string[] => isTextList(items) && items.length > 0 && items.every(v => !/[\r\n]/.test(v));
  if ('in' in value && !list(value.in)) return false;
  if ('pass' in value && !list(value.pass)) return false;
  if ('in' in value && 'pass' in value && !(value.pass as string[]).every(v => (value.in as string[]).includes(v))) return false;
  return true;
}

export function parseInputSource(value: unknown): ParsedInput | undefined {
  if (typeof value !== 'string') return undefined;
  const optional = value.endsWith('?');
  const raw = optional ? value.slice(0, -1) : value;
  const colon = raw.indexOf(':');
  if (colon <= 0) return undefined;
  const kind = raw.slice(0, colon);
  const rest = raw.slice(colon + 1);
  if (kind === 'param') {
    return /^[\w-]+$/.test(rest) ? { kind, name: rest, optional } : undefined;
  }
  if (kind === 'handoff') {
    const dot = rest.indexOf('.');
    if (dot <= 0) return undefined;
    const step = rest.slice(0, dot);
    const field = rest.slice(dot + 1);
    return /^[a-z][a-z0-9-]*$/.test(step) && /^[\w-]+$/.test(field) ? { kind, step, field, optional } : undefined;
  }
  if (kind === 'file') {
    return isRelativePath(rest) ? { kind, path: rest, optional } : undefined;
  }
  return undefined;
}

function inputLines(md?: string): Map<string, number> {
  const lines = new Map<string, number>();
  if (!md) return lines;
  const split = splitHead(md);
  if (!split) return lines;
  const lineCounter = new LineCounter();
  const doc = parseDocument(split.yaml, { lineCounter });
  const steps = doc.get('steps', true);
  if (!isSeq(steps)) return lines;
  for (let i = 0; i < steps.items.length; i++) {
    const item = steps.items[i];
    if (!isMap(item)) continue;
    const inputs = item.get('inputs', true);
    if (!inputs) continue;
    if (isNode(inputs) && inputs.range) {
      lines.set(String(i), lineCounter.linePos(inputs.range[0]).line + 1);
    }
    if (isMap(inputs)) {
      for (const pair of inputs.items) {
        if (!isPair(pair) || !isScalar(pair.key)) continue;
        const valRange = isNode(pair.value) ? pair.value.range : undefined;
        const offset = valRange?.[0] ?? pair.key.range?.[0];
        if (offset !== undefined) lines.set(`${i}\0${String(pair.key.value)}`, lineCounter.linePos(offset).line + 1);
      }
    }
  }
  return lines;
}

const atLine = (line: number | undefined, text: string) => (line ? `第 ${line} 行：${text}` : text);

export function oweKey(item: LaneOwe) {
  const [kind, name] = typeof item === 'string' ? [item.slice(0, item.indexOf(':')), item.slice(item.indexOf(':') + 1)] : Object.entries(item)[0]!;
  return `${kind}:${name.trim()}`;
}

export function laneName(name: string) {
  check(isNonEmptyText(name) && !/[\\/]/.test(name) && !name.startsWith('.') && !name.startsWith('_'), 'lane');
  return name;
}

export function relativeFile(name: string) {
  check(isRelativePath(name), `文件路径 ${name}`);
  return name;
}

export function parseHeader(md: string, name?: string, fields?: LaneFields): LaneHeader {
  return readHeader(md, name, false, fields);
}

export function parseCopyHeader(md: string, name?: string, fields?: LaneFields): LaneHeader {
  return readHeader(md, name, true, fields);
}

function validateStepInputs(
  step: LaneStep,
  index: number,
  isScript: boolean,
  lines: Map<string, number>,
  actions?: Readonly<Record<string, LaneActionMeta>>,
) {
  if (!('inputs' in step)) return;
  const stepLine = lines.get(String(index));
  check(isScript || stepUsesSession(step, actions), atLine(stepLine, `${step.id}.inputs 只有脚本和会话步骤能写`));
  check(isRecord(step.inputs), atLine(stepLine, `${step.id}.inputs`));
  for (const [key, value] of Object.entries(step.inputs)) {
    const line = lines.get(`${index}\0${key}`) ?? stepLine;
    check(/^[\w-]+$/.test(key), atLine(line, `${step.id}.inputs.${key}`));
    const badSource = `${step.id}.inputs.${key} 写法不对（应为 param:<参数>、handoff:<步骤>.<字段> 或 file:<路径>，末尾可加 ?）`;
    check(parseInputSource(value) !== undefined, atLine(line, badSource));
  }
}

function validateStepActions(
  step: LaneStep,
  isScript: boolean,
  actions?: Readonly<Record<string, LaneActionMeta>>,
) {
  if (!('actions' in step)) return;
  check(isScript, `${step.id}.actions 只有脚本步骤能写`);
  check(Array.isArray(step.actions), `${step.id}.actions 必须是动作名列表`);
  for (const name of step.actions) {
    check(isNonEmptyText(name), `${step.id}.actions 里的每一项必须是非空动作名`);
    check(name !== 'script', `${step.id}.actions 不能声明保留动作 script`);
    check(knownAction(name, actions), `${step.id}.actions 里的动作 ${name} 当前未登记`);
  }
}

function isSingleLineText(value: unknown): value is string {
  return isNonEmptyText(value) && !/[\r\n]/.test(value);
}

function isProgressPath(name: unknown): name is string {
  return typeof name === 'string' && isRelativePath(name) && !name.includes('\0') && !/^[a-zA-Z]:/.test(name);
}

function validateStepsNext(steps: readonly LaneStep[], ids: ReadonlySet<string>) {
  for (const step of steps) {
    if (!('next' in step)) continue;
    check(Array.isArray(step.next), `${step.id}.next 必须是列表`);
    const seen = new Set<string>();
    for (const item of step.next) {
      let to: string;
      if (typeof item === 'string') {
        check(isNonEmptyText(item), `${step.id}.next 目标必须是非空步骤 id`);
        to = item;
      } else {
        check(isRecord(item), `${step.id}.next 项必须是步骤 id 或 {to, when?}`);
        const keys = Object.keys(item);
        check(keys.every(k => k === 'to' || k === 'when'), `${step.id}.next 只允许 to 和 when`);
        check(isNonEmptyText(item.to), `${step.id}.next.to 必须是非空步骤 id`);
        if ('when' in item) check(isSingleLineText(item.when), `${step.id}.next.when 必须是单行非空说明`);
        to = item.to;
      }
      check(ids.has(to), `${step.id}.next 目标不存在：${to}`);
      check(to !== step.id, `${step.id}.next 不能指向自己`);
      check(!seen.has(to), `${step.id}.next 目标重复：${to}`);
      seen.add(to);
    }
  }
  const cycle = findForwardCycle(steps);
  check(!cycle, `steps 前向连接成环（${cycle?.join(' -> ')}），退回请写在 back`);
}

function validatePipelines(header: LaneHeader, stepsById: ReadonlyMap<string, LaneStep>) {
  if (!('pipelines' in header)) return;
  check(Array.isArray(header.pipelines) && header.pipelines.length > 0, 'pipelines 必须是非空列表');
  const claimed = new Set<string>();
  for (let i = 0; i < header.pipelines.length; i++) {
    const item = header.pipelines[i];
    const where = `pipelines[${i}]`;
    check(isRecord(item), `${where} 必须是对象`);
    const keys = Object.keys(item);
    check(keys.every(k => k === 'steps' || k === 'concurrent' || k === 'progress' || k === 'label'), `${where} 包含不支持的键`);
    check(isTextList(item.steps) && item.steps.length >= 2, `${where}.steps 至少包含两个步骤`);
    const inPipe = new Set<string>();
    for (const id of item.steps) {
      check(!inPipe.has(id), `${where}.steps 步骤重复：${id}`);
      const step = stepsById.get(id);
      check(step !== undefined, `${where}.steps 步骤不存在：${id}`);
      check(step.run === 'session', `${where}.steps 步骤 ${id} 必须是 session`);
      check(!claimed.has(id), `${where}.steps 步骤 ${id} 已属于其他流水线段`);
      inPipe.add(id);
      claimed.add(id);
    }
    if ('concurrent' in item) {
      check(isTextList(item.concurrent), `${where}.concurrent 必须是步骤 id 列表`);
      const seen = new Set<string>();
      for (const id of item.concurrent) {
        check(!seen.has(id), `${where}.concurrent 步骤重复：${id}`);
        check(inPipe.has(id), `${where}.concurrent 步骤 ${id} 必须属于本段 steps`);
        seen.add(id);
      }
    }
    check(isProgressPath(item.progress), `${where}.progress 必须是合法相对路径`);
    if ('label' in item) check(isSingleLineText(item.label), `${where}.label 必须是单行非空说明`);
  }
}

function readHeader(md: string, name: string | undefined, copy: boolean, fields?: LaneFields): LaneHeader {
  const h: LaneHeader = parse(splitLane(md).yaml);
  check(h?.format === LANE_FORMAT, `需要 format: ${LANE_FORMAT}`);
  check(laneName(h.lane) === (name ?? h.lane), `lane 应为 ${name}`);
  check(isNonEmptyText(h.summary) || (copy && h.summary === ''), 'summary');
  if ('max_rework' in h) check(Number.isInteger(h.max_rework) && h.max_rework! >= 0, 'max_rework');
  if ('exclusive' in h) check(typeof h.exclusive === 'boolean', 'exclusive');
  if ('params' in h) check(isRecord(h.params) && Object.values(h.params).every(v => typeof v === 'string'), 'params');
  if ('done' in h) check(Array.isArray(h.done) && h.done.every(owe), 'done');
  for (const [key, validate] of Object.entries(fields?.header ?? {})) {
    if (key in h) {
      const bad = validate((h as Record<string, unknown>)[key]);
      check(!bad, bad ?? key);
    }
  }
  check(Array.isArray(h.steps) && (copy || h.steps.length), 'steps');
  const lines = inputLines(md);
  const ids = new Set<string>();
  const stepFields = Object.entries(fields?.step ?? {});
  for (let i = 0; i < h.steps.length; i++) {
    const s = h.steps[i]!;
    check(isNonEmptyText(s?.id) && /^[a-z][a-z0-9-]*$/.test(s.id) && !ids.has(s.id), `steps.id ${s?.id}`);
    check(s.id !== 'session', 'steps.id session is reserved for manual claims');
    check(s.id !== 'butler', 'steps.id butler is reserved for the session that decides');
    ids.add(s.id);
    const script = typeof s.run === 'string' && s.run.startsWith('scripts/');
    const action = actionOf(s);
    check(s.run === 'session' || knownAction(action, fields?.actions) || (script && s.run.endsWith('.ts')), `${s.id}.run`);
    if (script) {
      relativeFile(s.run);
      check('budget' in s, `${s.id}.budget 脚本步骤要写时限`);
      for (const key of ['brief', 'access']) check(!(key in s), `${s.id}.${key} 脚本步骤不能写`);
      for (const [key, spec] of stepFields) {
        if (spec.forbidOnScript) check(!(key in s), `${s.id}.${key} 脚本步骤不能写`);
      }
    }
    if ('interrupt' in s) check(script && s.interrupt === 'never', `${s.id}.interrupt 只有脚本步骤能写，值只有 never`);
    if (s.run === 'session' || 'brief' in s) {
      check(isNonEmptyText(s.brief), `${s.id}.brief`);
      relativeFile(s.brief);
      if (action) check(stepUsesSession(s, fields?.actions), `${s.id}.brief`);
    }
    validateStepInputs(s, i, script, lines, fields?.actions);
    validateStepActions(s, script, fields?.actions);
    if ('budget' in s) check(isNonEmptyText(s.budget) && /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(s.budget)
      && /[1-9]/.test(s.budget), `${s.id}.budget`);
    if ('owes' in s) check(Array.isArray(s.owes) && s.owes.every(owe), `${s.id}.owes`);
    if ('fields' in s) {
      check(isRecord(s.fields) && Object.entries(s.fields).every(([k, v]) => /^[\w-]+$/.test(k) && fieldRule(v)), `${s.id}.fields`);
    }
    if ('access' in s) {
      check(
        isRecord(s.access)
          && (!('files' in s.access) || isNonEmptyText(s.access.files))
          && (!('network' in s.access) || isNonEmptyText(s.access.network))
          && (!('deny' in s.access) || isTextList(s.access.deny)),
        `${s.id}.access`,
      );
    }
    for (const [key, spec] of stepFields) {
      if (key in s) check(spec.check((s as Record<string, unknown>)[key], s), `${s.id}.${key}`);
    }
  }
  for (const s of h.steps) {
    if ('back' in s) check(isTextList(s.back) && s.back!.every(id => ids.has(id)), `${s.id}.back`);
  }
  validateStepsNext(h.steps, ids);
  validatePipelines(h, new Map(h.steps.map(step => [step.id, step])));
  return h;
}

export function validateHeader(md: string, files: Iterable<string>, name?: string, read = parseHeader, fields?: LaneFields) {
  const header = read(md, name, fields);
  const paths = new Set(files);
  for (const step of header.steps) {
    if (step.brief) check(paths.has(step.brief), `${step.id}.brief 缺少 ${step.brief}`);
    const script = scriptOf(step);
    if (script) check(paths.has(script), `${step.id}.run 缺少 ${script}`);
  }
  return header;
}

const HEADER_KEYS = {
  format: true, lane: true, summary: true, max_rework: true, exclusive: true, params: true, done: true, pipelines: true, steps: true,
} satisfies Record<keyof CoreLaneHeader, true>;
const STEP_KEYS = {
  id: true,
  run: true,
  brief: true,
  budget: true,
  back: true,
  next: true,
  inputs: true,
  actions: true,
  owes: true,
  fields: true,
  access: true,
  interrupt: true,
} satisfies Record<keyof CoreLaneStep, true>;

function inputReferenceErrors(header: LaneHeader, lines: Map<string, number>): string[] {
  const errors: string[] = [];
  const params = header.params ?? {};
  const stepsById = new Map(header.steps.map(step => [step.id, step]));
  for (let i = 0; i < header.steps.length; i++) {
    const step = header.steps[i]!;
    if (!step.inputs) continue;
    for (const [key, raw] of Object.entries(step.inputs)) {
      const parsed = parseInputSource(raw);
      if (!parsed) continue;
      const line = lines.get(`${i}\0${key}`) ?? lines.get(String(i));
      const report = (why: string) => errors.push(`LANE.md 格式错误：${atLine(line, `${step.id}.inputs.${key} ${why}`)}`);
      if (parsed.kind === 'param') {
        if (!Object.hasOwn(params, parsed.name)) report(`引用了不存在的参数 ${parsed.name}`);
      } else if (parsed.kind === 'handoff') {
        const target = stepsById.get(parsed.step);
        if (!target) {
          report(`引用了不存在的步骤 ${parsed.step}`);
        } else if (target.id === step.id) {
          report(`不能引用自己（${step.id}）的交接`);
        } else {
          const targetOwes = new Set((target.owes ?? []).map(oweKey));
          if (!targetOwes.has(`handoff:${parsed.field}`)) {
            report(`引用了步骤 ${parsed.step} 没有产出的字段 ${parsed.field}`);
          }
        }
      }
    }
  }
  return errors;
}

export function authoringErrors(header: LaneHeader, fields?: LaneFields, md?: string): string[] {
  const known = (base: object, extra?: Readonly<Record<string, unknown>>) => ({
    ...base,
    ...Object.fromEntries(Object.keys(extra ?? {}).map(key => [key, true])),
  });
  const headerKeys = known(HEADER_KEYS, fields?.header);
  const stepKeys = known(STEP_KEYS, fields?.step);
  const unknown = (where: string, value: object, allowed: object) => Object.keys(value).filter(key => !Object.hasOwn(allowed, key))
    .map(key => `LANE.md 格式错误：${where}不认识的键 ${key}；可用的键：${Object.keys(allowed).join('、')}`);
  const owed = new Set(header.steps.flatMap(step => step.owes ?? []).map(oweKey));
  const lines = inputLines(md);
  return [
    ...unknown('', header, headerKeys),
    ...header.steps.flatMap(step => unknown(`${step.id} 有`, step, stepKeys)),
    ...(header.done ?? []).map(oweKey).filter(key => !owed.has(key)).map(key => `LANE.md 格式错误：done 里有一项没有步骤会产出它：${key}`),
    ...inputReferenceErrors(header, lines),
  ];
}
