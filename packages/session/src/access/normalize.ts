import { posix } from 'node:path';
import { presetIds, presets } from './presets.ts';
import type { Access, Action, ActionClass, Autonomy, Files, Network, PresetId } from './types.ts';

export const autonomies: readonly Autonomy[] = Object.freeze(['full', 'edits', 'ask']);
export const fileScopes: readonly Files[] = Object.freeze(['any', 'workspace', 'read-only']);
export const networks: readonly Network[] = Object.freeze(['open', 'off']);
export const actionClasses: readonly ActionClass[] = Object.freeze(['push', 'destructive', 'install']);

export const accessKeys: readonly (keyof Access)[] = Object.freeze(['autonomy', 'files', 'network', 'confirm', 'deny']);

export type AccessErrorCode = 'not-object' | 'unknown-key' | 'bad-value';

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

export function normalizeAction(value: unknown, key = 'action'): Action {
  if (typeof value === 'string' && (actionClasses as readonly string[]).includes(value)) return value as ActionClass;
  if (typeof value === 'string' && value.startsWith(cmdPrefix)) {
    const raw = value.slice(cmdPrefix.length);
    // A control character is no command word: the glob would not mean what it reads as.
    if (/[\u0000-\u001f\u007f]/.test(raw.replace(/\t/g, ' '))) {
      throw new AccessError('bad-value', key, `access.${key}: a cmd: glob holds no control character`);
    }
    const glob = raw.trim().replace(/[ \t]+/g, ' ');
    if (glob === '') throw new AccessError('bad-value', key, `access.${key}: a cmd: glob is not empty`);
    return `cmd:${glob}`;
  }
  throw new AccessError('bad-value', key, `access.${key} must be ${actionClasses.join(', ')} or cmd:<glob>`);
}

export function canonicalActions(list: readonly Action[]): Action[] {
  const classes = actionClasses.filter(c => list.includes(c));
  const cmds = [...new Set(list.filter(a => a.startsWith(cmdPrefix)))].sort();
  return [...classes, ...cmds];
}

function actionList(key: string, value: unknown): readonly Action[] {
  if (!Array.isArray(value)) throw new AccessError('bad-value', key, `access.${key} must be a list of actions`);
  return Object.freeze(canonicalActions(value.map((v, i) => normalizeAction(v, `${key}[${i}]`))));
}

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
  });
}

const stricter = <T>(order: readonly T[], a: T, b: T): T => order[Math.max(order.indexOf(a), order.indexOf(b))]!;

export function strictest(a: Access, b: Access): Access {
  return normalize({ autonomy: stricter(autonomies, a.autonomy, b.autonomy), files: stricter(fileScopes, a.files, b.files),
    network: stricter(networks, a.network, b.network), confirm: [...a.confirm, ...b.confirm], deny: [...a.deny, ...b.deny] });
}

export function sameActions(a: readonly Action[], b: readonly Action[]): boolean {
  const x = canonicalActions(a);
  const y = canonicalActions(b);
  return x.length === y.length && x.every((v, i) => v === y[i]);
}

export function sameAccess(a: Access, b: Access): boolean {
  return a.autonomy === b.autonomy && a.files === b.files && a.network === b.network && sameActions(a.confirm, b.confirm) &&
    sameActions(a.deny, b.deny);
}

export function presetOf(access: Access): PresetId | 'custom' {
  return presetIds.find(id => sameAccess(presets[id], access)) ?? 'custom';
}

export function absolutePath(key: string, dir: string): string {
  if (typeof dir !== 'string' || !posix.isAbsolute(dir) || dir.includes('\u0000')) {
    throw new AccessError('bad-value', key, `${key} must be an absolute path`);
  }
  const clean = posix.normalize(dir);
  return clean.length > 1 && clean.endsWith('/') ? clean.slice(0, -1) : clean;
}

/** Refused rather than escaped: a Claude path rule would read them as pattern syntax. */
export function absoluteDir(key: string, dir: string): string {
  if (typeof dir !== 'string' || !posix.isAbsolute(dir)) throw new AccessError('bad-value', key, `${key} must be an absolute path`);
  if (/[*?[\]{}()\\\u0000-\u001f]/.test(dir)) throw new AccessError('bad-value', key, `${key} holds a glob or rule metacharacter`);
  return absolutePath(key, dir);
}
