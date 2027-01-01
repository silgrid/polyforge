import { LANE_FORMAT, LANE_TOOLS, scriptOf, stepUsesSession, type LaneHeader, type LaneOwe, type LaneStep } from '@polyforge/contract';
import { isMap, isPair, isScalar, isSeq, LineCounter, parse, parseDocument, stringify } from 'yaml';
export type { LaneHeader, LaneFiles, LaneStep, LanePin } from '@polyforge/contract';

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

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function strings(value: unknown) {
  return Array.isArray(value) && value.every(text);
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isRelativePath(name: string) {
  return text(name) && name.split(/[\\/]/).every(s => s && s !== '.' && s !== '..');
}

function owe(value: unknown) {
  if (typeof value === 'string') return /^(file|handoff|evidence):\s*\S/.test(value);
  if (!record(value) || Object.keys(value).length !== 1) return false;
  const [key, name] = Object.entries(value)[0];
  return ['file', 'handoff', 'evidence'].includes(key) && text(name);
}

function fieldRule(value: unknown) {
  if (!record(value)) return false;
  const keys = Object.keys(value);
  if (!keys.length || !keys.every(k => k === 'in' || k === 'pass')) return false;
  const list = (items: unknown): items is string[] => strings(items) && items.length > 0 && items.every(v => !/[\r\n]/.test(v));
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
    if (isMap(inputs)) {
      if (inputs.range) lines.set(String(i), lineCounter.linePos(inputs.range[0]).line + 1);
      for (const pair of inputs.items) {
        if (!isPair(pair) || !isScalar(pair.key)) continue;
        const offset = (isScalar(pair.value) ? pair.value.range?.[0] : undefined) ?? pair.key.range?.[0];
        if (offset !== undefined) lines.set(`${i}\0${String(pair.key.value)}`, lineCounter.linePos(offset).line + 1);
      }
    } else if (isScalar(inputs) && inputs.range) {
      lines.set(String(i), lineCounter.linePos(inputs.range[0]).line + 1);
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
  check(text(name) && !/[\\/]/.test(name) && !name.startsWith('.') && !name.startsWith('_'), 'lane');
  return name;
}

export function relativeFile(name: string) {
  check(isRelativePath(name), `文件路径 ${name}`);
  return name;
}

export function parseHeader(md: string, name?: string): LaneHeader {
  return readHeader(md, name, false);
}

export function parseCopyHeader(md: string, name?: string): LaneHeader {
  return readHeader(md, name, true);
}

function validateStepInputs(step: LaneStep, index: number, isScript: boolean, lines: Map<string, number>) {
  if (!('inputs' in step)) return;
  const stepLine = lines.get(String(index));
  check(isScript || stepUsesSession(step), atLine(stepLine, `${step.id}.inputs 只有脚本和会话步骤能写`));
  check(record(step.inputs), atLine(stepLine, `${step.id}.inputs`));
  for (const [key, value] of Object.entries(step.inputs)) {
    const line = lines.get(`${index}\0${key}`) ?? stepLine;
    check(/^[\w-]+$/.test(key), atLine(line, `${step.id}.inputs.${key}`));
    const badSource = `${step.id}.inputs.${key} 写法不对（应为 param:<参数>、handoff:<步骤>.<字段> 或 file:<路径>，末尾可加 ?）`;
    check(parseInputSource(value) !== undefined, atLine(line, badSource));
  }
}

function readHeader(md: string, name: string | undefined, copy: boolean): LaneHeader {
  const h: LaneHeader = parse(splitLane(md).yaml);
  check(h?.format === LANE_FORMAT, `需要 format: ${LANE_FORMAT}`);
  check(laneName(h.lane) === (name ?? h.lane), `lane 应为 ${name}`);
  check(text(h.summary) || (copy && h.summary === ''), 'summary');
  if ('max_rework' in h) check(Number.isInteger(h.max_rework) && h.max_rework! >= 0, 'max_rework');
  if ('exclusive' in h) check(typeof h.exclusive === 'boolean', 'exclusive');
  if ('branch' in h) check(text(h.branch), 'branch');
  if ('acceptance' in h) check(h.acceptance === 'required' || h.acceptance === 'none', 'acceptance');
  if ('params' in h) check(record(h.params) && Object.values(h.params).every(v => typeof v === 'string'), 'params');
  if ('fits' in h) check(text(h.fits?.conf_paths), 'fits.conf_paths');
  if ('done' in h) check(Array.isArray(h.done) && h.done.every(owe), 'done');
  check(Array.isArray(h.steps) && (copy || h.steps.length), 'steps');
  const lines = inputLines(md);
  const ids = new Set<string>();
  for (let i = 0; i < h.steps.length; i++) {
    const s = h.steps[i]!;
    check(text(s?.id) && /^[a-z][a-z0-9-]*$/.test(s.id) && !ids.has(s.id), `steps.id ${s?.id}`);
    check(s.id !== 'session', 'steps.id session is reserved for manual claims');
    check(s.id !== 'butler', 'steps.id butler is reserved for the session that decides');
    ids.add(s.id);
    const script = typeof s.run === 'string' && s.run.startsWith('scripts/');
    check(s.run === 'session' || LANE_TOOLS.some(tool => s.run === `tool:${tool}`) || (script && s.run.endsWith('.ts')), `${s.id}.run`);
    if (script) {
      relativeFile(s.run);
      check('budget' in s, `${s.id}.budget 脚本步骤要写时限`);
      for (const key of ['brief', 'access', 'hub']) check(!(key in s), `${s.id}.${key} 脚本步骤不能写`);
    }
    if ('interrupt' in s) check(script && s.interrupt === 'never', `${s.id}.interrupt 只有脚本步骤能写，值只有 never`);
    if (s.run === 'session' || 'brief' in s) {
      check(text(s.brief), `${s.id}.brief`);
      relativeFile(s.brief);
    }
    validateStepInputs(s, i, script, lines);
    if ('metric' in s) check(s.metric === 'review' || s.metric === 'fixup' || s.metric === 'verification', `${s.id}.metric`);
    if ('budget' in s) check(text(s.budget) && /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(s.budget)
      && /[1-9]/.test(s.budget), `${s.id}.budget`);
    if ('owes' in s) check(Array.isArray(s.owes) && s.owes.every(owe), `${s.id}.owes`);
    if ('fields' in s) {
      check(record(s.fields) && Object.entries(s.fields).every(([k, v]) => /^[\w-]+$/.test(k) && fieldRule(v)), `${s.id}.fields`);
    }
    if ('hub' in s) check(strings(s.hub?.verbs) && (!('attrs' in s.hub!) || strings(s.hub.attrs)), `${s.id}.hub`);
    if ('access' in s) check(record(s.access) && (!('files' in s.access) || text(s.access.files))
      && (!('network' in s.access) || text(s.access.network)) && (!('deny' in s.access) || strings(s.access.deny)), `${s.id}.access`);
  }
  for (const s of h.steps) {
    if ('back' in s) check(strings(s.back) && s.back!.every(id => ids.has(id)), `${s.id}.back`);
  }
  return h;
}

export function validateHeader(md: string, files: Iterable<string>, name?: string, read = parseHeader) {
  const header = read(md, name);
  const paths = new Set(files);
  for (const step of header.steps) {
    if (step.brief) check(paths.has(step.brief), `${step.id}.brief 缺少 ${step.brief}`);
    const script = scriptOf(step);
    if (script) check(paths.has(script), `${step.id}.run 缺少 ${script}`);
  }
  return header;
}

const HEADER_KEYS = {
  format: true, lane: true, summary: true, max_rework: true, acceptance: true, exclusive: true,
  branch: true, fits: true, params: true, done: true, steps: true,
} satisfies Record<keyof LaneHeader, true>;
const STEP_KEYS = {
  id: true, run: true, brief: true, budget: true, back: true, owes: true,
  fields: true, access: true, metric: true, hub: true, interrupt: true, inputs: true,
} satisfies Record<keyof LaneStep, true>;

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

export function authoringErrors(header: LaneHeader, md?: string): string[] {
  const unknown = (where: string, value: object, known: object) => Object.keys(value).filter(key => !Object.hasOwn(known, key))
    .map(key => `LANE.md 格式错误：${where}不认识的键 ${key}；可用的键：${Object.keys(known).join('、')}`);
  const owed = new Set(header.steps.flatMap(step => step.owes ?? []).map(oweKey));
  const lines = inputLines(md);
  return [
    ...unknown('', header, HEADER_KEYS),
    ...header.steps.flatMap(step => unknown(`${step.id} 有`, step, STEP_KEYS)),
    ...(header.done ?? []).map(oweKey).filter(key => !owed.has(key)).map(key => `LANE.md 格式错误：done 里有一项没有步骤会产出它：${key}`),
    ...inputReferenceErrors(header, lines),
  ];
}
