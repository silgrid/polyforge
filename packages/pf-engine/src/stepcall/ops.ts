// Go: internal/polyforge/stepcall/ops.go (polyforge#286 dev.29 D3a).
//
// The hub writes a step records with `pf step hub` (design #483 §5.2). A
// write is never made when it is called: it is recorded pending on the
// ledger, and the pending-writes executor makes the dispatch's writes in
// declaration order once the dispatch hands off done. The checks here are
// shape only — what is written is the step's.

import { GoRawJSON } from '../../../kernel/src/index.ts';
import { go, marshal, type GoType, api, wistatus } from '../../../contract/index.ts';
import { Relation } from '@polyforge/pf-core/aihub';
import { WrappedError } from '@polyforge/kernel';
import { jsonValid, unmarshalAny } from '../../../session/src/sessionjsonl/goio.ts';
import { goQuote, trimSpace } from '@polyforge/pf-core/gostd';

// The hub verbs (`pf step hub <verb>`; a call line's verb is VerbHubPrefix + the verb).
export const HubGet = 'get';
export const HubList = 'list';
export const HubFile = 'file';
export const HubAttrs = 'attrs';
export const HubWrapAttrs = 'wrap-attrs';
export const HubBatch = 'batch';

/** Every hub verb. */
export const HubVerbs: readonly string[] = Object.freeze([HubGet, HubList, HubFile, HubAttrs, HubWrapAttrs, HubBatch]);

/** Whether verb records a pending write (batch included). */
export function isHubWrite(verb: string): boolean {
  switch (verb) {
    case HubFile:
    case HubAttrs:
    case HubWrapAttrs:
    case HubBatch:
      return true;
  }
  return false;
}

/**
 * Prefixes a reference to a work item a pending `file` of the same dispatch
 * files: `key:<K>` resolves to the filed id when the write is made.
 */
export const KeyRefPrefix = 'key:';

/** One pending hub write: its id on the ledger, its verb and the verb's fields. */
export interface Op {
  /** "<call seq>.<n>": the call that recorded it and its place in that call (set by the daemon) */
  id?: string;
  verb: string;
  /** a file's identity (required): what a replay looks up before filing */
  key?: string;
  /** file: the work item to create (project is the calling step's, set by the daemon) */
  project?: string;
  lane?: string;
  goal?: string;
  content?: string;
  priority?: string;
  labels?: string[] | null;
  /** file: the edges written with the create, each from its work item (an id, a slug or key:<K>) to the new one */
  relations?: Relation[] | null;
  /** attrs: the work item written (an id, a slug or key:<K>) */
  target?: string;
  /** attrs: the fence (each attrs path must hold its JSON value; map[string]any) */
  if?: Record<string, unknown> | null;
  /** attrs: the stamp of the owner message the write carries out */
  per_owner?: string;
  /** attrs: that message verbatim (set by the daemon from its own record) */
  owner_message?: api.OwnerMessage | null;
  /** attrs: the key written; wrap-attrs: the attr the wrap merges */
  name?: string;
  /** the value (json.RawMessage) */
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

/** The shape of an attrs key (attrs) and of a wrap attr's name (aihub's own shape). */
const attrNameRe = /^[a-z][a-z0-9_]{0,63}$/;
const attrNameSrc = '^[a-z][a-z0-9_]{0,63}$';
/** The shape of an attrs path an attrs write is fenced on. */
const attrPathRe = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;
const attrPathSrc = '^[a-z0-9_]+(\\.[a-z0-9_]+)*$';

/**
 * Checks one write's shape: a known write verb and the verb's fields. A file
 * needs its key, lane, goal and content, and each relation a known kind and
 * a work item; an attrs write its target, a key, a
 * JSON value and attrs paths in its if; a wrap attr a name and a JSON value.
 * Answers the defect, null when the write is well-formed.
 */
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
    case HubWrapAttrs:
      if (!attrNameRe.test(op.name ?? '')) return new Error(`wrap-attrs: the attr name ${goQuote(op.name ?? '')} is not of the shape ${attrNameSrc}`);
      if (!rawValid(op.value)) return new Error('wrap-attrs: the value is one JSON document');
      break;
    default:
      return new Error(`no hub write ${goQuote(op.verb ?? '')} (the writes: file, attrs, wrap-attrs)`);
  }
  return null;
}

/** len(v) > 0 && json.Valid(v) of a json.RawMessage. */
function rawValid(v: GoRawJSON | undefined): boolean {
  return v instanceof GoRawJSON && v.text.length > 0 && jsonValid(v.text);
}

/**
 * The keys op references (key:<K> as its target, a file's as a relation's
 * work item or, an attrs write's, as any string inside its value), in order of appearance, each once. (Go walks a
 * JSON object in map order, which is random; TS walks it in the text's order.)
 */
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
      v = unmarshalAny(op.value?.text ?? '');
    } catch {
      ok = false;
    }
    if (ok) walkStrings(v, add);
  }
  return out;
}

/**
 * op (a copy) with every key:<K> reference replaced by the reference refs
 * maps K to; a key refs lacks throws. An attrs value is re-encoded as
 * json.Marshal writes an interface{} (object keys sorted).
 */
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
      v = unmarshalAny(out.value?.text ?? '');
    } catch (e) {
      throw new WrappedError('the attrs value is unreadable: ', e);
    }
    out.value = new GoRawJSON(marshal(go.any, walkStrings(v, resolve)));
  }
  if (missing.length > 0) throw new Error(`the write references ${missing.join(', ')}, filed by no write made before it`);
  return out;
}

/** v (a decoded JSON value) with fn applied to every string inside it, copying the containers it walks. */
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
