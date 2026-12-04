// Go↔TS cross-implementation test of the config layer (polyforge#286 dev.29
// B2). The Go half is conformance/go/b2configxval: the Go pf's own exported
// API (cli.ParseConfigBytes / LoadFileConfig / LoadHostSet / cli.Run for
// `pf config set|unset`, `pf cell add`, `pf init`; cellcfg; mapping), built
// once per run with an overlay that stubs webui's go:embed (no frontend build
// needed, the worktree untouched). Both sides answer the same operations:
//
//   - read:  one corpus of cli.toml texts parsed by both → identical results
//            (every value, every refusal text, the typed-error chain);
//   - Go writes → TS reads: `pf config set|unset` edits files, TS parses them;
//   - TS writes → Go reads: the TS editor edits a copy, Go parses it;
//   - and the written bytes of both editors are compared after every step.
//
// Every process runs with HOME, XDG_CONFIG_HOME and POLYFORGE_DATA_DIR inside
// a fresh temp dir; the Go tool refuses to start otherwise.

import { tempDir } from './config-helpers.ts';
import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import {
  ApiError, AmbiguityError, AmbiguousCwdError, DaemonKeyError, DuplicateError, HostSet, KeyError, Plan, TableKeyError,
  asError, conflicts, discover, editConfigFile, editConfigText, initMemoryPolicy, loadFileConfig, matchCwd,
  memoryPolicyFor, normalizeServer, parseConfigText, renderCellFile, validateConfigForDaemon, type Config,
} from '../src/config/index.ts';
import { decodeGoString, encodeGoString, goQuote } from '../src/config/go/text.ts';
import { WorkspaceError, loadWorkspaceYAMLBytes, projectKeys, type WorkspaceConfig } from '../src/config/wsyaml.ts';

const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
const env = {
  HOME: join(tempDir('b2-xh-'), 'home'),
  XDG_CONFIG_HOME: tempDir('b2-xx-'),
  POLYFORGE_DATA_DIR: tempDir('b2-xd-'),
  PF_DAEMON_SOCKET: '',
};
mkdirSync(env.HOME, { recursive: true });
env.PF_DAEMON_SOCKET = join(env.POLYFORGE_DATA_DIR, 'no-daemon.sock');
Object.assign(process.env, env);
delete process.env.PF_DAEMON_SOCKET; // LoadFileConfig never reads it; cli.Run gets it below
let tool = '';

before(() => {
  if (!goBin) return;
  const dir = tempDir('b2-xbin-');
  const stub = join(dir, 'embed_stub.go');
  writeFileSync(stub, 'package webui\n\nimport (\n\t"io/fs"\n\t"testing/fstest"\n)\n\n// Dist is the cross-test build\'s stand-in for the embedded console.\nfunc Dist() (fs.FS, error) {\n\treturn fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("stub")}}, nil\n}\n');
  writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ Replace: { [resolve(repoRoot, 'webui', 'embed.go')]: stub } }));
  tool = join(dir, 'b2configxval');
  const r = spawnSync('go', ['build', '-overlay', join(dir, 'overlay.json'), '-o', tool, './conformance/go/b2configxval'], {
    cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, `go build b2configxval: ${r.stderr}`);
});

type Answer = Record<string, unknown>;

function goRun(ops: Record<string, unknown>[]): Answer[] {
  const r = spawnSync(tool, [], { input: JSON.stringify(ops), env: { ...process.env, ...env }, encoding: 'utf8', maxBuffer: 1 << 28 });
  assert.equal(r.status, 0, `b2configxval: ${r.stderr}`);
  return JSON.parse(r.stdout) as Answer[];
}

const q = goQuote;
const qs = (l: readonly string[] | null) => (l === null ? null : l.map(q));
const bits = (f: number) => {
  const v = new DataView(new ArrayBuffer(8));
  v.setFloat64(0, f);
  return v.getBigUint64(0).toString(16);
};

function dumpPlan(p: Plan): unknown[] {
  return p.workspaces().map((ws) => ({ workspace: q(ws), projects: qs(p.projectsOf(ws)) }));
}

function dumpConfig(c: Config): Record<string, unknown> {
  const d = c.daemon;
  const mp = c.memoryPolicy === null ? null : Object.fromEntries([...c.memoryPolicy].map(([ws, es]) =>
    [q(ws), Object.fromEntries([...es].map(([n, e]) => [q(n), { record: qs(e.record), skip: qs(e.skip) }]))]));
  return {
    server: q(c.server), api_key: q(c.apiKey), daemon_socket: q(c.daemonSocket), user_id: q(c.userID), claude_bin: q(c.claudeBin),
    model_source: q(c.modelSource), mapping: dumpPlan(c.mapping),
    daemon: {
      step_timeout: String(d.stepTimeout), stall_window: String(d.stallWindow), ask_warm_window: String(d.askWarmWindow),
      ask_auto_reply_enabled: d.askAutoReplyEnabled, ask_auto_reply_timeout: String(d.askAutoReplyTimeout),
      harness_root: q(d.harnessRoot), operator_agent_dir: q(d.operatorAgentDir), python: q(d.python),
      max_concurrent_jobs: String(d.maxConcurrentJobs), max_concurrent_tasks: String(d.maxConcurrentTasks),
      max_concurrent_bars: String(d.maxConcurrentBars), bar_load_threshold: bits(d.barLoadThreshold),
      command_path: q(d.commandPath), container_engine: q(d.containerEngine),
      cell_max_concurrent_jobs: String(d.cellMaxConcurrentJobs), machine_id: q(d.machineID),
      heartbeat_every: String(d.heartbeatEvery), agent_language: q(d.agentLanguage),
      transient_error_patterns: qs(d.transientErrorPatterns), model_error_patterns: qs(d.modelErrorPatterns),
      slow_model_median_latency: String(d.slowModelMedianLatency), slow_model_p90_latency: String(d.slowModelP90Latency),
    },
    summarize: c.summarize === null ? null : { models: qs(c.summarize.models), language: q(c.summarize.language), interval_sec: String(c.summarize.intervalSec) },
    memory_policy: mp,
    step_tiers: c.stepTiers === null ? null : Object.fromEntries([...c.stepTiers].map(([t, l]) => [q(t), qs(l)])),
  };
}

function errTypes(err: unknown): string[] {
  const out: string[] = [];
  for (const [name, cls] of [['AmbiguityError', AmbiguityError], ['DuplicateError', DuplicateError], ['KeyError', KeyError],
    ['DaemonKeyError', DaemonKeyError], ['TableKeyError', TableKeyError], ['AmbiguousCwdError', AmbiguousCwdError]] as const) {
    if (asError(err, cls as never)) out.push(name);
  }
  return out;
}

function tsAnswer(fn: () => Answer): Answer {
  try {
    return fn();
  } catch (err) {
    const a: Answer = { ok: false, error: q((err as Error).message), types: errTypes(err) };
    if (err instanceof ApiError) a.code = q(err.code);
    return a;
  }
}

// ---------------------------------------------------------------------------
// The read corpus.

function corpus(): { path: string; bytes: Buffer }[] {
  const ws = '/ws/alpha';
  const base = `server = "http://127.0.0.1:1"\n\n[workspace."${ws}"]\nprojects = ["alpha", "beta"]\n`;
  const texts: string[] = [
    '', '\n', '# only a comment\n', 'server = "http://x"', 'server = "http://x"\r\n', ' \tserver\t=\t"http://x"  # c\n',
    'server = \'http://x\'\n', 'server = "a#b" # c\n', "server = 'a\"b'\n", 'server = "a\\b"\n', 'server = "a"b"\n', 'server = "\n',
    'server = "x"\nserver = "y"\n', 'server = x\n', 'server =\n', '= "x"\n', 'server\n', 'url = "x"\n', 'api_key = k\n', 'api_key k\n',
    'claude_bin = "/c"\nuser_id = "u"\ndaemon_socket = "/s"\napi_key = "k"\n',
    '[workspace."/a"]\nprojects = ["p"]\n[workspace."/b"]\nprojects = ["p"]\n', '[workspace."/a"]\nprojects = ["p", "p"]\n',
    '[workspace."rel"]\nprojects = []\n', '[workspace."/a/"]\nprojects = []\n', '[workspace.""]\nprojects = []\n',
    '[workspace."~"]\nprojects = ["h"]\n', '[workspace."~/x"]\nprojects = ["h"]\n', '[workspace."~x"]\nprojects = ["h"]\n',
    "[workspace.'/a\\b']\nprojects = []\n", '[workspace."/a\\b"]\nprojects = []\n', '[workspace./a]\n', '[workspace."/a]\n',
    '[workspace]\n', '[ workspace . "/a" ]\nprojects = [ "p" , ]\n', '[workspace."/a"]\nprojects = ["p",,"q"]\n',
    '[workspace."/a"]\nprojects = [\n  "p", # one\n  "q"\n]\n', '[workspace."/a"]\nprojects = [\n', '[workspace."/a"]\nprojects = ["p"]\nprojects = ["q"]\n',
    '[workspace."/a"]\nprojects = []\nprojects = ["q"]\n', '[workspace."/a"]\nprojects = [""]\n', '[workspace."/a"]\nprojects = [" "]\n',
    '[workspace."/a"]\nprojects = { a = 1 }\n', 'projects = ["a"]\n', '[workspace."/a"]\nserver = "x"\n', '[other]\n', '[a.b]\n',
    '[daemon\n', '[]\n', '[daemon]\n[daemon]\n', base + '[daemon]\nmax_concurrent_jobs = 2\n',
    '[workspace."/a"]\nprojects = ["p"]\n[workspace."/a"]\nprojects = ["q"]\n',
    '[workspace."/a"]\nprojects = ["p" "q"]\n', '[workspace."/a"]\nprojects = "p"\n', '[workspace."/a"]\nprojects = [p]\n',
    '[workspace."/a"]\nprojects = ["p]"]\n', '[workspace."/a"]\nprojects = ["a,b", \'c,d\']\n',
  ];
  const daemonRows = [
    'step_timeout = "45m"', 'step_timeout = "1h30m10.5s"', 'step_timeout = "0s"', 'step_timeout = "-1m"', 'step_timeout = 45m', 'step_timeout = "soon"',
    'step_timeout = "9999999h"', 'step_timeout = "2562047h47m16.854775807s"', 'step_timeout = "1µs"', 'step_timeout = "1μs"', 'step_timeout = ".5h"',
    'stall_window = "-10m"', 'stall_window = "0"', 'ask_warm_window = "15m"', 'ask_warm_window = "0"', 'heartbeat_every = "60s"', 'heartbeat_every = "-1s"',
    'ask_auto_reply_enabled = true', 'ask_auto_reply_enabled = false', 'ask_auto_reply_enabled = True', 'ask_auto_reply_enabled = 1', 'ask_auto_reply_enabled = "true"',
    'ask_auto_reply_timeout = "30m"', 'ask_auto_reply_timeout = "0s"',
    'harness_root = "/h"', 'harness_root = "h"', 'operator_agent_dir = "~/.pi"', 'python = "/usr/bin/python3"', 'python = "python3"', 'python = /p',
    'container_engine = "docker"', 'container_engine = "podman"', 'container_engine = ""', 'container_engine = "Docker"', 'container_engine = docker',
    'max_concurrent_jobs = 6', 'max_concurrent_jobs = +6', 'max_concurrent_jobs = 06', 'max_concurrent_jobs = 0', 'max_concurrent_jobs = -1',
    'max_concurrent_jobs = 1_0', 'max_concurrent_jobs = 0x10', 'max_concurrent_jobs = 9223372036854775808', 'max_concurrent_jobs = "6"', 'max_concurrent_jobs = 6.0',
    'max_concurrent_tasks = 3', 'max_concurrent_bars = 2', 'cell_max_concurrent_jobs = 1',
    'bar_load_threshold = 12', 'bar_load_threshold = 7.5', 'bar_load_threshold = 1e1', 'bar_load_threshold = 0x1p3', 'bar_load_threshold = 1_0.5',
    'bar_load_threshold = 0', 'bar_load_threshold = -1', 'bar_load_threshold = inf', 'bar_load_threshold = NaN', 'bar_load_threshold = 1e400',
    'bar_load_threshold = 1e-400', 'bar_load_threshold = .5', 'bar_load_threshold = "1"',
    'command_path = "/usr/bin:/bin"', 'command_path = ""', 'command_path = "/usr/bin::/bin"', 'command_path = "bin"', 'command_path = "/a:"',
    'machine_id = "m-1"', 'machine_id = " "', 'machine_id = m',
    'agent_language = "en"', 'agent_language = "zh-CN"', 'agent_language = "fr"', 'agent_language = en',
    "transient_error_patterns = ['\\b402\\b', \"over quota\"]", 'transient_error_patterns = []', "transient_error_patterns = ['']",
    "transient_error_patterns = ['(']", "transient_error_patterns = ['(?=x)']", "transient_error_patterns = ['a{2,1}']", "transient_error_patterns = ['x**']",
    "transient_error_patterns = ['[z-a]']", "transient_error_patterns = ['\\\\1']", "transient_error_patterns = ['(?P<n>a)(?i)b']",
    "model_error_patterns = ['[[:alpha:]]+', '\\pL']", "model_error_patterns = 'x'", "model_error_patterns = [\"a\\b\"]",
    'slow_model_median_latency = "61s"', 'slow_model_p90_latency = "3m"', 'slow_model_p90_latency = "0"', 'slow_model_p90_latency = 3m',
    'max_concurrent_bars_per_repo = 1', 'server = "x"', 'silence_window = "5m"', 'step_timeout = "45m"\nstep_timeout = "1m"',
  ];
  for (const row of daemonRows) texts.push(base + '\n[daemon]\n' + row + '\n');
  const tableBodies = [
    '[summarize]\nmodels = ["pi:m-a", "claude:m-b"]\nlanguage = "  Chinese "\ninterval_sec = 120\n',
    '[summarize]\nmodels = ["pi:m-a"]\n', '[summarize]\nlanguage = "English"\n', '[summarize]\nmodels = []\n', '[summarize]\nmodels = ["m-a"]\n',
    '[summarize]\nmodels = ["pi:a", "pi:a"]\n', '[summarize]\nmodels = ["pi:a"]\nlanguage = "  "\n', '[summarize]\nmodels = ["pi:a"]\nlanguage = English\n',
    '[summarize]\nmodels = ["pi:a"]\ninterval_sec = 0\n', '[summarize]\nmodels = ["pi:a"]\ninterval_sec = 3601\n', '[summarize]\nmodels = ["pi:a"]\ninterval_sec = " 60"\n',
    '[summarize]\nmodels = ["pi:a"]\ninterval_sec =  10 \n', '[summarize]\nmodels = ["pi:a"]\nharness = "pi"\n', '[summarize]\nmodels = ["pi:a"]\nmodels = ["pi:b"]\n',
    '[summarize]\nmodels = ["pi:a"]\n[summarize]\nmodels = ["pi:b"]\n', '[summarize]\nmodels = ["pi:a"]\nserver = "x"\n',
    '[summarize]\nmodels = [" pi : x : high ", "claude:y:low", "pi:ollama/llama3:8b"]\n', '[summarize]\nmodels = ["claude:y:off"]\n',
    '[summarize]\nmodels = ["pi:x:high:low"]\n', '[summarize]\nmodels = ["gpt:x"]\n', '[summarize]\nmodels = ["pi:"]\n', '[summarize]\nmodels = ["pi::high"]\n',
    `[memory_policy."${ws}".default]\nrecord = ["a", "b"]\nskip = []\n\n[memory_policy."${ws}"."alpha"]\nrecord = ["c"]\n`,
    '[memory_policy."/ws/other".default]\nrecord = ["a"]\n', `[memory_policy."${ws}".gamma]\nrecord = ["a"]\n`, `[memory_policy."${ws}".default]\n`,
    `[memory_policy."${ws}".default]\nmodels = ["a"]\n`, `[memory_policy."${ws}".default]\nrecord = [" "]\n`, `[memory_policy."${ws}".default]\nrecord = [" a ", "a"]\n`,
    `[memory_policy."${ws}".default]\nrecord = [1]\n`, `[memory_policy."${ws}".default]\nrecord = ["a"]\n[memory_policy."${ws}".default]\nskip = ["a"]\n`,
    '[memory_policy.ws.default]\nrecord = ["a"]\n', `[memory_policy."${ws}"]\nrecord = ["a"]\n`, `[memory_policy."${ws}"."a".b]\n`, `[memory_policy."${ws}".a.b]\n`,
    `[memory_policy."${ws}".]\n`, `[memory_policy."${ws}" . default ]\nskip = ["x"]\n`, `[memory_policy."${ws}".default]\nrecord = ["a"]\n[memory_policy.'${ws}'.default]\nskip = ["a"]\n`,
    `[memory_policy."${ws}".default]\nserver = "x"\n`, `[memory_policy."${ws}".default]\nrecord = "a"\n`,
    '[step_tiers]\ndefault = ["pi:provider/model", "claude:alias"]\ncheap = [\'pi:small:low\']\n', '[step_tiers]\n', '[step_tiers]\nDefault = ["pi:x"]\n',
    '[step_tiers]\ndefault = ["gpt"]\n', '[step_tiers]\ndefault = []\n', '[step_tiers]\ndefault = ["pi:a", "pi:a"]\n', '[step_tiers]\ndefault = ["pi:a"]\ndefault = ["pi:b"]\n',
    '[step_tiers]\n[step_tiers]\n', '[step_tiers]\na-tier-name-of-forty-characters-exactly1 = ["pi:x"]\n', '[step_tiers]\nx = "pi:a"\n',
    '[model]\nsource = "shared-default"\n', '[model]\nsource = "/abs"\n', '[summarize]\nmodels = ["pi:a\\\\b"]\n', '[summarize]\nmodels = { a = 1 }\n',
  ];
  for (const b of tableBodies) texts.push(base + '\n' + b);
  const out: { path: string; bytes: Buffer }[] = [];
  for (const t of texts) out.push({ path: '/tmp/cli.toml', bytes: Buffer.from(t) });
  // the file role: the same texts as a named Cell's file (Host-only keys refused, [model] allowed)
  for (const t of [base + '\n[daemon]\nmax_concurrent_jobs = 2\n', base + '\n[daemon]\ncell_max_concurrent_jobs = 2\n', 'daemon_socket = "/s"\n',
    '[model]\nsource = "shared-default"\n', '[model]\nsource = "rel"\n', '[model]\nsrc = "x"\n', '[model]\nsource = "/a"\nsource = "/b"\n', '[model]\nsource = x\n',
    '[step_tiers]\ndefault = ["pi:x"]\n', base + '\n[daemon]\ntransient_error_patterns = ["x"]\n', '[daemon]\ncontainer_engine = "podman"\n']) {
    out.push({ path: '/tmp/cli-alpha.toml', bytes: Buffer.from(t) });
    out.push({ path: '/tmp/cli.toml', bytes: Buffer.from(t) });
    out.push({ path: '/tmp/other.toml', bytes: Buffer.from(t) });
  }
  out.push({ path: '/tmp/cli-Bad.toml', bytes: Buffer.from('server = "x"\n') });
  out.push({ path: '/tmp/cli-default.toml', bytes: Buffer.from('server = "x"\n') });
  // Go string semantics: Unicode spaces, a BOM, invalid UTF-8, non-ASCII %q
  for (const b of [
    Buffer.from('server = "http://x"\u0085\n'), Buffer.from(' server = "x"\n'), Buffer.from('﻿server = "x"\n'), Buffer.from(' server = "x"　\n'),
    Buffer.concat([Buffer.from('user_id = "a'), Buffer.from([0xff]), Buffer.from('b"\nzz\n')]),
    Buffer.concat([Buffer.from('user_id = "a'), Buffer.from([0xe2, 0x82]), Buffer.from('"\n')]),
    Buffer.concat([Buffer.from('x'), Buffer.from([0xfe, 0xc0, 0x80, 0xed, 0xa0, 0x80]), Buffer.from(' y\n')]),
    Buffer.from('user_id = "é"\nbad line é\n'), Buffer.from('server = "日本"\n[workspace."/日本"]\nprojects = ["プ"]\nx y\n'),
    Buffer.from('server = "\u0007\u007f­​"\nnope\u0001\n'), Buffer.from('é = "x"\n'), Buffer.from('[workspace."é]\n'), Buffer.from('[workspace.é]\n'),
    Buffer.from('server = é\n'), Buffer.from('server = "x"  # c\n'),
  ]) out.push({ path: '/tmp/cli.toml', bytes: b });
  // the Go tests' checked-in cli.toml fixture (@ROOT@ standing in for a temp dir)
  out.push({ path: '/tmp/cli.toml', bytes: Buffer.from(readFileSync(join(repoRoot, 'internal', 'polyforge', 'cli', 'testdata', 'w286', 'cli.toml'), 'utf8').split('@ROOT@').join('/tmp/w286')) });
  return out;
}

test('read: Go and TS parse the same corpus to the same result', { skip: !goBin && 'go is not on PATH' }, () => {
  const items = corpus();
  const goAns = goRun(items.map((it) => ({ op: 'parse', path: it.path, b64: it.bytes.toString('base64') })));
  let failures = 0;
  const ok = items.filter((_, i) => goAns[i]!.ok === true).length;
  items.forEach((it, i) => {
    const ts = tsAnswer(() => ({ ok: true, config: dumpConfig(parseConfigText(it.path, decodeGoString(it.bytes))) }));
    try {
      assert.deepEqual(ts, goAns[i]);
    } catch (err) {
      failures++;
      if (failures <= 8) console.log(`case ${i} ${it.path} ${JSON.stringify(it.bytes.toString('latin1'))}\n  go: ${JSON.stringify(goAns[i])}\n  ts: ${JSON.stringify(ts)}`);
    }
  });
  console.log(`read corpus: ${items.length} cases (${ok} accepted, ${items.length - ok} refused), ${failures} differ`);
  assert.equal(failures, 0);
});

// ---------------------------------------------------------------------------
// Writes: Go's `pf config set|unset` vs the TS editor, step by step.

interface Step { op: 'set' | 'unset'; key: string; value?: string; workspace?: string; apiKey?: string }

function pfArgs(path: string, s: Step): { args: string[]; stdin: string } {
  const args = ['--config', path, 'config', s.op, s.key];
  if (s.value !== undefined) args.push(s.value);
  if (s.workspace !== undefined) args.push('--workspace', s.workspace);
  return { args, stdin: s.apiKey ?? '' };
}

test('write: Go `pf config set|unset` and the TS editor write the same bytes; each reads the other\'s file', { skip: !goBin && 'go is not on PATH' }, async () => {
  const wsA = tempDir('b2-wsa-');
  const wsB = tempDir('b2-wsb-');
  const wsLink = join(tempDir('b2-wsl-'), 'link');
  symlinkSync(wsA, wsLink);
  const bases: Record<string, string> = {
    empty: '',
    fresh: 'server = "http://hub:1"\n',
    commented: `# operator notes\n\nserver = "http://hub:1" # trailing\n# keep\nuser_id = "u"\n\n[workspace."${wsA}"]\nprojects = ["alpha"]   # mine\n\n[daemon]\n# knobs\nstep_timeout = "45m"\n\n\n[summarize]\nmodels = [\n  "pi:m-a",\n  "claude:m-b", # c\n]\n# summarize comment\n`,
    crlf: `server = "http://hub:1"\r\n[daemon]\r\nmax_concurrent_jobs = 2\r\n`,
    nonl: `server = "http://hub:1"\n[workspace."${wsA}"]\nprojects = ["alpha"]`,
    invalid: 'server = "http://hub:1"\nuser_id = "a\udcffb"\n# \udcfe comment\n',
  };
  const steps: Step[] = [
    { op: 'set', key: 'server', value: 'http://new:2' },
    { op: 'set', key: 'user_id', value: 'usr "q" \\ é ' },
    { op: 'set', key: 'claude_bin', value: '/opt/claude' },
    { op: 'set', key: 'api_key', apiKey: 'k_secret\n' },
    { op: 'set', key: '[daemon] step_timeout', value: '1h' },
    { op: 'set', key: 'max_concurrent_jobs', value: ' 6 ' },
    { op: 'set', key: 'bar_load_threshold', value: '7.5' },
    { op: 'set', key: 'ask_auto_reply_enabled', value: 'false' },
    { op: 'set', key: 'transient_error_patterns', value: '["\\\\b402\\\\b", "over quota", "tab\\there"]' },
    { op: 'set', key: 'model_error_patterns', value: '[]' },
    { op: 'set', key: 'agent_language', value: 'zh-CN' },
    { op: 'set', key: `[workspace."${wsA}"]`, value: 'projects=alpha, beta' },
    { op: 'set', key: `[workspace."${wsB}"]`, value: 'projects=gamma' },
    { op: 'set', key: 'memory_policy.default.record', value: '["note, with comma", "两个"]', workspace: wsA },
    { op: 'set', key: 'memory_policy.alpha.skip', value: '[]', workspace: wsA },
    { op: 'set', key: 'memory_policy.default.skip', value: '["x"]', workspace: wsA },
    { op: 'set', key: 'summarize.models', value: 'pi:a, claude:b' },
    { op: 'set', key: 'summarize.language', value: ' English ' },
    { op: 'set', key: 'summarize.interval_sec', value: '30' },
    { op: 'set', key: 'step_tiers.default', value: ' ["pi:prov/main", " claude : sonnet : high "]' },
    { op: 'set', key: 'step_tiers.cheap', value: '["pi:flash:low"]' },
    { op: 'set', key: 'step_timeout', value: 'soon' },
    { op: 'set', key: 'max_concurrent_jobs', value: '0' },
    { op: 'set', key: 'step_tiers.default', value: '["gpt"]' },
    { op: 'set', key: `[workspace."${wsLink}"]`, value: 'projects=alpha' },
    { op: 'unset', key: 'memory_policy.alpha.skip', workspace: wsA },
    { op: 'unset', key: 'summarize.language' },
    { op: 'unset', key: 'summarize.models' },
    { op: 'unset', key: 'step_tiers.default' },
    { op: 'unset', key: '[daemon] step_timeout' },
    { op: 'unset', key: 'transient_error_patterns' },
    { op: 'unset', key: `[workspace."${wsB}"]` },
    { op: 'unset', key: 'user_id' },
    { op: 'unset', key: 'absent_key' },
    { op: 'set', key: 'operator_agent_dir', value: '/nonexistent/agent' },
    { op: 'unset', key: 'step_tiers.cheap' },
    { op: 'unset', key: 'summarize.interval_sec' },
    { op: 'unset', key: 'memory_policy.default.record', workspace: wsA },
    { op: 'unset', key: 'memory_policy.default.skip', workspace: wsA },
    { op: 'unset', key: `[workspace."${wsA}"]` },
  ];
  let compared = 0;
  let refusals = 0;
  for (const [name, text] of Object.entries(bases)) {
    const dir = tempDir(`b2-w-${name}-`);
    const goPath = join(dir, 'go', 'cli.toml');
    const tsPath = join(dir, 'ts', 'cli.toml');
    mkdirSync(join(dir, 'go'));
    mkdirSync(join(dir, 'ts'));
    if (name !== 'empty') {
      writeFileSync(goPath, encodeGoString(text), { mode: 0o600 });
      writeFileSync(tsPath, encodeGoString(text), { mode: 0o600 });
    }
    for (const s of steps) {
      const { args, stdin } = pfArgs(goPath, s);
      const [go] = goRun([{ op: 'pf', args, stdin, env: { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET } }]);
      let tsErr: Error | null = null;
      try {
        const wsKey = s.key.startsWith('[workspace."') ? s.key.slice('[workspace."'.length, -2) : undefined;
        await editConfigFile(tsPath, (t) => editConfigText(t, { ...s, apiKey: s.apiKey === undefined ? undefined : s.apiKey.replace(/[\r\n]+$/, '') }), { workspaceKey: wsKey });
      } catch (err) {
        tsErr = new Error((err as Error).message.split(tsPath).join(goPath));
      }
      const label = `${name}: ${s.op} ${s.key}`;
      const goStderr = JSON.parse(String(go!.stderr)) as string;
      if (tsErr === null) {
        assert.equal(go!.code, 0, `${label}: TS wrote, Go refused: ${goStderr}`);
      } else {
        refusals++;
        assert.notEqual(go!.code, 0, `${label}: TS refused (${tsErr.message}), Go wrote`);
        assert.ok(goStderr.includes(tsErr.message.split('\n')[0]!), `${label}: Go's refusal ${JSON.stringify(goStderr)} lacks TS's ${JSON.stringify(tsErr.message)}`);
      }
      let goBytes: Buffer;
      let tsBytes: Buffer;
      try { goBytes = readFileSync(goPath); } catch { goBytes = Buffer.from('<absent>'); }
      try { tsBytes = readFileSync(tsPath); } catch { tsBytes = Buffer.from('<absent>'); }
      assert.equal(tsBytes.toString('latin1'), goBytes.toString('latin1'), `${label}: written bytes differ`);
      compared++;
    }
    // cross-read the final files: Go reads TS's, TS reads Go's
    const [goReadsTs] = goRun([{ op: 'load', path: tsPath }]);
    const tsReadsGo = tsAnswer(() => ({ ok: true, config: dumpConfig(loadFileConfig(goPath)) }));
    assert.deepEqual(tsReadsGo, goReadsTs, `${name}: cross-read`);
  }
  console.log(`write sequences: ${Object.keys(bases).length} bases × ${steps.length} steps = ${compared} byte comparisons (${refusals} refusals agreed)`);
});

test('write: `pf cell add` and `pf init`\'s memory_policy block are byte-identical to the TS renderers', { skip: !goBin && 'go is not on PATH' }, async () => {
  const cfgDir = join(env.XDG_CONFIG_HOME, 'polyforge');
  mkdirSync(cfgDir, { recursive: true });
  const ws = tempDir('b2-cellws-');
  writeFileSync(join(cfgDir, 'cli.toml'), 'server = "http://hub-d:1"\napi_key = "kd"\n', { mode: 0o600 });
  const cases = [
    { profile: 'alpha', server: 'http://hub-a:1', key: ' k_a \n', model: '', ws: '', projects: '' },
    { profile: 'beta', server: 'https://Hub-B.example/x', key: 'k_b', model: 'shared-default', ws, projects: 'p1, ,p2' },
    { profile: 'gamma', server: 'http://hub-g:1', key: 'k_g', model: '/abs/agent', ws: '', projects: '' },
    { profile: 'delta', server: 'http://hub-q:1', key: 'k "q"', model: '', ws: '', projects: '' },
    { profile: 'eps', server: 'http://hub-e:1', key: 'k_e', model: 'relative', ws: '', projects: '' },
  ];
  for (const c of cases) {
    const args = ['cell', 'add', c.profile, '--server', c.server];
    if (c.model !== '') args.push('--model-source', c.model);
    if (c.ws !== '') args.push('--workspace', c.ws, '--projects', c.projects);
    const [go] = goRun([{ op: 'pf', args, stdin: c.key, env: { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET } }]);
    const path = join(cfgDir, `cli-${c.profile}.toml`);
    const want = renderCellFile({ server: c.server, apiKey: c.key.replace(/[\r\n]+$/, ''), modelSource: c.model, workspace: c.ws, projects: c.projects });
    let refusal = '';
    try {
      parseConfigText(path, want);
    } catch (err) {
      refusal = (err as Error).message;
    }
    const goStderr = JSON.parse(String(go!.stderr)) as string;
    if (refusal !== '') {
      // the rendered file does not load: Go refuses before writing, with the same text
      assert.notEqual(go!.code, 0, `cell add ${c.profile}: TS refuses (${refusal}), Go wrote`);
      assert.ok(goStderr.includes('cell add: ' + refusal), `cell add ${c.profile}: ${goStderr} lacks ${refusal}`);
      continue;
    }
    assert.equal(go!.code, 0, `cell add ${c.profile}: ${goStderr}`);
    assert.equal(readFileSync(path, 'utf8'), want, c.profile);
  }
  // pf init <ws> writes the default memory_policy block into the Cell files mapping ws
  const initWS = tempDir('b2-initws-');
  const host = `# operator\nserver = "http://hub-d:1"\napi_key = "kd"\n\n[workspace."${initWS}"]\nprojects = ["alpha"]\n`;
  writeFileSync(join(cfgDir, 'cli.toml'), host, { mode: 0o600 });
  const tsCopy = join(tempDir('b2-initts-'), 'cli.toml');
  copyFileSync(join(cfgDir, 'cli.toml'), tsCopy);
  const [go] = goRun([{ op: 'pf', args: ['init', initWS], stdin: '', env: { PF_DAEMON_SOCKET: env.PF_DAEMON_SOCKET } }]);
  assert.equal(go!.code, 0, `pf init: ${JSON.parse(String(go!.stderr))}`);
  assert.equal(await initMemoryPolicy(tsCopy, initWS), 'inserted');
  assert.equal(readFileSync(tsCopy, 'latin1'), readFileSync(join(cfgDir, 'cli.toml'), 'latin1'), 'pf init block');
  // the Host set built from these files reads the same on both sides
  const [goSet] = goRun([{ op: 'hostset', path: join(cfgDir, 'cli.toml') }]);
  const tsSet = tsAnswer(() => {
    const set = HostSet.load(join(cfgDir, 'cli.toml'));
    return {
      ok: true, host: dumpConfig(set.host),
      cells: set.cells.map((c) => (c.invalid === '' ? { profile: q(c.profile), path: q(c.path), invalid: q(''), config: dumpConfig(c.cfg!) } : { profile: q(c.profile), path: q(c.path), invalid: q(c.invalid) })),
      index: set.diskIndex().map((e) => ({ profile: q(e.profile), workspace: q(e.workspace), projects: qs(e.projects) })),
    };
  });
  assert.deepEqual(tsSet, goSet);
});

test('host sets: named Cells isolated, conflicts and symlinked workspaces judged alike', { skip: !goBin && 'go is not on PATH' }, () => {
  const dir = tempDir('b2-hs-');
  const shared = tempDir('b2-hs-shared-');
  mkdirSync(join(shared, 'sub'));
  const link = join(tempDir('b2-hs-l-'), 'alias');
  symlinkSync(shared, link);
  const files: Record<string, string> = {
    'cli.toml': `server = "http://hub-d:1"\napi_key = "kd"\ndaemon_socket = "/tmp/x.sock"\n\n[workspace."${shared}"]\nprojects = ["d1"]\n\n[daemon]\nmax_concurrent_jobs = 3\ntransient_error_patterns = ['\\b5\\d\\d\\b']\n\n[step_tiers]\ndefault = ["pi:a"]\n`,
    'cli-alpha.toml': 'server = "http://hub-a:1"\napi_key = "ka"\n\n[daemon]\ncell_max_concurrent_jobs = 1\n\n[model]\nsource = "shared-default"\n',
    'cli-hostkey.toml': 'server = "http://hub-h:1"\napi_key = "kh"\n\n[daemon]\nmax_concurrent_jobs = 9\n',
    'cli-nokey.toml': 'server = "http://hub-n:1"\n',
    'cli-noserver.toml': 'api_key = "k"\n',
    'cli-badserver.toml': 'server = "ftp://x"\napi_key = "k"\n',
    'cli-same.toml': 'server = "http://HUB-D:1/"\napi_key = "ks"\n',
    'cli-default.toml': 'server = "http://hub-x:1"\napi_key = "kx"\n',
    'cli-Bad.toml': 'server = "http://hub-y:1"\napi_key = "ky"\n',
    'cli-broken.toml': 'server = \n',
    'cli-aliasws.toml': `server = "http://hub-l:1"\napi_key = "kl"\n\n[workspace."${link}"]\nprojects = ["d1"]\n`,
    'cli-disjoint.toml': `server = "http://hub-j:1"\napi_key = "kj"\n\n[workspace."${link}"]\nprojects = ["j1"]\n`,
    'cli-nested.toml': `server = "http://hub-n2:1"\napi_key = "kn"\n\n[workspace."${join(shared, 'sub')}"]\nprojects = ["n1"]\n`,
    'cli-missingws.toml': `server = "http://hub-m:1"\napi_key = "km"\n\n[workspace."${join(shared, 'nope')}"]\nprojects = ["m1"]\n`,
    'cli-twin1.toml': 'server = "http://twin:1"\napi_key = "k1"\n',
    'cli-twin2.toml': 'server = "http://TWIN:1/x"\napi_key = "k2"\n',
  };
  for (const [n, body] of Object.entries(files)) writeFileSync(join(dir, n), body, { mode: 0o600 });
  mkdirSync(join(dir, 'cli-dir.toml'));
  const [goSet] = goRun([{ op: 'hostset', path: join(dir, 'cli.toml') }]);
  const set = HostSet.load(join(dir, 'cli.toml'));
  const tsSet = {
    ok: true, host: dumpConfig(set.host),
    cells: set.cells.map((c) => (c.invalid === '' ? { profile: q(c.profile), path: q(c.path), invalid: q(''), config: dumpConfig(c.cfg!) } : { profile: q(c.profile), path: q(c.path), invalid: q(c.invalid) })),
    index: set.diskIndex().map((e) => ({ profile: q(e.profile), workspace: q(e.workspace), projects: qs(e.projects) })),
  };
  assert.deepEqual(tsSet, goSet);
  const [goDisc] = goRun([{ op: 'discover', path: dir }]);
  assert.deepEqual({ ok: true, files: discover(dir).map((f) => ({ profile: q(f.profile), path: q(f.path), name_err: q(f.nameErr) })) }, goDisc);
  // validation of every file
  const names = Object.keys(files);
  const goVal = goRun(names.map((n) => ({ op: 'validate', path: join(dir, n) })));
  names.forEach((n, i) => {
    const ts = tsAnswer(() => {
      validateConfigForDaemon(loadFileConfig(join(dir, n)));
      return { ok: true };
    });
    assert.deepEqual(ts, goVal[i], n);
  });
});

test('cellcfg and mapping: normalize, match, conflicts and Build agree', { skip: !goBin && 'go is not on PATH' }, () => {
  const servers = ['http://Hub.example:8420/', 'http://hub.example', 'https://hub.example/api/v1', '', ' ', 'hub.example', 'ftp://x', 'http://', 'http://:80',
    'HTTP://X', 'http://[::1]:80/', 'http://[fe80::1%25en0]:1', 'http://u:p@h:9', 'http://h:abc', 'http://h:', 'http://h:99999', 'localhost:8420', 'http://h/%zz',
    'http://h%41:1', 'http://ÉX', '\thttp://x\n', 'http://x y', 'mailto:a@b', '//h:1', 'http:///p', 'https://h:443', 'http://İ.com'];
  const goN = goRun(servers.map((raw) => ({ op: 'normalize_server', raw })));
  servers.forEach((raw, i) => assert.deepEqual(tsAnswer(() => ({ ok: true, value: q(normalizeServer(raw)) })), goN[i], JSON.stringify(raw)));

  const a = tempDir('b2-ma-');
  const b = tempDir('b2-mb-');
  mkdirSync(join(a, 'deep', 'er'), { recursive: true });
  const link = join(tempDir('b2-ml-'), 'l');
  symlinkSync(a, link);
  const index = [
    { profile: 'beta', workspace: a, projects: ['b1'] },
    { profile: 'alpha', workspace: link, projects: ['a1', 'a2'] },
    { profile: 'alpha', workspace: b, projects: ['a3'] },
    { profile: 'default', workspace: join(a, 'deep'), projects: ['d'] },
  ];
  const queries: [string, string][] = [[a, ''], [a, 'a2'], [a, 'b1'], [a, 'a3'], [a, 'ghost'], [join(a, 'deep', 'er'), ''], [join(a, 'deep'), 'd'],
    [b, ''], [tempDir('b2-mx-'), ''], ['', ''], [join(link, 'deep'), 'a1'], [join(a, '..'), '']];
  const goM = goRun(queries.map(([cwd, project]) => ({ op: 'match_cwd', index, cwd, project })));
  queries.forEach(([cwd, project], i) => {
    assert.deepEqual(tsAnswer(() => {
      const p = matchCwd(index, cwd, project);
      return { ok: true, matched: p !== null, profile: q(p ?? '') };
    }), goM[i], `${cwd} ${project}`);
  });

  const parties = [
    { profile: 'x', server: 'http://S:1/', workspaces: [{ path: a, projects: ['p', 'q'] }] },
    { profile: 'y', server: 'http://s:1', workspaces: [{ path: link, projects: ['q'] }] },
    { profile: 'z', server: 'http://z:1', workspaces: [{ path: join(a, 'deep'), projects: ['r'] }, { path: b, projects: [] }] },
    { profile: 'w', server: 'bad', workspaces: [{ path: b, projects: ['w'] }] },
    { profile: 'v', server: '', workspaces: [] },
  ];
  const def = { profile: 'default', server: 'http://d:1', workspaces: [{ path: b, projects: ['w', 'q'] }] };
  const [goC] = goRun([{ op: 'conflicts', def, named: parties }]);
  const tsC = conflicts(def, parties);
  assert.deepEqual({ ok: true, invalid: Object.fromEntries([...tsC].map(([k, v]) => [q(k), q(v)])) }, goC);
  const [goC2] = goRun([{ op: 'conflicts', named: [...parties].reverse() }]);
  assert.deepEqual({ ok: true, invalid: Object.fromEntries([...conflicts(null, [...parties].reverse())].map(([k, v]) => [q(k), q(v)])) }, goC2);

  const builds: { entries: { workspace: string; projects: string[] }[]; cwd: string }[] = [
    { entries: [{ workspace: '~/ws', projects: ['p1'] }, { workspace: a, projects: ['p2', 'p3'] }], cwd: join(a, 'x') },
    { entries: [{ workspace: '~', projects: [] }], cwd: env.HOME },
    { entries: [{ workspace: 'rel', projects: [] }], cwd: '' },
    { entries: [{ workspace: '/a/', projects: [] }], cwd: '' },
    { entries: [{ workspace: '', projects: [] }], cwd: '' },
    { entries: [{ workspace: '/a', projects: ['p', 'p'] }], cwd: '' },
    { entries: [{ workspace: '/a', projects: ['p'] }, { workspace: '/b', projects: ['p'] }], cwd: '' },
    { entries: [{ workspace: '/a', projects: [' '] }], cwd: '' },
    { entries: [{ workspace: '/a', projects: ['x'] }, { workspace: '/a/b', projects: ['y'] }], cwd: '/a/b/../b/c' },
    { entries: [{ workspace: '~//x/../y', projects: [] }], cwd: '' },
  ];
  const goB = goRun(builds.map((x) => ({ op: 'mapping', entries: x.entries.map((e) => ({ Workspace: e.workspace, Projects: e.projects })), cwd: x.cwd })));
  builds.forEach((x, i) => assert.deepEqual(tsAnswer(() => {
    const p = Plan.build(x.entries);
    return { ok: true, mapping: dumpPlan(p), projects: qs(p.projects()), match: q(p.matchWorkspace(x.cwd)) };
  }), goB[i], JSON.stringify(x)));

  // effective memory policy merges
  const ws = tempDir('b2-mp-');
  const path = join(tempDir('b2-mpc-'), 'cli.toml');
  writeFileSync(path, `[workspace."${ws}"]\nprojects = ["alpha", "beta"]\n\n[memory_policy."${ws}".default]\nrecord = ["a", "b"]\nskip = []\n\n[memory_policy."${ws}".alpha]\nrecord = ["b", "c"]\nskip = ["s"]\n`);
  for (const project of ['alpha', 'beta', 'default', 'ghost']) {
    const [goP] = goRun([{ op: 'memory_policy_for', path, cwd: ws, project }]);
    const eff = memoryPolicyFor(loadFileConfig(path).memoryPolicy?.get(ws) ?? null, project);
    assert.deepEqual({ ok: true, record: qs(eff.record), skip: qs(eff.skip) }, goP, project);
  }
});

// ---------------------------------------------------------------------------
// `.polyforge.yaml`: workspace.LoadBytes vs the TS loader over one corpus.

function dumpWS(c: WorkspaceConfig | null): unknown {
  if (c === null) return null;
  const lists = (m: Map<string, Map<string, string[]>> | null) =>
    m === null ? null : Object.fromEntries([...m].map(([p, ks]) => [q(p), Object.fromEntries([...ks].map(([k, l]) => [q(k), qs(l)]))]));
  const leaves = <T>(m: Map<string, Map<string, T>> | null, f: (v: T) => unknown) =>
    m === null ? null : Object.fromEntries([...m].map(([p, ks]) => [q(p), Object.fromEntries([...ks].map(([k, v]) => [q(k), f(v)]))]));
  return {
    models: lists(c.models), skip: leaves(c.skip, (v) => v), by: leaves(c.by, (v) => q(v)),
    params: leaves(c.params, (vals) => Object.fromEntries([...vals].map(([n, v]) => [q(n), q(v)]))),
    tiers: lists(c.tiers), project_keys: qs(projectKeys(c)),
  };
}

function yamlCorpus(): Buffer[] {
  const texts = [
    '', '\n\n   \n', '# c\n', '---\n', 'steps:\n', '~\n', 'null\n', '[]\n', '42\n', '"x"\n', '{}\n', 'steps: {}\n', 'tiers: {}\n', 'tiers:\n',
    'steps:\n  e2e:\n    default: { models: [pi:a, pi:b] }\n    code: { models: [pi:c] }\n    review: { models: [] }\n  other:\n    spec: { models: [pi:d] }\n',
    'steps:\n  e2e:\n    code: [\n', 'projects:\n  e2e:\n    repos: []\n', 'summarize: { models: [pi:a] }\n', 'memory_policy:\n', 'summarize: [\n',
    'steps:\n  e2e:\n    fix: { models: [pi:a] }\nmemory_policy:\n  default: { record: [a] }\n', '# notes\nsummarize:\n  models: [pi:a]\n\nmemory_policy:\n  e2e: { record: [a] }\n',
    '"summarize": x\nsteps: {}\nmemory_policy: ~\n', 'tiers: {}\n\n\nsummarize: &s { a: 1 }\n',
    'steps:\n  e2e:\n    default: { models: [""] }\n', 'steps:\n  e2e:\n    code: { models: [pi:a, "  "] }\n', 'steps:\n  e2e:\n', 'steps:\n  e2e:\n    code:\n',
    'steps: 42\n', 'steps: [a]\n', 'steps:\n  e2e: [a]\n', 'steps:\n  e2e:\n    code: a\n', 'steps:\n  e2e:\n    code: { models: [[pi:a]] }\n',
    'steps:\n  e2e:\n    code: { models: [pi:a, ~] }\n', 'steps:\n  e2e:\n    code: { models: [pi:a, 42] }\n', 'steps:\n  e2e:\n    code: { models: [pi:a, " pi:a "] }\n',
    'steps:\n  e2e:\n    code: { models: a }\n', 'steps:\n  e2e:\n    code: { models: [pi:a] }\n  e2e:\n    code: { models: [pi:b] }\n',
    'steps:\n  e2e:\n    code: { models: [pi:a] }\nsteps:\n  x:\n    code: { models: [pi:b] }\n', 'models:\n  e2e:\n    default: [a]\n',
    'steps:\n  e2e:\n    fix: { models: [pi:a], modles: [b] }\n', 'steps:\n  e2e:\n    fix: { harness: pi }\n', 'steps:\n  e2e:\n    fix: { models: [codex:gpt-6] }\n',
    'steps:\n  e2e:\n    fix: { models: ["claude:"] }\n', 'steps:\n  e2e:\n    fix: { models: ["pi:x:high:low"] }\n', 'steps:\n  e2e:\n    fix: { models: ["claude:x:off"] }\n',
    'steps:\n  e2e:\n    fix: {}\n', 'base: &b {}\n<<: *b\nsteps:\n  e2e:\n    fix: { models: [pi:a] }\n', 'steps:\n  base: &p\n    fix: { models: [pi:a] }\n  e2e:\n    <<: *p\n',
    'steps:\n  e2e:\n    fix: { <<: { models: [pi:a] } }\n', 'steps:\n  e2e:\n    fix: { models: [pi:a] }\n---\nsteps: {}\n', 'steps:\n  ~:\n    fix: { models: [pi:a] }\n',
    'steps:\n  e2e:\n    null: { models: [pi:a] }\n', 'steps:\n  e2e:\n    fix: { models: [&m pi:a, *m] }\n', 'steps:\n  e2e:\n    fix: { models: [!!binary aGk=] }\n',
    'steps:\n  e2e:\n    code: { models: &c [pi:a, pi:b] }\n    fix: { models: *c }\n', 'steps:\n  [a]: x\n', 'steps:\n  ? [a]\n  : x\n',
    'steps:\n  p:\n    merge: { by: human }\n    fix: { skip: true }\n', 'steps:\n  p: { merge: { by: human } }\n', 'steps:\n  p:\n    merge: { skip: true, by: human }\n',
    'steps:\n  p:\n    merge: { by: lane }\n', 'steps:\n  p:\n    merge: { by: true }\n', 'steps:\n  p:\n    merge: { by: "" }\n', 'steps:\n  p:\n    default: { by: human }\n',
    'steps:\n  p:\n    task: { skip: true }\n', 'steps:\n  p:\n    task: { params: { a: "1" } }\n', 'steps:\n  p:\n    fix: { skip: yes }\n', 'steps:\n  p:\n    fix: { skip: "true" }\n',
    'steps:\n  p:\n    fix: { skip: True }\n', 'steps:\n  p:\n    fix: { skip: false }\n', 'steps:\n  p:\n    fix: { by: !!str human }\n',
    'steps:\n  p:\n    fix: { params: { max_rounds: "3", note: "a b" } }\n', 'steps:\n  p:\n    fix: { params: {} }\n', 'steps:\n  p:\n    fix: { params: [a] }\n',
    'steps:\n  p:\n    fix: { params: { Bad: "1" } }\n', 'steps:\n  p:\n    fix: { params: { a: 1 } }\n', 'steps:\n  p:\n    fix: { params: { a: "x\\ny" } }\n',
    `steps:\n  p:\n    fix: { params: { a: "${'x'.repeat(5000)}" } }\n`, 'steps:\n  p:\n    fix: { attrs: {} }\n', 'integrate:\n  p:\n    auto: false\n', 'integrate: [p]\n',
    'tiers:\n  p:\n    cheap: { models: [pi:c] }\n', 'tiers:\n  p:\n', 'tiers:\n  p: {}\n', 'tiers:\n  p: [a]\n', 'tiers:\n  p:\n    cheap: [a]\n', 'tiers:\n  p:\n    cheap: { model: [a] }\n',
    'tiers:\n  p:\n    cheap: {}\n', 'tiers:\n  p:\n    cheap: { models: [] }\n', 'tiers: [a]\n', 'tiers:\n  p:\n    cheap: { models: [pi:a, pi:a] }\n',
    'steps:\n  e2e:\n    review: { models: [claude:claude-opus-5-5, " pi : example-gateway/model-a", "pi:ollama/llama3:8b"] }\n',
    'steps:\n\te2e:\n', 'steps:\n  "e2e": { "fix": { "models": ["pi:a"] } }\n', "steps:\n  'p q':\n    fix: { models: ['pi:a'] }\n", 'steps:\r\n  p:\r\n    fix: { models: [pi:a] }\r\n',
    '{steps: {}}\nfoo:\n  default:\n    skip: [a]\n', 'steps:\n...\nfoo: {}\n', 'a: 1\n---\nb: 2\n', '%YAML 1.2\n---\nsteps:\n', '&a steps: x\n', '!!map {steps: {}}\n',
    'steps:\n  p:\n    fix: { models: [pi:日本] }\n  日本:\n    fix: { models: [pi:a] }\n', 'steps:\n  p:\n    fix: { models: ["pi:\\u00e9"] }\n',
  ];
  return [...texts.map((t) => Buffer.from(t)), Buffer.from([0x73, 0x74, 0x65, 0x70, 0x73, 0x3a, 0x20, 0xff, 0x0a]), Buffer.from('﻿steps:\n')];
}

/** Go workspace.MigrateHint as the legacy refusal appends it (legacy.go:29, :107); TS drops it (C8-3). */
const MigrateHintSuffix = ' — run `pf config migrate` (it moves the values into cli.toml and deletes the section)';

test('`.polyforge.yaml`: Go\'s workspace loader and the TS loader read one corpus alike', { skip: !goBin && 'go is not on PATH' }, () => {
  const items = yamlCorpus();
  const path = '/w/.polyforge.yaml';
  const goAns = goRun(items.map((b) => ({ op: 'wsyaml', path, b64: b.toString('base64') })));
  let failures = 0;
  let cut = 0;
  items.forEach((b, i) => {
    const ts = tsAnswer(() => ({ ok: true, config: dumpWS(loadWorkspaceYAMLBytes(b, path)) }));
    if (ts.ok === false) {
      ts.types = [];
      try {
        loadWorkspaceYAMLBytes(b, path);
      } catch (err) {
        if (err instanceof WorkspaceError) {
          ts.path = q(err.path);
          ts.reason = q(err.reason);
        }
      }
    }
    const goReason = String(goAns[i]!.reason ?? '');
    if (goReason.endsWith(MigrateHintSuffix + '"')) {
      // dev.29 cut D6 (`pf config migrate` deleted; allowed difference C8-3): the same refusal — each retired
      // section's key and line — without Go's pointer to the deleted verb
      cut++;
      const cutHint = (v: unknown) => String(v).replace(MigrateHintSuffix + '"', '"');
      assert.deepEqual(ts, { ...goAns[i], error: cutHint(goAns[i]!.error), reason: cutHint(goReason) });
      return;
    }
    try {
      assert.deepEqual(ts, goAns[i]);
    } catch {
      failures++;
      if (failures <= 8) console.log(`yaml case ${i} ${JSON.stringify(b.toString('latin1'))}\n  go: ${JSON.stringify(goAns[i])}\n  ts: ${JSON.stringify(ts)}`);
    }
  });
  console.log(`yaml corpus: ${items.length} cases, ${failures} differ, ${cut} are the cut-D6 legacy-section refusals`);
  assert.equal(failures, 0);
});
