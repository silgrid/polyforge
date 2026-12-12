/**
 * The session access policy's judgement (polyforge#286 dev.31 AUTH-PI; design auth-model §2.2): which tool call
 * passes, which one asks the user first and which one is blocked, with the fixed reason the model reads.
 *
 * The input is packages/session/src/access compilePiSession's PiPolicyConfig, handed over in PF_PI_POLICY (JSON; not a
 * credential). This tree cannot import that package at run time (pi loads it from the station's own directory), so
 * the config's shape is restated here and test/policy.test.ts holds the two to each other; the command matcher is not
 * restated: ./guard-rules.ts and ./match.ts are byte copies of the step guard's segmenter and harness's matcher
 * (test/policy-copies.test.ts).
 *
 * Soft by design: a shell command can write anywhere and run anything indirectly (a script, `bash -c`). It prevents
 * accidents with the usual direct forms; it is not a security boundary.
 *
 * Node built-ins only, like the rest of this tree.
 */

import { lstatSync, realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseCommandSegments } from './guard-rules.ts';
import { matchWith } from './match.ts';

/** The environment variable carrying the policy (JSON of PolicyConfig). */
export const POLICY_ENV = 'PF_PI_POLICY';
/** The environment variable carrying the launch's nonce, echoed by the startup proof. */
export const POLICY_NONCE_ENV = 'PF_PI_POLICY_NONCE';
/** Set in a subagent's environment (subagents/runtime.ts SUBAGENT_ENV): no one answers its confirmations. */
export const SUBAGENT_ENV = 'POLYFORGE_SUBAGENT';

export type Autonomy = 'full' | 'edits' | 'ask';
export type Files = 'any' | 'workspace' | 'read-only';
export type Network = 'open' | 'off';

/** An action with the command globs it stands for (harness ExpandedAction). */
export interface PolicyAction {
  readonly action: string;
  readonly globs: readonly string[];
}

/** harness/access PiPolicyConfig, as this extension reads it. */
export interface PolicyConfig {
  readonly version: 1;
  readonly actionsVersion: number;
  readonly autonomy: Autonomy;
  readonly files: Files;
  /** null: anywhere; []: nowhere; else the absolute roots the file tools may write under. */
  readonly writeRoots: readonly string[] | null;
  readonly network: Network;
  readonly confirm: readonly PolicyAction[];
  readonly deny: readonly PolicyAction[];
  readonly readOnlyTools: readonly string[];
  readonly unknownTools: 'deny';
}

const configKeys = ['version', 'actionsVersion', 'autonomy', 'files', 'writeRoots', 'network', 'confirm', 'deny',
  'readOnlyTools', 'unknownTools'];

function fail(what: string): never {
  throw new Error(`Invalid ${POLICY_ENV}: ${what}`);
}

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

function actionsOf(value: unknown, key: string): PolicyAction[] {
  if (!Array.isArray(value)) fail(`${key} is not a list`);
  return value.map(item => {
    if (typeof item !== 'object' || item === null || Array.isArray(item)) fail(`${key} holds a non-object`);
    const { action, globs, ...rest } = item as Record<string, unknown>;
    if (Object.keys(rest).length || !isText(action) || !Array.isArray(globs) || !globs.length || !globs.every(isText)) {
      fail(`${key} holds an invalid action`);
    }
    return { action, globs: [...globs] };
  });
}

/**
 * The policy in `text`, checked whole: an unknown key, a missing one or a value out of its set is refused (the
 * extension then fails to load and Pi does not start — never a session without its policy).
 */
export function parsePolicy(text: string | undefined): PolicyConfig {
  if (!isText(text)) fail('missing');
  let value: unknown;
  try { value = JSON.parse(text); } catch { fail('not JSON'); }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) fail('not an object');
  const raw = value as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (keys.length !== configKeys.length || !configKeys.every(key => Object.hasOwn(raw, key))) fail('unexpected keys');
  if (raw.version !== 1) fail('unknown version');
  if (!Number.isSafeInteger(raw.actionsVersion) || (raw.actionsVersion as number) < 1) fail('invalid actionsVersion');
  if (!['full', 'edits', 'ask'].includes(raw.autonomy as string)) fail('invalid autonomy');
  if (!['any', 'workspace', 'read-only'].includes(raw.files as string)) fail('invalid files');
  if (!['open', 'off'].includes(raw.network as string)) fail('invalid network');
  if (raw.unknownTools !== 'deny') fail('unknownTools must be deny');
  const files = raw.files as Files;
  const roots = raw.writeRoots;
  if (files === 'any' ? roots !== null
    : !Array.isArray(roots) || !roots.every(root => isText(root) && isAbsolute(root)) ||
      (files === 'read-only' ? roots.length !== 0 : roots.length === 0)) {
    fail('writeRoots does not fit files');
  }
  const readOnlyTools = raw.readOnlyTools;
  if (!Array.isArray(readOnlyTools) || !readOnlyTools.every(isText)) fail('invalid readOnlyTools');
  return {
    version: 1,
    actionsVersion: raw.actionsVersion as number,
    autonomy: raw.autonomy as Autonomy,
    files,
    writeRoots: roots === null ? null : [...roots as string[]],
    network: raw.network as Network,
    confirm: actionsOf(raw.confirm, 'confirm'),
    deny: actionsOf(raw.deny, 'deny'),
    readOnlyTools: [...readOnlyTools],
    unknownTools: 'deny',
  };
}

// ---- What each tool is ----------------------------------------------------------------------------------------------

/** Tools that run a shell command line, with the input field holding it (Pi's bash; bg-tasks' bg_run). */
export const commandTools: Readonly<Record<string, string>> = Object.freeze({ bash: 'command', bg_run: 'command' });
/** Tools that write one file, with the input field holding its path (Pi's edit and write). */
export const fileTools: Readonly<Record<string, string>> = Object.freeze({ edit: 'path', write: 'path' });
/**
 * The Bundle's tools that act without a command or a file of their own: start or steer a subagent (it runs under this
 * same policy) or stop a background task.
 */
export const actingTools: readonly string[] = Object.freeze(['Agent', 'steer_subagent', 'bg_stop']);
/** The Bundle's tools that only read (on top of the config's readOnlyTools). */
export const bundleReadOnlyTools: readonly string[] = Object.freeze(['bg_status', 'bg_output', 'get_subagent_result']);

// ---- The verdict ----------------------------------------------------------------------------------------------------

export type Verdict =
  | { readonly kind: 'allow' }
  | { readonly kind: 'block'; readonly reason: string }
  | { readonly kind: 'confirm'; readonly title: string; readonly message: string };

/** The fixed reasons the model reads (each starts with BLOCKED). */
export const BLOCKED = 'session access: blocked';
const holdOn = 'Do not try another way around it; tell the user if the task needs it.';
export const reasons = Object.freeze({
  denied: (action: string, segment: string) =>
    `${BLOCKED}: the command matches the denied action ${action} (${segment}). ${holdOn}`,
  outside: (path: string) => `${BLOCKED}: ${path} is outside the directories this session may write. ${holdOn}`,
  readOnly: () => `${BLOCKED}: this session is read-only; no file may be written. ${holdOn}`,
  unresolved: (path: string) => `${BLOCKED}: the path ${path} cannot be resolved, so it is not written.`,
  input: (tool: string, field: string) => `${BLOCKED}: ${tool} was called without a ${field}.`,
  unknown: (tool: string) => `${BLOCKED}: ${tool} is not a tool this session's access allows.`,
  noUi: (tool: string) => `${BLOCKED}: ${tool} needs the user's confirmation and no one can answer one here.`,
  subagent: (tool: string) =>
    `${BLOCKED}: ${tool} needs the user's confirmation, which a subagent cannot ask for. Leave this step to the main session: say in your result what it should do.`,
  declined: (tool: string) => `${BLOCKED}: the user declined this ${tool} call.`,
});

/** Where a call is judged: the session's cwd and home, and how to read a real path (tests swap it). */
export interface Where {
  readonly cwd: string;
  readonly home: string;
  readonly realpath?: (path: string) => string;
  readonly lstat?: (path: string) => unknown;
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/**
 * The absolute path Pi's edit and write tools act on (Pi 1.4.0 and 1.7.0 utils/paths.js resolvePath with
 * normalizeUnicodeSpaces and stripAtPrefix, POSIX): unicode spaces become spaces, a leading `@` goes, `~` and `~/…`
 * are the home, a file:// URL its path; a relative path is under the cwd.
 */
export function toolPath(input: string, cwd: string, home: string): string {
  let path = input.replace(UNICODE_SPACES, ' ');
  if (path.startsWith('@')) path = path.slice(1);
  if (path === '~') path = home;
  else if (path.startsWith('~/')) path = join(home, path.slice(2));
  else if (/^file:\/\//.test(path)) path = fileURLToPath(path);
  return isAbsolute(path) ? resolve(path) : resolve(cwd, path);
}

const errorCode = (error: unknown) => (error as { code?: unknown })?.code;

/**
 * The real path a write to `path` lands on: an existing path's real path (a symlink followed), else the nearest
 * existing ancestor's real path with the rest appended. undefined when that cannot be told — a dangling symlink, a
 * loop, a component that is no directory, an unreadable one — and the write is then not allowed.
 */
export function realTarget(path: string, realpath: (path: string) => string = realpathSync,
  lstat: (path: string) => unknown = lstatSync): string | undefined {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpath(current), ...rest);
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return undefined;
    }
    // ENOENT: nothing there at all, or a symlink whose target is missing (writing would create that target)
    try {
      lstat(current);
      return undefined;
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') return undefined;
    }
    const parent = resolve(current, '..');
    if (parent === current) return undefined;
    rest.unshift(basename(current));
    current = parent;
  }
}

function within(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel === '' || (!isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
}

const clip = (text: string, max = 400) => text.length > max ? `${text.slice(0, max - 1)}…` : text;
const title = (tool: string) => `pi 请求使用 ${tool}`;

/** A file tool's verdict on its path: blocked outside the write roots, else asked under autonomy ask. */
function judgeFile(policy: PolicyConfig & { readOnlyRoots?: readonly string[] },  tool: string, input: Record<string, unknown>, where: Where): Verdict {
  const field = fileTools[tool]!;
  const raw = input[field];
  if (!isText(raw)) return { kind: 'block', reason: reasons.input(tool, field) };
  if (policy.writeRoots !== null || policy.readOnlyRoots?.length) {
    if (policy.writeRoots?.length === 0) return { kind: 'block', reason: reasons.readOnly() };
    const realpath: (path: string) => string = where.realpath ?? realpathSync;
    let target: string | undefined;
    try { target = realTarget(toolPath(raw, where.cwd, where.home), realpath, where.lstat ?? lstatSync); } catch { target = undefined; }
    if (target === undefined) return { kind: 'block', reason: reasons.unresolved(raw) };
    const includes = (root: string) => within(realTarget(root, realpath, where.lstat ?? lstatSync) ?? resolve(root), target!);
    if (policy.readOnlyRoots?.some(includes)) return { kind: 'block', reason: reasons.readOnly() };
    if (policy.writeRoots && !policy.writeRoots.some(includes)) return { kind: 'block', reason: reasons.outside(raw) };
  }
  if (policy.autonomy !== 'ask') return { kind: 'allow' };
  return { kind: 'confirm', title: title(tool), message: clip(raw) };
}

/** A command tool's verdict: a denied action blocks; a confirmed action, or autonomy edits/ask, asks first. */
function judgeCommand(policy: PolicyConfig, tool: string, input: Record<string, unknown>): Verdict {
  const field = commandTools[tool]!;
  const command = input[field];
  if (typeof command !== 'string') return { kind: 'block', reason: reasons.input(tool, field) };
  const denied = matchWith(parseCommandSegments, command, policy.deny);
  if (denied.length) return { kind: 'block', reason: reasons.denied(denied[0]!.action, clip(denied[0]!.segment, 200)) };
  const asked = matchWith(parseCommandSegments, command, policy.confirm);
  if (!asked.length && policy.autonomy === 'full') return { kind: 'allow' };
  const lines = [clip(command, 2000)];
  if (asked.length) lines.push(`需确认的动作：${asked.map(hit => `${hit.action}（${clip(hit.segment, 200)}）`).join('，')}`);
  return { kind: 'confirm', title: title(tool), message: lines.join('\n') };
}

/**
 * One tool call's verdict. The tools this extension knows are judged by what they do (a command, a file write, an
 * act on the session's own subagents and background tasks); then the read-only tools pass; any other tool is
 * blocked (unknownTools: deny) — so a tool the policy has never heard of cannot go around it.
 */
export function judge(policy: PolicyConfig, toolName: string, input: unknown, where: Where): Verdict {
  const args = typeof input === 'object' && input !== null && !Array.isArray(input) ? input as Record<string, unknown> : {};
  if (Object.hasOwn(commandTools, toolName)) return judgeCommand(policy, toolName, args);
  if (Object.hasOwn(fileTools, toolName)) return judgeFile(policy, toolName, args, where);
  if (actingTools.includes(toolName)) {
    return policy.autonomy === 'full' ? { kind: 'allow' }
      : { kind: 'confirm', title: title(toolName), message: clip(JSON.stringify(args)) };
  }
  if (policy.readOnlyTools.includes(toolName) || bundleReadOnlyTools.includes(toolName)) return { kind: 'allow' };
  return { kind: 'block', reason: reasons.unknown(toolName) };
}
