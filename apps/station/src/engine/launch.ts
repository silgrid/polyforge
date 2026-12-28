import { durationNanos } from '@polyforge/kernel';

export interface EngineLaunch {
  config: string;
  socket: string;
  server: string;
  apiKey: string;
  machineId: string;
  displayName: string;
  dataDir: string;
  workflowsDir: string;
  piBin: string;
  claudeBin: string;
  harnessRoot: string;
  operatorAgentDir: string;
  gitRemoteBase: string;
  launcher: string;
  maxConcurrentJobs: number;
  recallTopK: number;
  silenceWindowMs: number;
  toolWindowMs: number;
  stepTimeoutMs: number;
  stallWindowMs: number;
  modelErrorGraceMs: number;
  revalidateEveryMs: number;
  heartbeatEveryMs: number;
  set: ReadonlySet<string>;
}

export class EngineUsageError extends Error {
  override readonly name = 'EngineUsageError';
}

export function defaultLaunch(): EngineLaunch {
  return {
    config: '', socket: '', server: '', apiKey: '', machineId: '', displayName: '', dataDir: '', workflowsDir: '', piBin: '',
    claudeBin: '', harnessRoot: '', operatorAgentDir: '', gitRemoteBase: '', launcher: '',
    maxConcurrentJobs: 0, recallTopK: 0,
    silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0,
    revalidateEveryMs: 0, heartbeatEveryMs: 60_000,
    set: new Set(),
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Kind = 'string' | 'int' | 'duration';
type StrKey = { [K in keyof EngineLaunch]: EngineLaunch[K] extends string ? K : never }[keyof EngineLaunch];
type NumKey = { [K in keyof EngineLaunch]: EngineLaunch[K] extends number ? K : never }[keyof EngineLaunch];

const FLAGS: ReadonlyMap<string, { kind: Kind; key: StrKey | NumKey }> = new Map([
  ['config', { kind: 'string', key: 'config' }],
  ['socket', { kind: 'string', key: 'socket' }],
  ['server', { kind: 'string', key: 'server' }],
  ['api-key', { kind: 'string', key: 'apiKey' }],
  ['machine-id', { kind: 'string', key: 'machineId' }],
  ['display-name', { kind: 'string', key: 'displayName' }],
  ['data-dir', { kind: 'string', key: 'dataDir' }],
  ['workflows-dir', { kind: 'string', key: 'workflowsDir' }],
  ['pi-bin', { kind: 'string', key: 'piBin' }],
  ['claude-bin', { kind: 'string', key: 'claudeBin' }],
  ['harness-root', { kind: 'string', key: 'harnessRoot' }],
  ['operator-agent-dir', { kind: 'string', key: 'operatorAgentDir' }],
  ['git-remote-base', { kind: 'string', key: 'gitRemoteBase' }],
  ['launcher', { kind: 'string', key: 'launcher' }],
  ['max-concurrent-jobs', { kind: 'int', key: 'maxConcurrentJobs' }],
  ['recall-topk', { kind: 'int', key: 'recallTopK' }],
  ['silence-window', { kind: 'duration', key: 'silenceWindowMs' }],
  ['tool-window', { kind: 'duration', key: 'toolWindowMs' }],
  ['step-timeout', { kind: 'duration', key: 'stepTimeoutMs' }],
  ['stall-window', { kind: 'duration', key: 'stallWindowMs' }],
  ['model-error-grace', { kind: 'duration', key: 'modelErrorGraceMs' }],
  ['revalidate-every', { kind: 'duration', key: 'revalidateEveryMs' }],
  ['heartbeat-every', { kind: 'duration', key: 'heartbeatEveryMs' }],
]);

function parseInt0(s: string): number | null {
  const raw = s.replace(/^(\+|-)?0([0-7]+)$/, '$10o$2');
  if (!/^[+-]?(?:0[oO][0-7]+|0[xX][0-9a-fA-F]+|0[bB][01]+|0|[1-9]\d*)$/.test(raw)) return null;
  const n = Number(raw.replace(/^[+-]/, '')) * (s.startsWith('-') ? -1 : 1);
  return Number.isSafeInteger(n) ? n : null;
}

function parseDurationMs(s: string): number | null {
  const ns = durationNanos(s);
  return ns === null ? null : Number(ns) / 1e6;
}

export function parseEngineArgs(argv: readonly string[]): EngineLaunch {
  const out = defaultLaunch() as Mutable<EngineLaunch>;
  const set = new Set<string>();
  const args = [...argv];
  while (args.length > 0) {
    const a = args[0]!;
    if (a.length < 2 || a[0] !== '-') break;
    let numMinuses = 1;
    if (a[1] === '-') {
      numMinuses = 2;
      if (a.length === 2) {
        args.shift();
        break;
      }
    }
    let name = a.slice(numMinuses);
    if (name.length === 0 || name[0] === '-' || name[0] === '=') throw new EngineUsageError(`bad flag syntax: ${a}`);
    args.shift();
    let value: string | null = null;
    const eq = name.indexOf('=');
    if (eq >= 1) {
      value = name.slice(eq + 1);
      name = name.slice(0, eq);
    }
    const def = FLAGS.get(name);
    if (!def) throw new EngineUsageError(`flag provided but not defined: -${name}`);
    if (value === null) {
      if (args.length === 0) throw new EngineUsageError(`flag needs an argument: -${name}`);
      value = args.shift()!;
    }
    if (def.kind === 'string') out[def.key as StrKey] = value;
    else {
      const n = def.kind === 'int' ? parseInt0(value) : parseDurationMs(value);
      if (n === null) throw new EngineUsageError(`invalid value ${JSON.stringify(value)} for flag -${name}: parse error`);
      out[def.key as NumKey] = n;
    }
    set.add(name);
  }
  if (args.length > 0) throw new EngineUsageError(`pf daemon: unexpected arguments [${args.join(' ')}]`);
  out.set = set;
  return out;
}
