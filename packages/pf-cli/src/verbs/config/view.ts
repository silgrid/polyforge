// view.ts — one load of a config file and its effective values (polyforge#286
// dev.29 C4; Go: internal/polyforge/cli/verbs_config.go configView,
// loadConfigView, flatValue, daemonValue, daemonListValue, daemonDefault,
// summarizeValueOf, memoryPolicyList, fileFact).

import { dirname, join } from 'node:path';
import { GoTyped, go } from '@polyforge/pf-core/contract';
import {
  cellFileName, defaultDaemonSocket, DefaultKey, DefaultLanguage, DefaultMaxConcurrentBars, DefaultProfile, defaultBarLoadThreshold,
  defaultMemoryPolicy, defaultServer, DefaultSummarizeIntervalSec, DefaultSummarizeLanguage, gotext, loadFileConfig, parseConfigText,
  parseConfigTOML, readConfigText, resolveContainerEngine, type Config, type DaemonSettings, type KV, type SummarizeSettings, type WorkspaceSection,
} from '@polyforge/pf-core/config';
import { formatGoDuration } from '../../kernel/flag.ts';
import type { CliContext } from '../../kernel/context.ts';
import { sha256Hex } from './common.ts';
import { scopePath, type ConfigScope } from './scope.ts';

/** One load of the file plus the effective (file + env + flag) view and the raw key presence the source reporting needs. */
export interface ConfigView {
  path: string;
  /** the file's bytes as a Go string ("" when absent) */
  raw: string;
  exists: boolean;
  flat: Map<string, string>;
  sections: WorkspaceSection[];
  dkvs: KV[];
  file: Config;
  eff: Config;
  defaultAgentLanguage: string;
}

/** Go loadConfigView. */
export function loadConfigView(cli: CliContext, sc: ConfigScope): ConfigView {
  const path = scopePath(cli, sc);
  const { text: raw, exists } = readConfigText(path);
  const file = parseConfigText(path, raw);
  let flat = new Map<string, string>();
  let sections: WorkspaceSection[] = [];
  let dkvs: KV[] = [];
  if (exists) {
    const p = parseConfigTOML(path, raw);
    flat = p.flat;
    sections = p.sections;
    dkvs = p.daemon;
  }
  const eff = parseConfigText(path, raw);
  // applyEnv, then the connection flags
  const sock = process.env.PF_DAEMON_SOCKET ?? '';
  if (sock !== '') eff.daemonSocket = sock;
  const user = process.env.PF_USER_ID ?? '';
  if (user !== '') eff.userID = user;
  if (cli.flagSocket !== '') eff.daemonSocket = cli.flagSocket;
  if (cli.flagUser !== '') eff.userID = cli.flagUser;
  // a named Cell's unset agent_language is a live projection of the default Cell
  let defaultAgentLanguage = '';
  if (sc.profile !== '' && sc.profile !== DefaultProfile) {
    try {
      defaultAgentLanguage = loadFileConfig(join(dirname(path), cellFileName(DefaultProfile))).daemon.agentLanguage;
    } catch {
      defaultAgentLanguage = '';
    }
  }
  return { path, raw, exists, flat, sections, dkvs, file, eff, defaultAgentLanguage };
}

/** Go configView.flatValue: a flat key's effective value and source. */
export function flatValue(cli: CliContext, v: ConfigView, key: string): [string, string] {
  const env = (name: string): string => process.env[name] ?? '';
  switch (key) {
    case 'daemon_socket':
      if (cli.flagSocket !== '') return [cli.flagSocket, 'flag'];
      if (env('PF_DAEMON_SOCKET') !== '') return [env('PF_DAEMON_SOCKET'), 'env'];
      break;
    case 'user_id':
      if (cli.flagUser !== '') return [cli.flagUser, 'flag'];
      if (env('PF_USER_ID') !== '') return [env('PF_USER_ID'), 'env'];
      break;
  }
  if (v.flat.has(key)) return [v.flat.get(key)!, 'file'];
  switch (key) {
    case 'server':
      return [defaultServer, 'default'];
    case 'daemon_socket':
      return [defaultDaemonSocket(), 'default'];
  }
  return ['', 'default'];
}

/** Go configView.hasDaemonKey. */
export function hasDaemonKey(v: ConfigView, key: string): boolean {
  return v.dkvs.some((kv) => kv.key === key);
}

const dur = (ns: bigint): string => (ns !== 0n ? formatGoDuration(ns) : '');
const posInt = (n: number): string => (n > 0 ? String(n) : '');

/** Go daemonValue: one [daemon] key's effective value ("" = unset). */
export function daemonValue(d: DaemonSettings, key: string): string {
  switch (key) {
    case 'ask_auto_reply_enabled':
      return d.askAutoReplyEnabled === null ? '' : String(d.askAutoReplyEnabled);
    case 'ask_auto_reply_timeout':
      return dur(d.askAutoReplyTimeout);
    case 'step_timeout':
      return dur(d.stepTimeout);
    case 'stall_window':
      return dur(d.stallWindow);
    case 'harness_root':
      return d.harnessRoot;
    case 'operator_agent_dir':
      return d.operatorAgentDir;
    case 'python':
      return d.python;
    case 'container_engine':
      // polyforge#159: the raw file value; the read face's default is daemonDefault's
      return d.containerEngine;
    case 'max_concurrent_jobs':
      return posInt(d.maxConcurrentJobs);
    case 'max_concurrent_tasks':
      return posInt(d.maxConcurrentTasks);
    case 'max_concurrent_bars':
      return posInt(d.maxConcurrentBars);
    case 'bar_load_threshold':
      return d.barLoadThreshold > 0 ? formatFloatG(d.barLoadThreshold) : '';
    case 'command_path':
      return d.commandPath;
    case 'cell_max_concurrent_jobs':
      return posInt(d.cellMaxConcurrentJobs);
    case 'machine_id':
      return d.machineID;
    case 'heartbeat_every':
      return dur(d.heartbeatEvery);
    case 'agent_language':
      return d.agentLanguage;
    case 'slow_model_median_latency':
      return dur(d.slowModelMedianLatency);
    case 'slow_model_p90_latency':
      return dur(d.slowModelP90Latency);
  }
  return '';
}

/** Go daemonListValue: one [daemon] pattern list (null = unset; polyforge#51). */
export function daemonListValue(d: DaemonSettings, key: string): string[] | null {
  switch (key) {
    case 'transient_error_patterns':
      return d.transientErrorPatterns;
    case 'model_error_patterns':
      return d.modelErrorPatterns;
  }
  return null;
}

/** task.DefaultLimit, supervise's defaults (Go values: the daemon's own resolution of an unset key). */
const TaskDefaultLimit = 2;
const DefaultAskAutoReplyTimeoutNs = 30n * 60n * 1_000_000_000n;
const DefaultSlowModelMedianLatencyNs = 60n * 1_000_000_000n;
const DefaultSlowModelP90LatencyNs = 180n * 1_000_000_000n;

/** Go daemonDefault: the value an unset [daemon] key takes, for the keys whose default `pf config` shows ("" = <unset>). */
export function daemonDefault(key: string): string {
  switch (key) {
    case 'max_concurrent_tasks':
      return String(TaskDefaultLimit);
    case 'max_concurrent_bars':
      return String(DefaultMaxConcurrentBars);
    case 'bar_load_threshold':
      return formatFloatG(defaultBarLoadThreshold());
    case 'agent_language':
      return DefaultLanguage;
    case 'ask_auto_reply_enabled':
      return 'true';
    case 'ask_auto_reply_timeout':
      return formatGoDuration(DefaultAskAutoReplyTimeoutNs);
    case 'container_engine':
      return resolveContainerEngine('');
    case 'slow_model_median_latency':
      return formatGoDuration(DefaultSlowModelMedianLatencyNs);
    case 'slow_model_p90_latency':
      return formatGoDuration(DefaultSlowModelP90LatencyNs);
  }
  return '';
}

/** strconv.FormatFloat(v, 'g', -1, 64): the shortest digits; %e when the exponent is < -4 or >= 21 → Go uses 6 for shortest. */
export function formatFloatG(v: number): string {
  if (!Number.isFinite(v)) return v > 0 ? '+Inf' : v < 0 ? '-Inf' : 'NaN';
  if (v === 0) return Object.is(v, -0) ? '-0' : '0';
  const e = v.toExponential(); // shortest round-trip digits, e.g. "1.5e+6"
  const [mant, expText] = e.split('e') as [string, string];
  const exp = Number(expText);
  if (exp < -4 || exp >= 6) {
    const sign = exp < 0 ? '-' : '+';
    const abs = String(Math.abs(exp)).padStart(2, '0');
    return `${mant}e${sign}${abs}`;
  }
  const digits = mant.replace('-', '').replace('.', '');
  const neg = v < 0 ? '-' : '';
  if (exp >= 0) {
    const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, '0');
    const frac = digits.slice(exp + 1);
    return neg + intPart + (frac === '' ? '' : '.' + frac);
  }
  return neg + '0.' + '0'.repeat(-exp - 1) + digits;
}

/** Go summarizeValueOf: one summarize key's effective value and source. */
export function summarizeValueOf(s: SummarizeSettings | null, key: string): { value: unknown; source: string } {
  switch (key) {
    case 'summarize.models':
      if (s === null) return { value: null, source: 'default' };
      return { value: [...s.models], source: 'file' };
    case 'summarize.language':
      if (s === null || s.language === '') return { value: DefaultSummarizeLanguage, source: 'default' };
      return { value: s.language, source: 'file' };
    case 'summarize.interval_sec':
      if (s === null || s.intervalSec === 0) return { value: DefaultSummarizeIntervalSec, source: 'default' };
      return { value: s.intervalSec, source: 'file' };
  }
  return { value: null, source: 'default' };
}

const policyListEntryType = go.struct<{ record: string[]; skip: string[]; declared: boolean }>('cli.policyListEntry', () => [
  go.field('record', go.slice(go.string)),
  go.field('skip', go.slice(go.string)),
  go.field('declared', go.bool),
]);

/** Go policyListEntry: one memory_policy entry's lists and whether cli.toml declares it (encoded in struct order). */
export class PolicyListEntry extends GoTyped<{ record: string[]; skip: string[]; declared: boolean }> {
  constructor(record: string[], skip: string[], declared: boolean) {
    super(policyListEntryType, { record, skip, declared });
  }
  get record(): string[] {
    return this.value.record;
  }
  get skip(): string[] {
    return this.value.skip;
  }
  get declared(): boolean {
    return this.value.declared;
  }
}

/**
 * Go memoryPolicyList: one block per mapped workspace path carrying its
 * `default` entry (the declared lists, else the built-in ones) and every
 * mapped project's OWN declared lists (never pre-merged), each with
 * whether it is declared.
 */
export function memoryPolicyList(cfg: Config): Map<string, Map<string, PolicyListEntry>> {
  const builtin = defaultMemoryPolicy();
  const out = new Map<string, Map<string, PolicyListEntry>>();
  for (const ws of cfg.mapping.workspaces()) {
    const declared = cfg.memoryPolicy?.get(ws) ?? null;
    const d = declared?.get(DefaultKey);
    const block = new Map<string, PolicyListEntry>();
    block.set(DefaultKey, new PolicyListEntry(d?.record ?? builtin.record, d?.skip ?? builtin.skip, d !== undefined));
    for (const p of cfg.mapping.projectsOf(ws) ?? []) {
      const e = declared?.get(p);
      block.set(p, new PolicyListEntry(e?.record ?? [], e?.skip ?? [], e !== undefined));
    }
    out.set(ws, block);
  }
  return out;
}

const fileFactType = go.struct<{ path: string; sha256: string; exists: boolean }>('cli.configFileFact', () => [
  go.field('path', go.string),
  go.field('sha256', go.string, 'omitempty'),
  go.field('exists', go.bool),
]);

/** Go configFileFact: the file's path, its sha256 when it exists, and whether it does. */
export function fileFact(v: ConfigView): GoTyped<{ path: string; sha256: string; exists: boolean }> {
  return new GoTyped(fileFactType, { path: v.path, sha256: v.exists ? sha256Hex(gotext.encodeGoString(v.raw)) : '', exists: v.exists });
}
