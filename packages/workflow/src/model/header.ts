import { LANE_FORMAT, type LaneHeader } from '@polyforge/contract';
import { parse, stringify } from 'yaml';
export type { LaneHeader, LaneFiles, LaneStep, LanePin } from '@polyforge/contract';

export function splitLane(md: string) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(md);
  if (!match) throw new Error('LANE.md 需要 --- 包围的 YAML 头');
  return { yaml: match[1], body: md.slice(match[0].length) };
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

function owe(value: unknown) {
  if (typeof value === 'string') return /^(file|handoff|evidence):\s*\S/.test(value);
  if (!record(value) || Object.keys(value).length !== 1) return false;
  const [key, name] = Object.entries(value)[0];
  return ['file', 'handoff', 'evidence'].includes(key) && text(name);
}

export function laneName(name: string) {
  check(text(name) && !/[\\/]/.test(name) && !name.startsWith('.') && !name.startsWith('_'), 'lane');
  return name;
}

export function relativeFile(name: string) {
  check(text(name) && name.split(/[\\/]/).every(s => s && s !== '.' && s !== '..'), `文件路径 ${name}`);
  return name;
}

export function parseHeader(md: string, name?: string): LaneHeader {
  const h: LaneHeader = parse(splitLane(md).yaml);
  check(h?.format === LANE_FORMAT, `需要 format: ${LANE_FORMAT}`);
  check(laneName(h.lane) === (name ?? h.lane), `lane 应为 ${name}`);
  check(text(h.summary), 'summary');
  if ('max_rework' in h) check(Number.isInteger(h.max_rework) && h.max_rework! >= 0, 'max_rework');
  if ('exclusive' in h) check(typeof h.exclusive === 'boolean', 'exclusive');
  if ('branch' in h) check(text(h.branch), 'branch');
  if ('acceptance' in h) check(h.acceptance === 'required' || h.acceptance === 'none', 'acceptance');
  if ('params' in h) check(record(h.params) && Object.values(h.params).every(v => typeof v === 'string'), 'params');
  if ('fits' in h) check(text(h.fits?.conf_paths), 'fits.conf_paths');
  check(Array.isArray(h.steps) && h.steps.length, 'steps');
  const ids = new Set<string>();
  for (const s of h.steps) {
    check(text(s?.id) && /^[a-z][a-z0-9-]*$/.test(s.id) && !ids.has(s.id), `steps.id ${s?.id}`);
    check(s.id !== 'session', 'steps.id session is reserved for manual claims');
    check(s.id !== 'butler', 'steps.id butler is reserved for the ticket butler');
    ids.add(s.id);
    check(['session', 'tool:sync', 'tool:publish', 'tool:merge'].includes(s.run), `${s.id}.run`);
    if (s.run === 'session' || 'brief' in s) {
      check(text(s.brief), `${s.id}.brief`);
      relativeFile(s.brief);
    }
    if ('metric' in s) check(s.metric === 'review' || s.metric === 'fixup' || s.metric === 'verification', `${s.id}.metric`);
    if ('budget' in s) check(text(s.budget) && /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/.test(s.budget)
      && /[1-9]/.test(s.budget), `${s.id}.budget`);
    if ('owes' in s) check(Array.isArray(s.owes) && s.owes.every(owe), `${s.id}.owes`);
    if ('hub' in s) check(strings(s.hub?.verbs) && (!('attrs' in s.hub!) || strings(s.hub.attrs)), `${s.id}.hub`);
    if ('access' in s) check(record(s.access) && (!('files' in s.access) || text(s.access.files))
      && (!('network' in s.access) || text(s.access.network)) && (!('deny' in s.access) || strings(s.access.deny)), `${s.id}.access`);
  }
  for (const s of h.steps) {
    if ('back' in s) check(strings(s.back) && s.back!.every(id => ids.has(id)), `${s.id}.back`);
  }
  return h;
}

export function validateHeader(md: string, files: Iterable<string>, name?: string) {
  const header = parseHeader(md, name);
  const paths = new Set(files);
  for (const step of header.steps) {
    if (step.brief) check(paths.has(step.brief), `${step.id}.brief 缺少 ${step.brief}`);
  }
  return header;
}
