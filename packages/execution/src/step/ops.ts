import { GoRawJSON, diagnosticString as goQuote, WrappedError } from '@polyforge/kernel';
import { go, marshal, type GoType, api, wistatus } from '@polyforge/contract/host';
import { Relation } from '@polyforge/hub';
import { trimSpace } from '../request.ts';

export const HubGet = 'get';
export const HubList = 'list';
export const HubFile = 'file';
export const HubAttrs = 'attrs';
export const HubBatch = 'batch';

export const HubVerbs: readonly string[] = Object.freeze([HubGet, HubList, HubFile, HubAttrs, HubBatch]);

export function isHubWrite(verb: string): boolean {
  switch (verb) {
    case HubFile:
    case HubAttrs:
    case HubBatch:
      return true;
  }
  return false;
}

export const KeyRefPrefix = 'key:';

export interface Op {
  id?: string;
  verb: string;
  key?: string;
  project?: string;
  lane?: string;
  goal?: string;
  content?: string;
  priority?: string;
  labels?: string[] | null;
  relations?: Relation[] | null;
  target?: string;
  if?: Record<string, unknown> | null;
  per_owner?: string;
  owner_message?: api.OwnerMessage | null;
  name?: string;
  value?: GoRawJSON;
}
export const Op: GoType<Op> = go.struct('stepcall.Op', () => [
  go.field('id', go.string, 'omitempty'),
  go.field('verb', go.string),
  go.field('key', go.string, 'omitempty'),
  go.field('project', go.string, 'omitempty'),
  go.field('lane', go.string, 'omitempty'),
  go.field('goal', go.string, 'omitempty'),
  go.field('content', go.string, 'omitempty'),
  go.field('priority', go.string, 'omitempty'),
  go.field('labels', go.slice(go.string), 'omitempty'),
  go.field('relations', go.slice(Relation), 'omitempty'),
  go.field('target', go.string, 'omitempty'),
  go.field('if', go.map(go.any), 'omitempty'),
  go.field('per_owner', go.string, 'omitempty'),
  go.field('owner_message', go.ptr(api.OwnerMessage), 'omitempty'),
  go.field('name', go.string, 'omitempty'),
  go.field('value', go.raw, 'omitempty'),
]);

const attrNameRe = /^[a-z][a-z0-9_]{0,63}$/;
const attrNameSrc = '^[a-z][a-z0-9_]{0,63}$';
const attrPathRe = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const attrPathSrc = '^[a-z0-9_]+(\\.[a-z0-9_]+)*$';

export function checkOp(op: Op): Error | null {
  const blank = (v: string | undefined) => trimSpace(v ?? '') === '';
  switch (op.verb) {
    case HubFile:
      if (blank(op.key)) return new Error('file: --key is required (the ticket\'s identity: a replay finds the ticket filed under it)');
      if (/[\r\n]/.test(op.key ?? '')) return new Error('file: --key is one line');
      if (blank(op.lane)) return new Error('file: --lane is required');
      if (blank(op.goal)) return new Error('file: --goal is required');
      if (blank(op.content)) return new Error('file: --content is required');
      for (const r of op.relations ?? []) {
        if (!(wistatus.DependencyKinds as readonly string[]).includes(r.kind) || blank(r.from)) {
          return new Error(`file: the relation ${goQuote(r.kind + ':' + r.from)} is not KIND:ID with KIND one of ${wistatus.DependencyKinds.join(', ')}`);
        }
      }
      break;
    case HubAttrs:
      if (blank(op.target)) return new Error('attrs: the work item is required');
      if (!attrNameRe.test(op.name ?? '')) return new Error(`attrs: --set names the attrs key ${goQuote(op.name ?? '')}, not of the shape ${attrNameSrc}`);
      if (!rawValid(op.value)) return new Error('attrs: the value is one JSON document');
      for (const path of Object.keys(op.if ?? {})) {
        if (!attrPathRe.test(path)) return new Error(`attrs: --if ${goQuote(path)} is not an attrs path (${attrPathSrc})`);
      }
      break;
    default:
      return new Error(`no hub write ${goQuote(op.verb ?? '')} (the writes: file, attrs)`);
  }
  return null;
}

function rawValid(v: GoRawJSON | undefined): boolean {
  return v instanceof GoRawJSON && v.text.length > 0 && v.text.trim().length > 0;
}

export function keyRefs(op: Op): string[] {
  const out: string[] = [];
  const add = (s: string): string => {
    if (s.startsWith(KeyRefPrefix)) {
      const k = s.slice(KeyRefPrefix.length);
      if (k !== '' && !out.includes(k)) out.push(k);
    }
    return s;
  };
  add(op.target ?? '');
  for (const r of op.relations ?? []) add(r.from);
  if (op.verb === HubAttrs) {
    let v: unknown;
    let ok = true;
    try {
      v = JSON.parse(op.value?.text ?? '');
    } catch {
      ok = false;
    }
    if (ok) walkStrings(v, add);
  }
  return out;
}

export function resolveRefs(op: Op, refs: ReadonlyMap<string, string>): Op {
  const missing: string[] = [];
  const resolve = (s: string): string => {
    if (!s.startsWith(KeyRefPrefix)) return s;
    const k = s.slice(KeyRefPrefix.length);
    if (k === '') return s;
    const ref = refs.get(k);
    if (ref !== undefined && ref !== '') return ref;
    if (!missing.includes(k)) missing.push(k);
    return s;
  };
  const out: Op = { ...op };
  if (out.target) out.target = resolve(out.target);
  if (out.relations) out.relations = out.relations.map((r) => ({ kind: r.kind, from: resolve(r.from) }));
  if (out.verb === HubAttrs) {
    let v: unknown;
    try {
      v = JSON.parse(out.value?.text ?? '');
    } catch (e) {
      throw new WrappedError('the attrs value is unreadable: ', e);
    }
    out.value = new GoRawJSON(marshal(go.any, walkStrings(v, resolve)));
  }
  if (missing.length > 0) throw new Error(`the write references ${missing.join(', ')}, filed by no write made before it`);
  return out;
}

function walkStrings(v: unknown, fn: (s: string) => string): unknown {
  if (typeof v === 'string') return fn(v);
  if (Array.isArray(v)) return v.map((e) => walkStrings(e, fn));
  if (v !== null && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) {
      const w = walkStrings(e, fn);
      if (k === '__proto__') Object.defineProperty(out, k, { value: w, enumerable: true, writable: true, configurable: true });
      else out[k] = w;
    }
    return out;
  }
  return v;
}
