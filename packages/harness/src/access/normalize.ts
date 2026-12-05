// normalize.ts — reading a point from stored or posted JSON, the canonical form and presetOf (polyforge#286 dev.31
// AUTH-CORE; auth-model §1.1–§1.2). Strict: an unknown key, a value outside its set or a malformed action is an
// AccessError, never a silent default. Canonical lists: no duplicate, the built-in classes first in their fixed
// order (push, destructive, install), then the `cmd:` actions sorted, each glob trimmed with its blank runs folded
// to one space (the matcher compares a command's words joined by one space).

import { posix } from 'node:path';
import { presetIds, presets } from './presets.ts';
import type { Access, Action, ActionClass, Autonomy, Enforce, Files, Network, PresetId, StepAccess } from './types.ts';

export const autonomies: readonly Autonomy[] = Object.freeze(['full', 'edits', 'ask']);
export const fileScopes: readonly Files[] = Object.freeze(['any', 'workspace', 'read-only']);
export const networks: readonly Network[] = Object.freeze(['open', 'off']);
export const enforces: readonly Enforce[] = Object.freeze(['soft', 'hard']);
export const actionClasses: readonly ActionClass[] = Object.freeze(['push', 'destructive', 'install']);

/** The keys of a whole point, in their canonical order. */
export const accessKeys: readonly (keyof Access)[] = Object.freeze(['autonomy', 'files', 'network', 'confirm', 'deny', 'enforce']);
/** The keys a step may declare. */
export const stepAccessKeys: readonly (keyof StepAccess)[] = Object.freeze(['files', 'network', 'deny']);
/** The keys only a session may carry (a step writing one is the loader's WFC-112). */
export const sessionOnlyKeys: readonly (keyof Access)[] = Object.freeze(['autonomy', 'confirm', 'enforce']);

export type AccessErrorCode = 'not-object' | 'unknown-key' | 'session-only-key' | 'bad-value';

/** A point that does not read: code says what, key names the offending key (or list element `deny[2]`). */
export class AccessError extends Error {
  readonly code: AccessErrorCode;
  readonly key: string;

  constructor(code: AccessErrorCode, key: string, message: string) {
    super(message);
    this.name = 'AccessError';
    this.code = code;
    this.key = key;
  }
}

const cmdPrefix = 'cmd:';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function oneOf<T extends string>(key: string, value: unknown, set: readonly T[]): T {
  if (typeof value === 'string' && (set as readonly string[]).includes(value)) return value as T;
  throw new AccessError('bad-value', key, `access.${key} must be one of ${set.join(', ')}`);
}

/** One action, canonical: a class as is, `cmd:<glob>` with the glob trimmed and its blank runs folded. */
export function normalizeAction(value: unknown, key = 'action'): Action {
  if (typeof value === 'string' && (actionClasses as readonly string[]).includes(value)) return value as ActionClass;
  if (typeof value === 'string' && value.startsWith(cmdPrefix)) {
    const raw = value.slice(cmdPrefix.length);
    // a control character (a newline among them) is no command word; the glob would not mean what it reads as
    if (/[\u0000-\u001f\u007f]/.test(raw.replace(/\t/g, ' '))) {
      throw new AccessError('bad-value', key, `access.${key}: a cmd: glob holds no control character`);
    }
    const glob = raw.trim().replace(/[ \t]+/g, ' ');
    if (glob === '') throw new AccessError('bad-value', key, `access.${key}: a cmd: glob is not empty`);
    return `cmd:${glob}`;
  }
  throw new AccessError('bad-value', key, `access.${key} must be ${actionClasses.join(', ')} or cmd:<glob>`);
}

/** A list of actions, canonical (deduplicated, classes in their order, then the cmd: actions sorted). */
export function canonicalActions(list: readonly Action[]): Action[] {
  const classes = actionClasses.filter(c => list.includes(c));
  const cmds = [...new Set(list.filter(a => a.startsWith(cmdPrefix)))].sort();
  return [...classes, ...cmds];
}

function actionList(key: string, value: unknown): readonly Action[] {
  if (!Array.isArray(value)) throw new AccessError('bad-value', key, `access.${key} must be a list of actions`);
  return Object.freeze(canonicalActions(value.map((v, i) => normalizeAction(v, `${key}[${i}]`))));
}

/**
 * A whole point from JSON (a stored session, a posted body): an object whose keys are Access's; an absent key takes
 * its default (the allow-all value). Throws AccessError.
 */
export function normalize(value: unknown): Access {
  if (!isRecord(value)) throw new AccessError('not-object', '', 'access must be an object');
  for (const key of Object.keys(value)) {
    if (!(accessKeys as readonly string[]).includes(key)) throw new AccessError('unknown-key', key, `access has no key ${key}`);
  }
  return Object.freeze({
    autonomy: value.autonomy === undefined ? 'full' : oneOf('autonomy', value.autonomy, autonomies),
    files: value.files === undefined ? 'any' : oneOf('files', value.files, fileScopes),
    network: value.network === undefined ? 'open' : oneOf('network', value.network, networks),
    confirm: value.confirm === undefined ? Object.freeze([]) : actionList('confirm', value.confirm),
    deny: value.deny === undefined ? Object.freeze([]) : actionList('deny', value.deny),
    enforce: value.enforce === undefined ? 'soft' : oneOf('enforce', value.enforce, enforces),
  });
}

/**
 * A step's declaration from JSON (a lane's `access` or `defaults.access`): only files, network and deny; an absent
 * key stays absent (the layering takes it from the next layer). autonomy/confirm/enforce are 'session-only-key'
 * (the loader words them as WFC-112 with the rewrite hint). Throws AccessError.
 */
export function normalizeStep(value: unknown): StepAccess {
  if (!isRecord(value)) throw new AccessError('not-object', '', 'access must be an object');
  for (const key of Object.keys(value)) {
    if ((sessionOnlyKeys as readonly string[]).includes(key)) {
      throw new AccessError('session-only-key', key, `access.${key} applies to a session only, not to a step`);
    }
    if (!(stepAccessKeys as readonly string[]).includes(key)) throw new AccessError('unknown-key', key, `access has no key ${key}`);
  }
  const out: { files?: Files; network?: Network; deny?: readonly Action[] } = {};
  if (value.files !== undefined) out.files = oneOf('files', value.files, fileScopes);
  if (value.network !== undefined) out.network = oneOf('network', value.network, networks);
  if (value.deny !== undefined) out.deny = actionList('deny', value.deny);
  return Object.freeze(out);
}

/** Whether two lists hold the same actions (order and duplicates aside). */
export function sameActions(a: readonly Action[], b: readonly Action[]): boolean {
  const x = canonicalActions(a);
  const y = canonicalActions(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

/** Whether two points are the same point. */
export function sameAccess(a: Access, b: Access): boolean {
  return a.autonomy === b.autonomy && a.files === b.files && a.network === b.network && a.enforce === b.enforce &&
    sameActions(a.confirm, b.confirm) && sameActions(a.deny, b.deny);
}

/** The preset a point equals, else 'custom'. */
export function presetOf(access: Access): PresetId | 'custom' {
  return presetIds.find(id => sameAccess(presets[id], access)) ?? 'custom';
}

/**
 * A directory compared as a path only (the Pi session policy's write root: the extension compares real paths, never a
 * glob): absolute, normalized, no trailing slash. Any character a path can hold passes but NUL.
 */
export function absolutePath(key: string, dir: string): string {
  if (typeof dir !== 'string' || !posix.isAbsolute(dir) || dir.includes('\u0000')) {
    throw new AccessError('bad-value', key, `${key} must be an absolute path`);
  }
  const clean = posix.normalize(dir);
  return clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
}

/**
 * A directory a compiled rule names (a step's capsule): absolute, normalized, no trailing slash. Glob and rule
 * metacharacters (* ? [ ] { } ( ) \) are refused rather than escaped: a Claude path rule would read them as pattern
 * syntax.
 */
export function absoluteDir(key: string, dir: string): string {
  if (typeof dir !== 'string' || !posix.isAbsolute(dir)) throw new AccessError('bad-value', key, `${key} must be an absolute path`);
  if (/[*?[\]{}()\\\u0000-\u001f]/.test(dir)) throw new AccessError('bad-value', key, `${key} holds a glob or rule metacharacter`);
  return absolutePath(key, dir);
}
