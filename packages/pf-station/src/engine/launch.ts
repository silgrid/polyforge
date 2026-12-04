// launch.ts — the engine host's launch vocabulary (polyforge#286 dev.29 E6, frozen point F15/F20).
// Go: internal/polyforge/cli/daemon_flags.go DefineDaemonFlags, internal/polyforge/daemon/main.go flag handling.
//
// The flag vocabulary is R0's (test/engine_host_test.go:30-37): --socket, --server, --api-key, --machine-id,
// --data-dir, --workflows-dir, --pi-bin, --claude-bin, --config, --git-remote-base, --auto and the supervision bounds
// (--silence-window, --tool-window, --step-timeout, --stall-window, --model-error-grace), plus the rest of Go's
// DefineDaemonFlags set (test/dev knobs and the [daemon]-table overrides). Go flag syntax: `-name` or `--name`,
// `--name=value` or `--name value`, a bool takes only `--name` / `--name=false`; durations are Go duration strings.

/** The parsed launch: every Go DefineDaemonFlags flag, durations in ms (0 = the documented default). */
export interface EngineLaunch {
  /** --config: the Host file (default ~/.config/polyforge/cli.toml) */
  config: string;
  /** --socket: the station's unix socket ("" = env PF_DAEMON_SOCKET, else the Host file's daemon_socket, else the default) */
  socket: string;
  /** --server: the default Cell's AIHub base URL (test/dev; production reads the Host file) */
  server: string;
  /** --api-key: the default Cell's AIHub key (test/dev; pins the key) */
  apiKey: string;
  /** --machine-id: the default Cell's daemon id seed */
  machineId: string;
  /** --display-name (test/dev; default hostname) */
  displayName: string;
  /** --data-dir: the Host data dir (default env POLYFORGE_DATA_DIR, else ~/.local/share/polyforge) */
  dataDir: string;
  /** --workflows-dir (default ./workflows, made absolute) */
  workflowsDir: string;
  /** --pi-bin: the pi harness binary (test/dev injection point; default pi) */
  piBin: string;
  /** --claude-bin: the claude harness binary (pins claude_bin) */
  claudeBin: string;
  /** --harness-root ([daemon] harness_root) */
  harnessRoot: string;
  /** --operator-agent-dir ([daemon] operator_agent_dir) */
  operatorAgentDir: string;
  /** --git-remote-base (test/dev; default <server>/git) */
  gitRemoteBase: string;
  /** --launcher (claude|pi-web|non-interactive) */
  launcher: string;
  /** --max-concurrent-jobs ([daemon] max_concurrent_jobs; 0 = default 4) */
  maxConcurrentJobs: number;
  /** --recall-topk (test/dev; 0 = default 10) */
  recallTopK: number;
  /** --auto (null = not given: the persisted switch wins) */
  auto: boolean | null;
  /** --silence-window, --tool-window, --step-timeout, --stall-window, --model-error-grace, --ask-warm-window, --revalidate-every */
  silenceWindowMs: number;
  toolWindowMs: number;
  stepTimeoutMs: number;
  stallWindowMs: number;
  modelErrorGraceMs: number;
  askWarmWindowMs: number;
  revalidateEveryMs: number;
  /** --heartbeat-every (default 60 s; 0 disables) */
  heartbeatEveryMs: number;
  /** the flag names given on the command line (Go fs.Visit: flagWasSet, flagPinned, applyDaemonTable) */
  set: ReadonlySet<string>;
}

/** A command line the vocabulary does not accept (Go flag.ContinueOnError: exit 2, the message on stderr). */
export class EngineUsageError extends Error {
  override readonly name = 'EngineUsageError';
}

/** The default launch (no flag given). */
export function defaultLaunch(): EngineLaunch {
  return {
    config: '', socket: '', server: '', apiKey: '', machineId: '', displayName: '', dataDir: '', workflowsDir: '', piBin: '',
    claudeBin: '', harnessRoot: '', operatorAgentDir: '', gitRemoteBase: '', launcher: '',
    maxConcurrentJobs: 0, recallTopK: 0, auto: null,
    silenceWindowMs: 0, toolWindowMs: 0, stepTimeoutMs: 0, stallWindowMs: 0, modelErrorGraceMs: 0, askWarmWindowMs: 0,
    revalidateEveryMs: 0, heartbeatEveryMs: 60_000,
    set: new Set(),
  };
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] };
type Kind = 'string' | 'int' | 'bool' | 'duration';
type StrKey = { [K in keyof EngineLaunch]: EngineLaunch[K] extends string ? K : never }[keyof EngineLaunch];
type NumKey = { [K in keyof EngineLaunch]: EngineLaunch[K] extends number ? K : never }[keyof EngineLaunch];

/** Go DefineDaemonFlags: flag name → (kind, launch field). */
const FLAGS: ReadonlyMap<string, { kind: Kind; key: StrKey | NumKey | 'auto' }> = new Map([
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
  ['auto', { kind: 'bool', key: 'auto' }],
  ['silence-window', { kind: 'duration', key: 'silenceWindowMs' }],
  ['tool-window', { kind: 'duration', key: 'toolWindowMs' }],
  ['step-timeout', { kind: 'duration', key: 'stepTimeoutMs' }],
  ['stall-window', { kind: 'duration', key: 'stallWindowMs' }],
  ['model-error-grace', { kind: 'duration', key: 'modelErrorGraceMs' }],
  ['ask-warm-window', { kind: 'duration', key: 'askWarmWindowMs' }],
  ['revalidate-every', { kind: 'duration', key: 'revalidateEveryMs' }],
  ['heartbeat-every', { kind: 'duration', key: 'heartbeatEveryMs' }],
]);

/** Go strconv.ParseBool. */
function parseBool(s: string): boolean | null {
  if (['1', 't', 'T', 'TRUE', 'true', 'True'].includes(s)) return true;
  if (['0', 'f', 'F', 'FALSE', 'false', 'False'].includes(s)) return false;
  return null;
}

/** Go strconv.ParseInt(s, 0, 64): sign, 0x/0o/0b/0 prefixes, underscores only with a prefix. */
function parseInt0(s: string): number | null {
  const m = /^([+-]?)(0[xX][0-9a-fA-F_]+|0[oO][0-7_]+|0[bB][01_]+|0[0-7_]*|[1-9][0-9]*)$/.exec(s);
  if (!m) return null;
  let body = m[2]!;
  let radix = 10;
  if (/^0[xX]/.test(body)) (radix = 16), (body = body.slice(2));
  else if (/^0[oO]/.test(body)) (radix = 8), (body = body.slice(2));
  else if (/^0[bB]/.test(body)) (radix = 2), (body = body.slice(2));
  else if (body.length > 1 && body.startsWith('0')) (radix = 8), (body = body.slice(1));
  if (body.includes('_')) {
    if (radix === 10 || body.startsWith('_') || body.endsWith('_') || body.includes('__')) return null;
    body = body.replaceAll('_', '');
  }
  if (body === '') return null;
  const v = Number.parseInt(body, radix);
  if (!Number.isSafeInteger(v)) return null;
  return m[1] === '-' ? -v : v;
}

/** Parses the engine argv (the flags only; no subcommand). Throws EngineUsageError on an unknown flag, a bad value or a positional argument. */
export function parseEngineArgs(argv: readonly string[]): EngineLaunch {
  const out = defaultLaunch() as Mutable<EngineLaunch>;
  const set = new Set<string>();
  const args = [...argv];
  while (args.length > 0) {
    const a = args[0]!;
    if (a.length < 2 || a[0] !== '-') break; // Go: a non-flag (or a lone "-") ends the flags
    let numMinuses = 1;
    if (a[1] === '-') {
      numMinuses = 2;
      if (a.length === 2) {
        args.shift(); // "--" terminates the flags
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
    if (def.kind === 'bool') {
      const b = value === null ? true : parseBool(value);
      if (b === null) throw new EngineUsageError(`invalid boolean value ${JSON.stringify(value)} for -${name}: parse error`);
      out.auto = b;
    } else {
      if (value === null) {
        if (args.length === 0) throw new EngineUsageError(`flag needs an argument: -${name}`);
        value = args.shift()!;
      }
      if (def.kind === 'string') out[def.key as StrKey] = value;
      else {
        const n = def.kind === 'int' ? parseInt0(value) : parseDurationOrNull(value);
        if (n === null) throw new EngineUsageError(`invalid value ${JSON.stringify(value)} for flag -${name}: parse error`);
        out[def.key as NumKey] = n;
      }
    }
    set.add(name);
  }
  if (args.length > 0) throw new EngineUsageError(`pf daemon: unexpected arguments [${args.join(' ')}]`);
  out.set = set;
  return out;
}

const UNIT_NS: Readonly<Record<string, number>> = { ns: 1, us: 1e3, 'µs': 1e3, 'μs': 1e3, ms: 1e6, s: 1e9, m: 60e9, h: 3600e9 };

/** Go time.ParseDuration in ms, or null. */
function parseDurationOrNull(s: string): number | null {
  let rest = s;
  let neg = false;
  if (rest.startsWith('-') || rest.startsWith('+')) {
    neg = rest[0] === '-';
    rest = rest.slice(1);
  }
  if (rest === '0') return 0;
  if (rest === '') return null;
  let ns = 0;
  while (rest !== '') {
    const m = /^([0-9]*)(?:\.([0-9]*))?/.exec(rest)!;
    const whole = m[1]!;
    const frac = m[2];
    if (whole === '' && (frac === undefined || frac === '')) return null;
    rest = rest.slice(m[0].length);
    const u = /^[^0-9.]+/.exec(rest);
    if (!u) return null; // a number without a unit
    const unit = UNIT_NS[u[0]];
    if (unit === undefined) return null;
    rest = rest.slice(u[0].length);
    ns += Number(whole || '0') * unit + (frac ? Number(`0.${frac}`) * unit : 0);
  }
  const ms = ns / 1e6;
  return neg ? -ms : ms;
}

/** Parses a Go duration string ("90m", "1h30m", "500ms", "-1s", "0") into ms; throws EngineUsageError. */
export function parseGoDuration(s: string): number {
  const v = parseDurationOrNull(s);
  if (v === null) throw new EngineUsageError(`time: invalid duration ${JSON.stringify(s)}`);
  return v;
}
