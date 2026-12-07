// daemon.ts — the cli.toml [daemon] table (Go: internal/polyforge/cli/config.go
// DaemonSettings and parseDaemonTable). A zero field is unset (the documented
// default applies); every value is validated on load with Go's refusal texts.
// Durations are nanoseconds as bigint (Go's time.Duration, exact).

import { availableParallelism, totalmem } from 'node:os';
import { goQuote, trimSpace } from '../gostd/text.ts';
import { isAbs, splitList } from '../gostd/filepath.ts';
import { parseDuration } from '../gostd/duration.ts';
import { atoi, parseFloat64, parseBool } from '../gostd/strconv.ts';
import { coreFlatKeys, parseQuotedArray, parseQuotedValue, type KV } from './toml.ts';

export const LangEN = 'en';
export const LangZhCN = 'zh-CN';
/** The agent language an absent key means. */
export const DefaultLanguage = LangEN;

/** stepcall.IsLanguage. */
export function isLanguage(v: string): boolean {
  return v === LangEN || v === LangZhCN;
}

/** The oldest interpreter the step scripts support (cli.MinPython). */
export const MinPython: readonly [number, number] = [3, 9];
export function minPythonString(): string {
  return `${MinPython[0]}.${MinPython[1]}`;
}

/** The cli.toml [daemon] table; zero / '' / null = unset. */
export interface DaemonSettings {
  stepTimeout: bigint;
  stallWindow: bigint;
  askWarmWindow: bigint;
  askAutoReplyEnabled: boolean | null;
  askAutoReplyTimeout: bigint;
  harnessRoot: string;
  operatorAgentDir: string;
  python: string;
  maxConcurrentJobs: number;
  maxConcurrentTasks: number;
  maxConcurrentBars: number;
  barLoadThreshold: number;
  commandPath: string;
  containerEngine: string;
  cellMaxConcurrentJobs: number;
  machineID: string;
  heartbeatEvery: bigint;
  agentLanguage: string;
  /** null = undeclared; [] = declared empty. */
  transientErrorPatterns: string[] | null;
  modelErrorPatterns: string[] | null;
  slowModelMedianLatency: bigint;
  slowModelP90Latency: bigint;
}

/** Every daemon default (the zero value). */
export function zeroDaemonSettings(): DaemonSettings {
  return {
    stepTimeout: 0n, stallWindow: 0n, askWarmWindow: 0n, askAutoReplyEnabled: null, askAutoReplyTimeout: 0n,
    harnessRoot: '', operatorAgentDir: '', python: '', maxConcurrentJobs: 0, maxConcurrentTasks: 0,
    maxConcurrentBars: 0, barLoadThreshold: 0, commandPath: '', containerEngine: '', cellMaxConcurrentJobs: 0,
    machineID: '', heartbeatEvery: 0n, agentLanguage: '', transientErrorPatterns: null, modelErrorPatterns: null,
    slowModelMedianLatency: 0n, slowModelP90Latency: 0n,
  };
}

/** The typed refusal of one [daemon] entry: file, line and key. */
export class DaemonKeyError extends Error {
  readonly file: string;
  readonly line: number;
  readonly key: string;
  readonly reason: string;
  constructor(file: string, line: number, key: string, reason: string) {
    super(`config ${file}: line ${line}: [daemon] ${key}: ${reason}`);
    this.name = 'DaemonKeyError';
    this.file = file;
    this.line = line;
    this.key = key;
    this.reason = reason;
  }
}

/** The [daemon] key names in the key model's order (config_keys.go knownDaemonKeyNames). */
export const DaemonKeyNames: readonly string[] = [
  'step_timeout', 'stall_window', 'ask_warm_window', 'ask_auto_reply_enabled', 'ask_auto_reply_timeout',
  'harness_root', 'operator_agent_dir', 'python', 'container_engine', 'max_concurrent_jobs',
  'max_concurrent_tasks', 'max_concurrent_bars', 'bar_load_threshold', 'command_path',
  'cell_max_concurrent_jobs', 'machine_id', 'heartbeat_every', 'agent_language',
  'transient_error_patterns', 'model_error_patterns', 'slow_model_median_latency', 'slow_model_p90_latency',
];

function quoted(val: string, ln: number): string | null {
  try {
    return parseQuotedValue(val, ln);
  } catch {
    return null;
  }
}

/** parseDaemonTable: validates the [daemon] rows (throws DaemonKeyError). */
export function parseDaemonTable(file: string, kvs: readonly KV[]): DaemonSettings {
  const s = zeroDaemonSettings();
  const seen = new Set<string>();
  for (const kv of kvs) {
    const refuse = (reason: string) => new DaemonKeyError(file, kv.line, kv.key, reason);
    if (seen.has(kv.key)) throw refuse('duplicate key');
    seen.add(kv.key);
    switch (kv.key) {
      case 'heartbeat_every': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted Go duration, e.g. "60s"');
        const d = parseDuration(v);
        if (d === null || d <= 0n) throw refuse(`${goQuote(v)} is not a positive Go duration (e.g. "60s")`);
        s.heartbeatEvery = d;
        break;
      }
      case 'machine_id': {
        const v = quoted(kv.val, kv.line);
        if (v === null || trimSpace(v) === '') throw refuse('must be a non-empty quoted string');
        s.machineID = v;
        break;
      }
      case 'step_timeout':
      case 'stall_window': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted Go duration, e.g. "45m"');
        const d = parseDuration(v);
        if (d === null) throw refuse(`${goQuote(v)} is not a Go duration (e.g. "45m", "1h30m")`);
        if (kv.key === 'step_timeout') {
          if (d <= 0n) throw refuse('must be > 0');
          s.stepTimeout = d;
        } else {
          if (d === 0n) throw refuse('must be non-zero (a negative value disables the stall check; remove the key for the default)');
          s.stallWindow = d;
        }
        break;
      }
      case 'harness_root':
      case 'operator_agent_dir': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted absolute path');
        if (!isAbs(v)) throw refuse(`${goQuote(v)} is not an absolute path (no ~ or $HOME expansion)`);
        if (kv.key === 'harness_root') s.harnessRoot = v;
        else s.operatorAgentDir = v;
        break;
      }
      case 'container_engine': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be "docker" or "podman" (quoted)');
        if (v !== 'docker' && v !== 'podman') throw refuse(`must be "docker" or "podman" (quoted), got ${kv.val}`);
        s.containerEngine = v;
        break;
      }
      case 'python': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted absolute path to a Python >= ' + minPythonString() + ' interpreter');
        if (!isAbs(v)) throw refuse(`${goQuote(v)} is not an absolute path (no ~ or $HOME expansion; remove the key for python3 on the daemon's PATH)`);
        s.python = v;
        break;
      }
      case 'max_concurrent_jobs':
      case 'max_concurrent_tasks':
      case 'max_concurrent_bars':
      case 'cell_max_concurrent_jobs': {
        const n = atoi(kv.val);
        if (n === null) throw refuse(`must be an unquoted integer >= 1, got ${kv.val}`);
        if (n < 1) throw refuse('must be >= 1');
        if (kv.key === 'max_concurrent_jobs') s.maxConcurrentJobs = n;
        else if (kv.key === 'max_concurrent_tasks') s.maxConcurrentTasks = n;
        else if (kv.key === 'cell_max_concurrent_jobs') s.cellMaxConcurrentJobs = n;
        else s.maxConcurrentBars = n;
        break;
      }
      case 'bar_load_threshold': {
        const f = parseFloat64(kv.val);
        if (f === null || f <= 0 || !Number.isFinite(f)) {
          throw refuse(`must be an unquoted number > 0 (a 1-minute load average, e.g. 12 or 7.5), got ${kv.val}`);
        }
        s.barLoadThreshold = f;
        break;
      }
      case 'ask_auto_reply_enabled': {
        const v = trimSpace(kv.val);
        const b = parseBool(v);
        if (b === null || (v !== 'true' && v !== 'false')) {
          throw refuse('must be the unquoted boolean true or false (remove the key for the default, on)');
        }
        s.askAutoReplyEnabled = b;
        break;
      }
      case 'ask_auto_reply_timeout': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted Go duration, e.g. "30m"');
        const d = parseDuration(v);
        if (d === null || d <= 0n) throw refuse(`${goQuote(v)} is not a positive Go duration (e.g. "30m", "1h")`);
        s.askAutoReplyTimeout = d;
        break;
      }
      case 'ask_warm_window': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted Go duration, e.g. "15m"');
        const d = parseDuration(v);
        if (d === null || d <= 0n) throw refuse(`${goQuote(v)} is not a positive Go duration (e.g. "15m", "1h")`);
        s.askWarmWindow = d;
        break;
      }
      case 'command_path': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted PATH value, e.g. "/usr/local/go/bin:/usr/bin:/bin"');
        if (v === '') throw refuse('must be non-empty (remove the key for the default: the PATH the station hands its engine)');
        for (const dir of splitList(v)) {
          if (!isAbs(dir)) {
            throw refuse(`entry ${goQuote(dir)} is not an absolute directory (every entry is absolute; no empty entry, no ~ or $HOME expansion)`);
          }
        }
        s.commandPath = v;
        break;
      }
      case 'agent_language': {
        const v = quoted(kv.val, kv.line);
        if (v === null || !isLanguage(v)) throw refuse(`must be "${LangEN}" or "${LangZhCN}" (quoted), got ${kv.val}`);
        s.agentLanguage = v;
        break;
      }
      case 'transient_error_patterns':
      case 'model_error_patterns': {
        let items: string[];
        try {
          items = parseQuotedArray(kv.val, kv.line);
        } catch (err) {
          throw refuse(`must be an array of quoted texts, e.g. ["gateway timeout", 'over quota']: ${(err as Error).message}`);
        }
        // each item is plain text, matched case-insensitively (liveconfig.ts); only the empty one is refused
        for (const item of items) if (item === '') throw refuse('an empty pattern matches every failure — remove it');
        if (kv.key === 'transient_error_patterns') s.transientErrorPatterns = items;
        else s.modelErrorPatterns = items;
        break;
      }
      case 'slow_model_median_latency':
      case 'slow_model_p90_latency': {
        const v = quoted(kv.val, kv.line);
        if (v === null) throw refuse('must be a quoted Go duration, e.g. "60s"');
        const d = parseDuration(v);
        if (d === null || d <= 0n) throw refuse(`${goQuote(v)} is not a positive Go duration (e.g. "60s", "3m")`);
        if (kv.key === 'slow_model_median_latency') s.slowModelMedianLatency = d;
        else s.slowModelP90Latency = d;
        break;
      }
      default:
        if (coreFlatKeys.has(kv.key)) {
          throw refuse('a top-level key: move it above the [daemon] header (every key below the header belongs to the table)');
        }
        throw refuse('unknown key (the [daemon] table carries only ' + DaemonKeyNames.join(', ') + ')');
    }
  }
  return s;
}

/** What the capacity defaults are computed from: the CPUs this process may use and its memory in MiB. */
export interface HostResources {
  cpus: number;
  memoryMiB: number;
}

/**
 * The host as the station sees it: available parallelism counts a cgroup CPU quota and the affinity mask, so a
 * container or VM reports its own share; memory is the cgroup limit when one is set, else the machine's.
 */
export function hostResources(): HostResources {
  const total = totalmem();
  const limit = process.constrainedMemory();
  const bytes = limit > 0 && limit < total ? limit : total;
  return { cpus: availableParallelism(), memoryMiB: Math.floor(bytes / (1024 * 1024)) };
}

/**
 * The job cap an unset max_concurrent_jobs takes: CPUs less 2 (room for the station and the UI), and no more than
 * one job per 2.5 GiB (a job's harness and its sub-agents); at least 1.
 */
export function defaultMaxConcurrentJobs(r: HostResources = hostResources()): number {
  return Math.max(1, Math.min(r.cpus - 2, Math.floor(r.memoryMiB / 2560)));
}

/** The heavy-run slots an unset max_concurrent_bars takes: a heavy run tends to fill every CPU, so one per 16. */
export function defaultMaxConcurrentBars(r: HostResources = hostResources()): number {
  return Math.max(1, Math.floor(r.cpus / 16));
}

/** The load gate an unset bar_load_threshold takes: CPUs less 4, at least 1. */
export function defaultBarLoadThreshold(r: HostResources = hostResources()): number {
  return Math.max(r.cpus - 4, 1);
}

/** ResolveContainerEngine: the configured engine, docker when unset. */
export function resolveContainerEngine(configured: string): string {
  return configured === '' ? 'docker' : configured;
}
