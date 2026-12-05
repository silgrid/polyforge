// Go internal/polyforge/cli parse-level tests replayed on the TS port:
// config_test.go, config_tables_test.go, config_validate_test.go,
// autoanswer_config_test.go, w74_max_tasks_key_test.go,
// w159_container_engine_test.go (parse half), w473_python_test.go
// (TestDaemonPythonKey), w51_error_patterns_config_test.go (parse half),
// w85b_catalog_config_test.go (TestW85bCatalogParseAndHostOnly).

import { clearEnv, errorOf, tempDir, writeTempConfig } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AmbiguityError, DaemonKeyError, DuplicateError, HostSet, Plan, TableKeyError, UnknownKeyError, asError, dataDir,
  defaultConfigPath, defaultServer, loadCellFile, loadConfig, memoryPolicyFor, parseConfigText, parseDaemonTable,
  resolveContainerEngine, summarizeLane, validateConfigForDaemon, zeroDaemonSettings, DefaultSummarizeIntervalSec,
  DefaultSummarizeLanguage, type Config,
} from '../src/config/index.ts';
import { formatDuration } from '../src/config/go/duration.ts';

const MIN = 60_000_000_000n;
const SEC = 1_000_000_000n;

test('TestConfigPriorityMatrix', () => {
  clearEnv();
  let cfg = loadConfig(join(tempDir(), 'missing.toml'));
  assert.equal(cfg.server, defaultServer);
  assert.equal(cfg.daemonSocket, join(dataDir(process.env.HOME!), 'daemon.sock'));
  assert.ok(cfg.mapping.isEmpty());
  const ws = tempDir();
  const path = writeTempConfig(`
# pf CLI configuration (flat TOML subset + [workspace] sections)
server = "http://aihub.internal:8420"
api_key = "k_toml"
daemon_socket = "/tmp/pfd.sock"  # trailing comment
user_id = "usr_toml"

[workspace."${ws}"]
projects = ["polyforge", "acme-ops"]
`);
  cfg = loadConfig(path);
  assert.deepEqual([cfg.server, cfg.apiKey, cfg.daemonSocket, cfg.userID], ['http://aihub.internal:8420', 'k_toml', '/tmp/pfd.sock', 'usr_toml']);
  assert.deepEqual(cfg.mapping.projects(), ['polyforge', 'acme-ops']);
  process.env.PF_SERVER = 'http://env:8420';
  process.env.PF_API_KEY = 'k_env';
  cfg = loadConfig(path);
  assert.deepEqual([cfg.server, cfg.apiKey, cfg.daemonSocket], ['http://aihub.internal:8420', 'k_toml', '/tmp/pfd.sock']);
  process.env.PF_DAEMON_SOCKET = '/env.sock';
  process.env.PF_USER_ID = 'usr_env';
  cfg = loadConfig(path);
  assert.deepEqual([cfg.daemonSocket, cfg.userID], ['/env.sock', 'usr_env']);
  clearEnv();
});

test('TestConfigMappingTildeAndAbsoluteKeys', () => {
  const home = clearEnv();
  const wsAbs = tempDir();
  const cfg = loadConfig(writeTempConfig(`
server = "http://x:1"

[workspace."~/w113home"]
projects = ["e2e"]

[workspace."${wsAbs}"]
projects = ["acme-ops"]
`));
  const wantTilde = join(home, 'w113home');
  assert.deepEqual(cfg.mapping.workspaces(), [wantTilde, wsAbs]);
  assert.equal(cfg.mapping.workspaceFor('e2e'), wantTilde);
  assert.equal(cfg.mapping.workspaceFor('acme-ops'), wsAbs);
});

test('TestConfigMalformedMappingRejected', () => {
  clearEnv();
  const cases: [string, string, string][] = [
    ['bare workspace table', '[workspace]\nprojects = ["a"]\n', 'line 1: unknown section "[workspace]" — only [workspace."<path>"] sections, [memory_policy."<path>".<entry>] tables and the [daemon], [summarize], [model] and [step_tiers] tables are supported'],
    ['unquoted section key', '[workspace.~/ws]\nprojects = ["a"]\n', 'line 1: section key must be a QUOTED path: [workspace."<path>"]'],
    ['unknown section', '[other]\nkey = "v"\n', 'line 1: unknown section "[other]"'],
    ['non-array projects', '[workspace."/tmp/x"]\nprojects = "a"\n', 'line 2: projects must be an array of quoted strings: projects = ["a", "b"]: must be an array of quoted strings, got "\\"a\\""'],
    ['unquoted array element', '[workspace."/tmp/x"]\nprojects = [a]\n', 'line 2: projects must be an array of quoted strings: projects = ["a", "b"]: items must be quoted strings: line 2: value must be a quoted string'],
    ['non-string array element', '[workspace."/tmp/x"]\nprojects = [1]\n', 'quoted strings'],
    ['top-level projects key', 'projects = ["a"]\n', 'line 1: `projects` belongs inside a [workspace."<path>"] section, not the top level'],
    ['other key in section', '[workspace."/tmp/x"]\ngoal = "nope"\n', 'line 2: unknown key "goal" in section [workspace."/tmp/x"] (a workspace section carries only `projects`)'],
    ['flat key after a workspace section', '[workspace."/tmp/x"]\nprojects = ["a"]\nfoo = "bar"\n', 'unknown key "foo" in section [workspace."/tmp/x"]'],
    ['duplicate section', '[workspace."/tmp/x"]\nprojects = ["a"]\n[workspace."/tmp/x"]\nprojects = ["b"]\n', 'line 3: duplicate [workspace] section for /tmp/x'],
  ];
  for (const [name, toml, want] of cases) {
    const path = writeTempConfig(toml);
    const err = errorOf(() => loadConfig(path));
    assert.ok(err.message.startsWith(`config ${path}: line `), `${name}: ${err.message}`);
    assert.ok(err.message.includes(want), `${name}: ${err.message} misses ${want}`);
  }
});

test('TestConfigMappingValidationRefusals', () => {
  clearEnv();
  const wsA = tempDir();
  const wsB = tempDir();
  let err = errorOf(() => loadConfig(writeTempConfig(`[workspace."${wsA}"]\nprojects = ["acme-ops"]\n[workspace."${wsB}"]\nprojects = ["acme-ops"]\n`)));
  assert.ok(asError(err, AmbiguityError));
  for (const tok of ['acme-ops', wsA, wsB]) assert.ok(err.message.includes(tok));
  err = errorOf(() => loadConfig(writeTempConfig(`[workspace."${wsA}"]\nprojects = ["e2e", "e2e"]\n`)));
  assert.ok(asError(err, DuplicateError));
  err = errorOf(() => loadConfig(writeTempConfig('[workspace."rel/ws"]\nprojects = ["e2e"]\n')));
  assert.ok(err.message.includes('rel/ws'));
  err = errorOf(() => loadConfig(writeTempConfig(`[workspace."${wsA}/"]\nprojects = ["e2e"]\n`)));
  assert.ok(err.message.includes('trailing'));
});

test('TestConfigLegacyFallbackDropped', () => {
  const home = clearEnv();
  const xdg = join(home, 'xdg-config');
  process.env.XDG_CONFIG_HOME = xdg;
  const cfg = loadConfig('');
  assert.equal(cfg.server, defaultServer);
  assert.equal(cfg.apiKey, '');
  assert.ok(cfg.mapping.isEmpty());
  assert.equal(defaultConfigPath(), join(xdg, 'polyforge', 'cli.toml'));
  process.env.XDG_CONFIG_HOME = 'relative/xdg';
  assert.equal(defaultConfigPath(), join(home, '.config', 'polyforge', 'cli.toml'));
  clearEnv();
});

test('TestConfigMalformedTomlIsAnError', () => {
  clearEnv();
  assert.throws(() => loadConfig(writeTempConfig('server = "http://x\nbroken line without equals\n')));
});

test('TestConfigWatchSectionIsRefused', () => {
  clearEnv();
  const ws = tempDir();
  const base = `[workspace."${ws}"]\nprojects = ["e2e"]\n`;
  for (const body of [base + '\n[watch.summarize_model.pi]\nmodel = "prov/pi-m"\n', base + '\n[other.thing]\nx = "1"\n']) {
    assert.ok(errorOf(() => loadConfig(writeTempConfig(body))).message.includes('unknown section'));
  }
});

test('TestConfigProductionShapeLoads', () => {
  clearEnv();
  const ws = tempDir();
  const cfg = loadConfig(writeTempConfig(`server = "http://hub:8420"\napi_key = "k_secret"\ndaemon_socket = "/run/pf/daemon.sock"\nuser_id = "usr_1"\n\n[workspace."${ws}"]\nprojects = ["polyforge"]\n`));
  assert.deepEqual([cfg.server, cfg.apiKey, cfg.daemonSocket, cfg.userID], ['http://hub:8420', 'k_secret', '/run/pf/daemon.sock', 'usr_1']);
});

test('TestConfigUnknownTopLevelKeyRefused', () => {
  clearEnv();
  for (const k of ['url', 'project', 'foo']) {
    const path = writeTempConfig(`server = "http://x"\n${k} = "v"\n`);
    const err = errorOf(() => loadConfig(path));
    assert.ok(err instanceof UnknownKeyError);
    assert.equal(err.message, `unknown key "${k}" in ${path}`, 'not wrapped in "config <path>:"');
  }
});

test('TestConfigResidualAuthTokenRefused', () => {
  clearEnv();
  const path = writeTempConfig('anthropic_auth_token = "sk-old-SENTINEL"\n');
  const err = errorOf(() => loadConfig(path));
  assert.equal(err.message, `unknown key "anthropic_auth_token" in ${path}`);
});

test('TestConfigDaemonTable', () => {
  clearEnv();
  const ws = tempDir();
  const base = `server = "http://hub:8420"\n[workspace."${ws}"]\nprojects = ["e2e"]\n`;
  const cfg = loadConfig(writeTempConfig(base + '\n[daemon]\nstep_timeout = "45m"\nstall_window = "10m"\n' +
    'harness_root = "/srv/h"\noperator_agent_dir = \'/srv/pi/agent\'\nmax_concurrent_jobs = 6 # comment\n'));
  assert.deepEqual(cfg.daemon, { ...zeroDaemonSettings(), stepTimeout: 45n * MIN, stallWindow: 10n * MIN, harnessRoot: '/srv/h', operatorAgentDir: '/srv/pi/agent', maxConcurrentJobs: 6 });
  assert.ok(!cfg.mapping.isEmpty());
  assert.deepEqual(loadConfig(writeTempConfig(base)).daemon, zeroDaemonSettings());
  const cases: [string, string, string, string][] = [
    ['duration unparsable', 'step_timeout = "soon"', 'step_timeout', '"soon" is not a Go duration (e.g. "45m", "1h30m")'],
    ['duration unquoted', 'step_timeout = 45m', 'step_timeout', 'must be a quoted Go duration, e.g. "45m"'],
    ['step timeout zero', 'step_timeout = "0s"', 'step_timeout', 'must be > 0'],
    ['step timeout negative', 'step_timeout = "-5m"', 'step_timeout', 'must be > 0'],
    ['stall zero', 'stall_window = "0"', 'stall_window', 'must be non-zero (a negative value disables the stall check; remove the key for the default)'],
    ['harness root relative', 'harness_root = "rel/dir"', 'harness_root', '"rel/dir" is not an absolute path (no ~ or $HOME expansion)'],
    ['operator dir tilde', 'operator_agent_dir = "~/.pi/agent"', 'operator_agent_dir', '"~/.pi/agent" is not an absolute path (no ~ or $HOME expansion)'],
    ['max quoted', 'max_concurrent_jobs = "6"', 'max_concurrent_jobs', 'must be an unquoted integer >= 1, got "6"'],
    ['max zero', 'max_concurrent_jobs = 0', 'max_concurrent_jobs', 'must be >= 1'],
    ['unknown key', 'silence_window = "5m"', 'silence_window', 'unknown key (the [daemon] table carries only step_timeout, stall_window, ask_warm_window, ask_auto_reply_enabled, ask_auto_reply_timeout, harness_root, operator_agent_dir, python, container_engine, max_concurrent_jobs, max_concurrent_tasks, max_concurrent_bars, bar_load_threshold, command_path, cell_max_concurrent_jobs, machine_id, heartbeat_every, agent_language, transient_error_patterns, model_error_patterns, slow_model_median_latency, slow_model_p90_latency)'],
    ['flat key inside the table', 'claude_bin = "/x/claude"', 'claude_bin', 'a top-level key: move it above the [daemon] header (every key below the header belongs to the table)'],
    ['duplicate key', 'max_concurrent_jobs = 2\nmax_concurrent_jobs = 3', 'max_concurrent_jobs', 'duplicate key'],
  ];
  for (const [name, body, key, reason] of cases) {
    const path = writeTempConfig(base + '\n[daemon]\n' + body + '\n');
    const err = errorOf(() => loadConfig(path));
    assert.ok(err instanceof DaemonKeyError, name);
    assert.equal(err.key, key, name);
    assert.ok(err.line > 0);
    assert.equal(err.message, `config ${path}: line ${err.line}: [daemon] ${key}: ${reason}`, name);
  }
  assert.ok(errorOf(() => loadConfig(writeTempConfig(base + '\n[daemon]\n[daemon]\n'))).message.includes('duplicate [daemon]'));
});

test('TestConfigAPIKeyParseErrorsRedacted', () => {
  const secret = 'sk-live-do-not-echo-me';
  for (const line of [`api_key = ${secret}\n`, `api_key ${secret}\n`]) {
    const err = errorOf(() => parseConfigText('/tmp/cli.toml', line));
    assert.ok(!err.message.includes(secret));
    assert.ok(err.message.includes('redacted'));
  }
  assert.equal(errorOf(() => parseConfigText('/tmp/cli.toml', `api_key ${secret}\n`)).message,
    'config /tmp/cli.toml: line 1: expected `key = "value"`, got "api_key <redacted>"');
  assert.equal(errorOf(() => parseConfigText('/tmp/cli.toml', `api_key = ${secret}\n`)).message,
    'config /tmp/cli.toml: line 1: api_key value must be a quoted string (value redacted)');
});

test('TestLoadHostSetIsolatesNamedCells', () => {
  clearEnv();
  const dir = tempDir();
  const write = (name: string, body: string) => writeFileSync(join(dir, name), body, { mode: 0o600 });
  write('cli.toml', 'server = "http://hub-d:1"\napi_key = "kd"\ndaemon_socket = "/tmp/x.sock"\n\n[daemon]\nmax_concurrent_jobs = 3\n');
  write('cli-alpha.toml', 'server = "http://hub-a:1"\napi_key = "ka"\n\n[daemon]\ncell_max_concurrent_jobs = 1\n\n[model]\nsource = "shared-default"\n');
  write('cli-hostkey.toml', 'server = "http://hub-h:1"\napi_key = "kh"\n\n[daemon]\nmax_concurrent_jobs = 9\n');
  write('cli-nokey.toml', 'server = "http://hub-n:1"\n');
  write('cli-same.toml', 'server = "http://HUB-D:1/"\napi_key = "ks"\n');
  write('cli-default.toml', 'server = "http://hub-x:1"\napi_key = "kx"\n');
  const set = HostSet.load(join(dir, 'cli.toml'));
  const got = new Map(set.cells.map((c) => [c.profile, c.invalid]));
  assert.equal(got.get('alpha'), '');
  const alpha = set.cell('alpha')!.cfg!;
  assert.deepEqual([alpha.daemon.cellMaxConcurrentJobs, alpha.modelSource, alpha.daemonSocket, alpha.daemon.maxConcurrentJobs], [1, 'shared-default', '/tmp/x.sock', 3]);
  assert.equal(got.get('hostkey'), `config ${join(dir, 'cli-hostkey.toml')}: line 5: [daemon] max_concurrent_jobs is a Host-only key: it belongs in cli.toml (the Host file), never in a named Cell's file (the Host-only keys are bar_load_threshold, container_engine, daemon_socket, harness_root, max_concurrent_bars, max_concurrent_jobs, max_concurrent_tasks, model_error_patterns, operator_agent_dir, python, slow_model_median_latency, slow_model_p90_latency, step_tiers, transient_error_patterns)`);
  assert.equal(got.get('nokey'), `config ${join(dir, 'cli-nokey.toml')}: api_key is not set (a Cell's connection needs server and api_key)`);
  assert.equal(got.get('same'), 'conflicts with the default Cell: same AIHub server http://hub-d:1');
  assert.equal(got.get('default'), `${join(dir, 'cli-default.toml')}: profile "default" is reserved for the Host file cli.toml (cli-default.toml is refused)`);
  assert.deepEqual(set.cells.map((c) => c.profile), ['alpha', 'default', 'hostkey', 'nokey', 'same']);
  assert.deepEqual(set.diskIndex(), []);
  assert.equal(set.cellPath('alpha'), join(dir, 'cli-alpha.toml'));
  assert.equal(set.cell('ghost'), null);
  write('cli.toml', 'server = \n');
  assert.equal(errorOf(() => HostSet.load(join(dir, 'cli.toml'))).message, `config ${join(dir, 'cli.toml')}: line 1: value must be a quoted string`);
});

// --- config_tables_test.go

const tablesWS = '/ws/alpha';
const tablesConfig = (extra: string) => `server = "http://127.0.0.1:1"\n\n[workspace."${tablesWS}"]\nprojects = ["alpha", "beta"]\n` + extra;
const parseTables = (extra: string): Config => parseConfigText('/tmp/cli.toml', tablesConfig(extra));

test('TestSummarizeTableParses', () => {
  const cfg = parseTables('\n[summarize]\nmodels = ["pi:m-a", "claude:m-b"]\nlanguage = "  Chinese "\ninterval_sec = 120\n');
  assert.deepEqual(cfg.summarize, { models: ['pi:m-a', 'claude:m-b'], language: 'Chinese', intervalSec: 120 });
  assert.deepEqual(summarizeLane(cfg.summarize), { models: ['pi:m-a', 'claude:m-b'], language: 'Chinese', intervalSec: 120 });
});

test('TestSummarizeOptionalDefaultsAndAbsentTable', () => {
  let cfg = parseTables('\n[summarize]\nmodels = ["pi:m-a"]\n');
  const lane = summarizeLane(cfg.summarize);
  assert.deepEqual([lane.language, lane.intervalSec], [DefaultSummarizeLanguage, DefaultSummarizeIntervalSec]);
  cfg = parseTables('');
  assert.equal(cfg.summarize, null);
  assert.equal(summarizeLane(cfg.summarize).models, null);
});

test('TestSummarizeTableRefusals', () => {
  const cases: [string, string, string][] = [
    ['no models', '\n[summarize]\nlanguage = "English"\n', 'line 6: [summarize]: `models` is mandatory (the table\'s keys are models, language, interval_sec; remove the table to turn the summarize lane off)'],
    ['empty models', '\n[summarize]\nmodels = []\n', 'line 7: [summarize] models: is empty — name at least one `<harness>:<model>` candidate, or remove the table'],
    ['unprefixed', '\n[summarize]\nmodels = ["m-a"]\n', 'line 7: [summarize] models: item 0: "m-a" needs a harness prefix (pi:… or claude:…)'],
    ['repeat', '\n[summarize]\nmodels = ["pi:a", "pi:a"]\n', 'item 1: repeats "pi:a"'],
    ['empty language', '\n[summarize]\nmodels = ["pi:a"]\nlanguage = "  "\n', 'line 8: [summarize] language: is empty — name a language, or remove the key (absent = 中文)'],
    ['unquoted language', '\n[summarize]\nmodels = ["pi:a"]\nlanguage = English\n', 'language: must be a quoted single-line string (e.g. "English")'],
    ['interval zero', '\n[summarize]\nmodels = ["pi:a"]\ninterval_sec = 0\n', 'interval_sec: must be an unquoted integer in 10-3600 (seconds; absent = 60)'],
    ['interval high', '\n[summarize]\nmodels = ["pi:a"]\ninterval_sec = 3601\n', '10-3600'],
    ['interval quoted', '\n[summarize]\nmodels = ["pi:a"]\ninterval_sec = "60"\n', '10-3600'],
    ['unknown key', '\n[summarize]\nmodels = ["pi:a"]\nharness = "pi"\n', 'harness: unknown key (the [summarize] table carries only models, language, interval_sec)'],
    ['duplicate key', '\n[summarize]\nmodels = ["pi:a"]\nmodels = ["pi:b"]\n', 'duplicate key'],
    ['duplicate table', '\n[summarize]\nmodels = ["pi:a"]\n[summarize]\nmodels = ["pi:b"]\n', 'line 8: duplicate [summarize] table (first at line 6)'],
    ['flat key in table', '\n[summarize]\nmodels = ["pi:a"]\nserver = "x"\n', 'server: a top-level key: move it above the [summarize] header'],
  ];
  for (const [name, body, want] of cases) {
    const err = errorOf(() => parseTables(body));
    assert.ok(err.message.includes(want) && err.message.includes('/tmp/cli.toml'), `${name}: ${err.message}`);
  }
  assert.ok(errorOf(() => parseTables('\n[summarize]\nmodels = ["m-a"]\n')) instanceof TableKeyError);
});

test('TestMemoryPolicyFamilyParses', () => {
  const cfg = parseTables(`
[memory_policy."${tablesWS}".default]
record = ["a", "b"]
skip = []

[memory_policy."${tablesWS}"."alpha"]
record = ["c"]
`);
  const got = cfg.memoryPolicy!.get(tablesWS)!;
  assert.deepEqual(got.get('default'), { record: ['a', 'b'], skip: [] });
  assert.deepEqual(got.get('alpha'), { record: ['c'], skip: null });
  assert.deepEqual(memoryPolicyFor(got, 'alpha'), { record: ['a', 'b', 'c'], skip: [] });
  assert.deepEqual(memoryPolicyFor(got, 'beta').record, ['a', 'b']);
});

test('TestMemoryPolicyFamilyRefusals', () => {
  const cases: [string, string, string][] = [
    ['unmapped path', '\n[memory_policy."/ws/other".default]\nrecord = ["a"]\n', 'line 6: [memory_policy."/ws/other".default]: /ws/other is not a mapped workspace — map it with a [workspace."/ws/other"] section first (mapped: /ws/alpha)'],
    ['foreign project', `\n[memory_policy."${tablesWS}".gamma]\nrecord = ["a"]\n`, 'entry "gamma" is neither "default" nor a project of /ws/alpha (it maps: alpha, beta)'],
    ['no list', `\n[memory_policy."${tablesWS}".default]\n`, 'the entry declares no list — declare `record` and/or `skip`, or remove the table'],
    ['other key', `\n[memory_policy."${tablesWS}".default]\nmodels = ["a"]\n`, 'line 7: [memory_policy."/ws/alpha".default] models: unknown key (an entry carries only record, skip)'],
    ['empty item', `\n[memory_policy."${tablesWS}".default]\nrecord = [" "]\n`, 'item 0 is empty'],
    ['duplicate item', `\n[memory_policy."${tablesWS}".default]\nrecord = ["a", "a"]\n`, 'item 1 repeats "a"'],
    ['non-string item', `\n[memory_policy."${tablesWS}".default]\nrecord = [1]\n`, 'items must be quoted strings'],
    ['duplicate table', `\n[memory_policy."${tablesWS}".default]\nrecord = ["a"]\n[memory_policy."${tablesWS}".default]\nskip = ["a"]\n`, 'line 8: duplicate [memory_policy."/ws/alpha".default] table (first at line 6)'],
    ['unquoted path', '\n[memory_policy.ws.default]\nrecord = ["a"]\n', 'line 6: section key must be a QUOTED path: [memory_policy."<path>".<entry>]'],
    ['no entry', `\n[memory_policy."${tablesWS}"]\nrecord = ["a"]\n`, 'names the workspace path and the entry'],
    ['three segments', `\n[memory_policy."${tablesWS}"."a".b]\nrecord = ["a"]\n`, 'a memory_policy table has exactly two key segments: [memory_policy."<path>".<entry>]'],
    ['bad bare entry', `\n[memory_policy."${tablesWS}".a.b]\nrecord = ["a"]\n`, 'a bare entry name is [A-Za-z0-9_-]: [memory_policy."<path>".<entry>] (got "a.b")'],
    ['same path twice', `\n[memory_policy."${tablesWS}".default]\nrecord = ["a"]\n[memory_policy.'${tablesWS}'.default]\nskip = ["a"]\n`, 'line 8: duplicate [memory_policy."/ws/alpha".default] table (first at line 6)'],
  ];
  for (const [name, body, want] of cases) {
    const err = errorOf(() => parseTables(body));
    assert.ok(err.message.includes(want), `${name}: ${err.message}`);
  }
});

test('TestMultilineArrayEqualsOneLine', () => {
  const multi = parseTables(`
[summarize]
models = [
  "pi:m-a",  # a comment
  "claude:m-b",
]

[memory_policy."${tablesWS}".default]
record = [
  "Process logs, step outputs, full spec/plan, diffs",
  "Owner decisions # not a comment",
]
`);
  const one = parseTables(`
[summarize]
models = ["pi:m-a", "claude:m-b"]

[memory_policy."${tablesWS}".default]
record = ["Process logs, step outputs, full spec/plan, diffs", "Owner decisions # not a comment"]
`);
  assert.deepEqual(multi.summarize, one.summarize);
  assert.deepEqual(multi.memoryPolicy, one.memoryPolicy);
  assert.equal(multi.memoryPolicy!.get(tablesWS)!.get('default')!.record!.length, 2);
});

test('TestGrammarStaysStrict', () => {
  const cases: [string, string, string][] = [
    ['escape', '\n[summarize]\nmodels = ["pi:a\\\\b"]\n', 'escapes'],
    ['inline table', '\n[summarize]\nmodels = { a = 1 }\n', 'line 7: inline tables are not supported (models)'],
    ['unknown table', '\n[other]\nx = "y"\n', 'unknown section'],
    ['unterminated', '\n[summarize]\nmodels = [\n  "pi:a",\n', 'line 7: unterminated array (no closing `]`)'],
    ['missing comma', '\n[summarize]\nmodels = ["pi:a" "pi:b"]\n', 'one quoted string expected, got "\\"pi:a\\" \\"pi:b\\""'],
  ];
  for (const [name, body, want] of cases) {
    const err = errorOf(() => parseTables(body));
    assert.ok(err.message.includes(want), `${name}: ${err.message}`);
  }
});

// --- config_validate_test.go

test('TestValidateConfigForDaemon', () => {
  clearEnv();
  const ws = tempDir();
  const ok = `server = "http://127.0.0.1:1"\n\n[workspace."${ws}"]\nprojects = ["e2e"]\n`;
  validateConfigForDaemon(parseConfigText('/tmp/cli.toml', ok));
  validateConfigForDaemon(parseConfigText('/tmp/cli.toml', 'server = "http://x"\n'));
  const missing = tempDir() + '/does-not-exist';
  const bad = parseConfigText('/tmp/cli.toml', `[workspace."${missing}"]\nprojects = ["e2e"]\n`);
  assert.equal(errorOf(() => validateConfigForDaemon(bad)).message, `workspace ${missing}: stat ${missing}: no such file or directory`);
  assert.ok(errorOf(() => parseConfigText('/tmp/cli.toml', ok + '\n[daemon]\nmax_concurrent_jobs = 0\n')).message.includes('max_concurrent_jobs'));
  const file = join(ws, 'a-file');
  writeFileSync(file, '');
  assert.equal(errorOf(() => validateConfigForDaemon(parseConfigText('/tmp/cli.toml', `[workspace."${file}"]\nprojects = ["e2e"]\n`))).message, `workspace ${file} is not a directory`);
  const agentDir = tempDir();
  assert.equal(errorOf(() => validateConfigForDaemon(parseConfigText('/tmp/cli.toml', `[daemon]\noperator_agent_dir = "${agentDir}"\n`))).message,
    `operator_agent_dir ${agentDir}: ${agentDir}/auth.json is not readable: stat ${agentDir}/auth.json: no such file or directory`);
});

test('TestRemovedBarLimitKeyIsRefused', () => {
  clearEnv();
  const ws = tempDir();
  const base = `[workspace."${ws}"]\nprojects = ["e2e"]\n\n[daemon]\n`;
  for (const v of ['1', '2', '0']) {
    const err = errorOf(() => parseConfigText('/tmp/cli.toml', base + `max_concurrent_bars = 2\nmax_concurrent_bars_per_repo = ${v}\n`));
    assert.ok(err.message.includes('line 6: [daemon] max_concurrent_bars_per_repo: unknown key'), err.message);
  }
});

test('TestParseConfigBytesRoundTripsDurations', () => {
  clearEnv();
  const ws = tempDir();
  const cfg = parseConfigText('/tmp/cli.toml', `[workspace."${ws}"]\nprojects = ["e2e"]\n\n[daemon]\nstep_timeout = "45m"\nstall_window = "2m"\n`);
  assert.equal(formatDuration(cfg.daemon.stepTimeout), '45m0s');
  assert.equal(formatDuration(cfg.daemon.stallWindow), '2m0s');
});

test('TestValidateConfigLeavesCellUnbound', () => {
  clearEnv();
  validateConfigForDaemon(parseConfigText('/tmp/cli-alpha.toml', 'server = "http://x"\napi_key = "k"\n'));
  const missing = tempDir() + '/does-not-exist';
  assert.throws(() => validateConfigForDaemon(parseConfigText('/tmp/cli.toml', `[workspace."${missing}"]\nprojects = ["e2e"]\n`)));
});

// --- autoanswer_config_test.go, w74, w159, w473, w51, w85b (parse halves)

test('TestAutoAnswerConfigKeys (parse half)', () => {
  let cfg = parseConfigText('cli.toml', '[daemon]\n');
  assert.deepEqual([cfg.daemon.askAutoReplyEnabled, cfg.daemon.askAutoReplyTimeout], [null, 0n]);
  cfg = parseConfigText('cli.toml', '[daemon]\nask_auto_reply_enabled = false\nask_auto_reply_timeout = "45m"\n');
  assert.deepEqual([cfg.daemon.askAutoReplyEnabled, cfg.daemon.askAutoReplyTimeout], [false, 45n * MIN]);
  for (const bad of [
    '[daemon]\nask_auto_reply_enabled = "true"\n',
    '[daemon]\nask_auto_reply_enabled = yes\n',
    '[daemon]\nask_auto_reply_enabled = 1\n',
    '[daemon]\nask_auto_reply_timeout = "0s"\n',
    '[daemon]\nask_auto_reply_timeout = "-5m"\n',
    '[daemon]\nask_auto_reply_timeout = "soon"\n',
  ]) assert.throws(() => parseConfigText('cli.toml', bad), bad);
});

test('TestW74MaxConcurrentTasksKey (parse half)', () => {
  assert.equal(parseDaemonTable('cli.toml', [{ key: 'max_concurrent_tasks', val: '3', line: 1 }]).maxConcurrentTasks, 3);
  for (const val of ['0', '-1', '"3"']) {
    assert.ok(errorOf(() => parseDaemonTable('cli.toml', [{ key: 'max_concurrent_tasks', val, line: 0 }])).message.includes('max_concurrent_tasks'));
  }
  parseConfigText('/tmp/cli.toml', '[daemon]\nmax_concurrent_tasks = 3\n');
  assert.ok(errorOf(() => parseConfigText('/tmp/cli-alpha.toml', '[daemon]\nmax_concurrent_tasks = 3\n')).message.includes('Host-only key'));
});

test('TestContainerEngineValueRules', () => {
  clearEnv();
  assert.equal(loadConfig(writeTempConfig('[daemon]\nstep_timeout = "45m"\n')).daemon.containerEngine, '');
  for (const v of ['docker', 'podman']) assert.equal(loadConfig(writeTempConfig(`[daemon]\ncontainer_engine = "${v}"\n`)).daemon.containerEngine, v);
  for (const bad of ['', 'k8s', 'Docker', 'containerd', 'podman docker']) {
    const path = writeTempConfig(`[daemon]\ncontainer_engine = "${bad}"\n`);
    assert.equal(errorOf(() => loadConfig(path)).message, `config ${path}: line 2: [daemon] container_engine: must be "docker" or "podman" (quoted), got "${bad}"`);
  }
  const path = writeTempConfig('[daemon]\ncontainer_engine = docker\n');
  assert.equal(errorOf(() => loadConfig(path)).message, `config ${path}: line 2: [daemon] container_engine: must be "docker" or "podman" (quoted)`);
});

test('TestContainerEngineResolveDefaultIsDocker', () => {
  for (const [v, want] of [['', 'docker'], ['docker', 'docker'], ['podman', 'podman']]) assert.equal(resolveContainerEngine(v!), want);
});

test('TestContainerEngineIsRefusedInANamedCellFile', () => {
  clearEnv();
  const cell = join(tempDir(), 'cli-public.toml');
  writeFileSync(cell, '[daemon]\ncontainer_engine = "podman"\n', { mode: 0o600 });
  const host = parseConfigText('/tmp/cli.toml', '');
  assert.ok(errorOf(() => loadCellFile(host, cell)).message.includes('container_engine'));
});

test('TestDaemonPythonKey', () => {
  assert.equal(parseDaemonTable('cli.toml', [{ key: 'python', val: '"/usr/bin/python3.12"', line: 3 }]).python, '/usr/bin/python3.12');
  for (const bad of ['"python3"', '"~/py/bin/python3"', '/usr/bin/python3']) {
    const err = errorOf(() => parseDaemonTable('cli.toml', [{ key: 'python', val: bad, line: 3 }]));
    assert.ok(err instanceof DaemonKeyError && err.key === 'python' && err.line === 3, bad);
  }
  assert.equal(errorOf(() => parseDaemonTable('cli.toml', [{ key: 'python', val: '/usr/bin/python3', line: 3 }])).message,
    'config cli.toml: line 3: [daemon] python: must be a quoted absolute path to a Python >= 3.9 interpreter');
});

test('TestW51ErrorPatternsParse', () => {
  const s = parseDaemonTable('cli.toml', [
    { key: 'transient_error_patterns', val: "['\\bupstream\\b hiccup', \"payment retry\"]", line: 3 },
    { key: 'model_error_patterns', val: '[\'model "x" unavailable\']', line: 4 },
    { key: 'slow_model_median_latency', val: '"61s"', line: 5 },
    { key: 'slow_model_p90_latency', val: '"3m"', line: 6 },
  ]);
  assert.deepEqual(s.transientErrorPatterns, ['\\bupstream\\b hiccup', 'payment retry']);
  assert.deepEqual(s.modelErrorPatterns, ['model "x" unavailable']);
  assert.deepEqual([s.slowModelMedianLatency, s.slowModelP90Latency], [61n * SEC, 3n * MIN]);
});

test('TestW51ErrorPatternsFileParse', () => {
  const cfg = parseConfigText('cli.toml', "[daemon]\ntransient_error_patterns = ['\\b402\\b',\n  'overload',]\nslow_model_p90_latency = \"45s\"\n");
  assert.deepEqual(cfg.daemon.transientErrorPatterns, ['\\b402\\b', 'overload']);
  assert.equal(cfg.daemon.slowModelP90Latency, 45n * SEC);
});

test('TestW51ErrorPatternsRefusals', () => {
  const cases: [string, string, string][] = [
    ['transient_error_patterns', "['']", 'empty'],
    ['transient_error_patterns', "'oops'", 'array of quoted'],
    ['transient_error_patterns', '["ok", \'unterminated]', 'quoted'],
    ['slow_model_median_latency', '"0"', 'positive Go duration'],
    ['slow_model_p90_latency', '"abc"', 'Go duration'],
    ['slow_model_median_latency', '61s', 'quoted'],
  ];
  for (const [key, val, want] of cases) {
    const err = errorOf(() => parseDaemonTable('cli.toml', [{ key, val, line: 7 }]));
    assert.ok(err.message.includes(key) && err.message.includes(want), `${key} = ${val}: ${err.message}`);
  }
  assert.equal(errorOf(() => parseDaemonTable('cli.toml', [{ key: 'model_error_patterns', val: "'x'", line: 7 }])).message,
    'config cli.toml: line 7: [daemon] model_error_patterns: must be an array of quoted texts, e.g. ["gateway timeout", \'over quota\']: must be an array of quoted strings, got "\'x\'"');
});

test('error patterns are plain text: regex syntax, valid or not, is kept as written (dev.30)', () => {
  // the "Go refuses" samples of dev.29's RE2 check, and the (a*)*b dev.29 let through but could not run
  const items = ['(', '(?=x)', 'a{2,1}', 'x**', '[z-a]', '*x', '[', '(a*)*b', '(?i)Over Quota', '\\b402\\b'];
  const val = '[' + items.map((p) => `'${p}'`).join(', ') + ']';
  const s = parseDaemonTable('cli.toml', [{ key: 'transient_error_patterns', val, line: 3 }, { key: 'model_error_patterns', val, line: 4 }]);
  assert.deepEqual(s.transientErrorPatterns, items);
  assert.deepEqual(s.modelErrorPatterns, items);
});

test('TestW51ErrorPatternsInheritHost', () => {
  clearEnv();
  const path = join(tempDir(), 'cli-alpha.toml');
  writeFileSync(path, 'server = "http://hub:1"\napi_key = "k"\n', { mode: 0o644 });
  const host = parseConfigText('/tmp/cli.toml', '[daemon]\ntransient_error_patterns = [\'\\b402\\b\']\nslow_model_p90_latency = "3m"\n');
  const cell = loadCellFile(host, path);
  assert.deepEqual(cell.daemon.transientErrorPatterns, ['\\b402\\b']);
  assert.equal(cell.daemon.slowModelP90Latency, 3n * MIN);
});

test('TestW85bCatalogParseAndHostOnly', () => {
  const cfg = parseConfigText('/tmp/cli.toml', '[step_tiers]\ndefault = ["pi:provider/model", "claude:alias"]\ncheap = [\'pi:small:low\']\n');
  assert.deepEqual(cfg.stepTiers!.get('default'), ['pi:provider/model', 'claude:alias']);
  assert.deepEqual(cfg.stepTiers!.get('cheap'), ['pi:small:low']);
  for (const [name, body, want] of [
    ['tier name outside the lane tier grammar', '[step_tiers]\nDefault = ["pi:x"]\n', 'config /tmp/cli.toml: line 2: [step_tiers] Default: "Default" is not a tier name (^[a-z][a-z0-9-]{0,39}$, the lane tier grammar)'],
    ['unprefixed candidate', '[step_tiers]\ndefault = ["gpt"]\n', 'config /tmp/cli.toml: line 2: [step_tiers] default: item 0: "gpt" needs a harness prefix (pi:… or claude:…)'],
    ['empty candidate list', '[step_tiers]\ndefault = []\n', 'config /tmp/cli.toml: line 2: [step_tiers] default: is empty — name at least one candidate, or unset the tier'],
    ['repeated candidate', '[step_tiers]\ndefault = ["pi:a", "pi:a"]\n', 'repeats'],
    ['repeated tier', '[step_tiers]\ndefault = ["pi:a"]\ndefault = ["pi:b"]\n', 'duplicate key'],
    ['repeated table', '[step_tiers]\n[step_tiers]\ndefault = ["pi:a"]\n', 'config /tmp/cli.toml: line 2: duplicate [step_tiers] table (first at line 1)'],
  ]) assert.ok(errorOf(() => parseConfigText('/tmp/cli.toml', body!)).message.includes(want!), name);
  const err = errorOf(() => parseConfigText('/tmp/cli-alpha.toml', '[step_tiers]\ndefault = ["pi:x"]\n'));
  assert.ok(err.message.startsWith('config /tmp/cli-alpha.toml: line 1: [step_tiers] is a Host-only key'), err.message);
  const host = parseConfigText('/tmp/cli.toml', '[step_tiers]\ndefault = ["pi:h/model"]\n');
  const cellPath = join(tempDir(), 'cli-alpha.toml');
  writeFileSync(cellPath, 'server = "http://alpha.invalid:1"\napi_key = "k"\n', { mode: 0o600 });
  assert.deepEqual(loadCellFile(host, cellPath).stepTiers!.get('default'), ['pi:h/model']);
});

test('the [model] table and the file role', () => {
  assert.equal(parseConfigText('/tmp/cli-a.toml', '[model]\nsource = "/abs/dir"\n').modelSource, '/abs/dir');
  for (const [body, want] of [
    ['[model]\nsource = "rel"\n', 'config /tmp/cli-a.toml: line 2: [model] source: "rel" is neither "shared-default" nor an absolute directory'],
    ['[model]\nsrc = "x"\n', 'config /tmp/cli-a.toml: line 2: [model] src: unknown key (the [model] table carries only source)'],
    ['[model]\nsource = "shared-default"\nsource = "/x"\n', 'config /tmp/cli-a.toml: line 3: [model] source: duplicate key'],
    ['[model]\nsource = shared\n', 'config /tmp/cli-a.toml: line 2: [model] source: must be a quoted string: "shared-default" or an absolute directory'],
    ['[model]\n[model]\n', 'config /tmp/cli-a.toml: line 2: duplicate [model] table (first at line 1)'],
    ['daemon_socket = "/x"\n', 'config /tmp/cli-a.toml: line 1: daemon_socket is a Host-only key'],
  ]) assert.ok(errorOf(() => parseConfigText('/tmp/cli-a.toml', body!)).message.startsWith(want!), body);
  assert.equal(errorOf(() => parseConfigText('/tmp/cli.toml', '[model]\nsource = "shared-default"\n')).message,
    "config /tmp/cli.toml: line 1: [model] declares a named Cell's model credentials; the default Cell's come from [daemon] operator_agent_dir — move [model] into a cli-<profile>.toml");
  assert.equal(errorOf(() => parseConfigText('/tmp/cli-Bad.toml', '')).message,
    'config /tmp/cli-Bad.toml: profile "Bad" is not a valid name: it must match [a-z0-9][a-z0-9-]{0,31}');
  parseConfigText('/tmp/other.toml', 'daemon_socket = "/x"\n');
});

test('Go string semantics: Unicode spaces, a BOM and invalid UTF-8 parse as in Go', () => {
  // U+0085 and U+00A0 are Go spaces (trimmed); U+FEFF is not (a BOM keeps the first key unknown).
  assert.equal(parseConfigText('/tmp/cli.toml', ' server = "http://x"\u0085\n').server, 'http://x');
  const bom = errorOf(() => parseConfigText('/tmp/cli.toml', '﻿server = "http://x"\n'));
  assert.equal(bom.message, 'unknown key "\\ufeffserver" in /tmp/cli.toml', 'U+FEFF is no Go space and %q escapes it');
  // an invalid byte inside a value is data, and its %q is \xNN
  const raw = Buffer.concat([Buffer.from('user_id = "a'), Buffer.from([0xff]), Buffer.from('b"\nzz\n')]);
  const path = writeTempConfig(raw);
  assert.equal(errorOf(() => loadConfig(path)).message, `config ${path}: line 2: expected \`key = "value"\`, got "zz"`);
  const ok = writeTempConfig(Buffer.concat([Buffer.from('user_id = "a'), Buffer.from([0xff]), Buffer.from('b"\n')]));
  assert.equal(loadConfig(ok).userID, 'a\udcffb');
  const bad = writeTempConfig(Buffer.concat([Buffer.from('x'), Buffer.from([0xfe]), Buffer.from(' y\n')]));
  assert.equal(errorOf(() => loadConfig(bad)).message, `config ${bad}: line 1: expected \`key = "value"\`, got "x\\xfe y"`);
});

test('mapping errors keep their type through the loader (errors.As)', () => {
  const err = errorOf(() => parseConfigText('/tmp/cli.toml', '[workspace."/a"]\nprojects = ["p"]\n[workspace."/b"]\nprojects = ["p"]\n'));
  assert.ok(asError(err, AmbiguityError) instanceof AmbiguityError);
  assert.equal(err.message, 'config /tmp/cli.toml: project "p" is mapped under two workspaces (/a and /b) — the project→workspace inverse must be a function; keep it in exactly one [workspace] section');
  assert.ok(Plan.empty().isEmpty());
});
