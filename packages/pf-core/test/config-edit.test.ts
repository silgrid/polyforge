// Go internal/polyforge/cli editor/key tests replayed on the TS port:
// config_edit_test.go, config_keys_test.go, config_policy_test.go (text half),
// autoanswer_config_test.go (writer half), w51 (write rendering), w74/w159
// (key model), w85b (set/unset text), verbs_cell.go's new Cell file.

import { clearEnv, errorOf, tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ConfigLines, ConfigLive, ConfigNextClaim, ConfigRestartOnly, ConfigCLIOnly, appendDefaultPolicyBlock, classOfKey,
  configClassOf, configKeys, configSchema, configSetValue, defaultMemoryPolicy, editConfigText, parseConfigKey,
  parseConfigText, parseDaemonTable, parseProjectsValue, policyHeader, renderCellFile, unmarshalStringList,
  withConfigWriter, writeConfigAtomic, readConfigText, initMemoryPolicy, editConfigFile,
} from '../src/config/index.ts';

test('TestConfigEditBytePreserving', () => {
  const orig = '# top comment\n\nserver = "http://old"\n# keep me\nuser_id = "u1"\n\n[workspace."/srv/ws"]\nprojects = ["a"]\n';
  const c = new ConfigLines(orig);
  c.setFlat('server', 'http://new');
  assert.equal(c.toString(), orig.replace('http://old', 'http://new'));
});

test('TestConfigEditWholeSectionAndDaemon', () => {
  const c = new ConfigLines('server = "http://x"\n\n[workspace."/srv/a"]\nprojects = ["p"]\n\n[workspace."/srv/b"]\nprojects = ["q"]\n');
  c.setWorkspace('/srv/a', ['p', 'r']);
  c.unsetWorkspace('/srv/b');
  // unsetWorkspace takes the section to EOF, the file's trailing newline with it (Go's editor does the same)
  assert.equal(c.toString(), 'server = "http://x"\n\n[workspace."/srv/a"]\nprojects = ["p", "r"]');
  c.setDaemon('max_concurrent_jobs', '6');
  c.setDaemon('step_timeout', '"45m"');
  assert.equal(c.toString(), 'server = "http://x"\n\n[workspace."/srv/a"]\nprojects = ["p", "r"]\n\n[daemon]\nmax_concurrent_jobs = 6\nstep_timeout = "45m"\n');
  c.setDaemon('max_concurrent_jobs', '2');
  c.unsetDaemon('step_timeout');
  const got = c.toString();
  assert.ok(got.includes('max_concurrent_jobs = 2') && !got.includes('step_timeout'));
  parseConfigText('/tmp/cli.toml', got);
});

test('TestParseProjectsValue', () => {
  for (const [input, want] of [['projects=a,b', ['a', 'b']], ['a, b ,c', ['a', 'b', 'c']], ['projects=[]', []], ['projects=', []]] as const) {
    assert.deepEqual(parseProjectsValue(input), want);
  }
  assert.equal(errorOf(() => parseProjectsValue('goal=x')).message, 'config set [workspace]: the only section key is projects=<a,b,c> (got "goal")');
});

const tableEditBase = `# keep this comment
server = "http://x"

[workspace."/ws/a"]
projects = ["alpha"]

[summarize]
models = [
  "pi:m-a",
  "claude:m-b",
]
# summarize comment

[memory_policy."/ws/a".default]
record = ["base"]
skip = []
`;

test('TestConfigEditSummarizeTable', () => {
  const c = new ConfigLines(tableEditBase);
  c.setSummarize('language', '"Japanese"');
  let got = c.toString();
  assert.ok(got.includes('# summarize comment\nlanguage = "Japanese"\n\n[memory_policy'));
  assert.ok(got.startsWith(tableEditBase.slice(0, tableEditBase.indexOf('# summarize comment'))));
  c.setSummarize('models', '["pi:m-c"]');
  got = c.toString();
  assert.ok(!got.includes('claude:m-b') && got.includes('[summarize]\nmodels = ["pi:m-c"]\n# summarize comment'));
  parseConfigText('/tmp/cli.toml', got);
  c.unsetSummarize('language');
  c.unsetSummarize('models');
  got = c.toString();
  assert.ok(!got.includes('[summarize]') && got.includes('[memory_policy."/ws/a".default]') && got.includes('# keep this comment'));
  const fresh = new ConfigLines('server = "http://x"\n');
  fresh.setSummarize('models', '["pi:a"]');
  assert.equal(fresh.toString(), 'server = "http://x"\n\n[summarize]\nmodels = ["pi:a"]\n');
});

test('TestConfigEditPolicyEntry', () => {
  const c = new ConfigLines(tableEditBase);
  c.setPolicyList('/ws/a', 'alpha', 'record', ['alpha note, with comma']);
  let got = c.toString();
  assert.ok(got.startsWith(tableEditBase) && got.endsWith('\n[memory_policy."/ws/a".alpha]\nrecord = ["alpha note, with comma"]\n'));
  const cfg = parseConfigText('/tmp/cli.toml', got);
  assert.deepEqual(cfg.memoryPolicy!.get('/ws/a')!.get('alpha')!.record, ['alpha note, with comma']);
  c.setPolicyList('/ws/a', 'default', 'skip', ['secret']);
  assert.ok(c.toString().includes('record = ["base"]\nskip = ["secret"]\n'));
  c.unsetPolicyList('/ws/a', 'alpha', 'record');
  got = c.toString();
  assert.ok(!got.includes('.alpha]') && !got.includes('alpha note'));
  assert.equal(policyHeader('/ws/a', 'odd.name'), '[memory_policy."/ws/a"."odd.name"]');
  assert.equal(policyHeader('/ws/a', ''), '[memory_policy."/ws/a".""]');
});

test('TestConfigKeyParsing', () => {
  const cases: [string, string, string, string][] = [
    ['server', 'flat', 'server', ConfigRestartOnly],
    ['claude_bin', 'flat', 'claude_bin', ConfigLive],
    ['user_id', 'flat', 'user_id', ConfigCLIOnly],
    ['max_concurrent_jobs', 'daemon', 'max_concurrent_jobs', ConfigLive],
    ['max_concurrent_bars', 'daemon', 'max_concurrent_bars', ConfigLive],
    ['[daemon] max_concurrent_bars', 'daemon', 'max_concurrent_bars', ConfigLive],
    ['[daemon] step_timeout', 'daemon', 'step_timeout', ConfigLive],
    ['[workspace."/srv/ws"]', 'workspace', '/srv/ws', ConfigNextClaim],
    ['memory_policy.alpha.skip', 'policy', 'alpha', ConfigNextClaim],
    ['step_tiers.cheap', 'step_tiers', 'cheap', ConfigLive],
    ['model.source', 'model', 'model.source', ConfigRestartOnly],
    [' summarize.models ', 'summarize', 'summarize.models', ConfigLive],
  ];
  for (const [arg, kind, name, cls] of cases) {
    const k = parseConfigKey(arg);
    assert.deepEqual([k.kind, k.name, classOfKey(k)], [kind, name, cls], arg);
  }
  for (const bad of ['', 'nope', '[daemon]', '[other]', 'max_concurrent_bars_per_repo', '[daemon] server', 'memory_policy.a.b', 'step_tiers.Bad', '[workspace."/x"', '[workspace.x]']) {
    assert.throws(() => parseConfigKey(bad), bad);
  }
  assert.equal(errorOf(() => parseConfigKey('')).message, 'config: a key is required (a flat key, a [daemon] key or [workspace."<path>"]); see `pf help config`');
  assert.equal(errorOf(() => parseConfigKey('[daemon]')).message, 'config: [daemon] names a table, not a key — say `[daemon] <key>` or the bare key name');
  assert.equal(errorOf(() => parseConfigKey('[workspace.x]')).message, 'config: line 0: section key must be a quoted path: [workspace."<path>"]');
  assert.equal(errorOf(() => parseConfigKey('[workspace.xy]')).message, 'config: line 0: section key must be a QUOTED path: [workspace."<path>"]');
  assert.equal(errorOf(() => parseConfigKey('nope')).message,
    'config: unknown key "nope" — the known keys are the flat keys (server, api_key, daemon_socket, user_id, claude_bin), the [daemon] keys (step_timeout, stall_window, ask_warm_window, ask_auto_reply_enabled, ask_auto_reply_timeout, harness_root, operator_agent_dir, python, container_engine, max_concurrent_jobs, max_concurrent_tasks, max_concurrent_bars, bar_load_threshold, command_path, cell_max_concurrent_jobs, machine_id, heartbeat_every, agent_language, transient_error_patterns, model_error_patterns, slow_model_median_latency, slow_model_p90_latency), the [summarize] keys (summarize.models, summarize.language, summarize.interval_sec), memory_policy.<default|project>.record|skip, step_tiers.<tier> and whole [workspace."<path>"] sections');
});

test('key model: classes and schemas (w74, w159, w51, w473, autoanswer)', () => {
  assert.equal(configClassOf('max_concurrent_tasks'), ConfigLive);
  assert.equal(configClassOf('ask_auto_reply_enabled'), ConfigLive);
  assert.equal(configClassOf('ask_auto_reply_timeout'), ConfigLive);
  assert.equal(configClassOf('nope'), null);
  assert.deepEqual(configSchema('max_concurrent_tasks'), { kind: 'int', min: 1 });
  assert.deepEqual(configSchema('container_engine'), { kind: 'enum', values: ['docker', 'podman'] });
  assert.deepEqual(configSchema('python'), { kind: 'path' });
  assert.deepEqual(configSchema('step_tiers.any'), { kind: 'model-list' });
  for (const n of ['transient_error_patterns', 'model_error_patterns']) assert.deepEqual(configSchema(n), { kind: 'regex-list' });
  for (const n of ['slow_model_median_latency', 'slow_model_p90_latency']) assert.equal(configSchema(n)!.kind, 'duration');
  assert.deepEqual(configSchema('summarize.interval_sec'), { kind: 'int', min: 10, max: 3600 });
  assert.equal(configSchema('nope'), null);
  const k = parseConfigKey('[daemon] container_engine');
  assert.deepEqual([k.kind, k.name, classOfKey(k)], ['daemon', 'container_engine', ConfigRestartOnly]);
  assert.ok(configKeys().includes('container_engine'));
  assert.equal(configKeys().length, 31);
});

test('TestAutoAnswerConfigKeys (writer half)', () => {
  for (const [key, val, check] of [
    ['ask_auto_reply_enabled', 'true', (s: string) => parseConfigText('cli.toml', s).daemon.askAutoReplyEnabled === true],
    ['ask_auto_reply_timeout', '30m', (s: string) => parseConfigText('cli.toml', s).daemon.askAutoReplyTimeout === 30n * 60_000_000_000n],
  ] as const) {
    const { value } = configSetValue(parseConfigKey(key), [val]);
    const c = new ConfigLines('[daemon]\n');
    c.setDaemon(key, value);
    assert.ok(check(c.toString()), key);
  }
  assert.equal(configSetValue(parseConfigKey('max_concurrent_tasks'), [' 8 ']).value, '8');
  assert.equal(configSetValue(parseConfigKey('step_timeout'), ['45m']).value, '"45m"');
  assert.equal(configSetValue(parseConfigKey('model.source'), ['shared-default']).value, '"shared-default"');
});

test('TestW51ErrorPatternsRoundTrip', () => {
  const key = parseConfigKey('transient_error_patterns');
  const { value } = configSetValue(key, ['["\\\\b402\\\\b", "payment required"]']);
  assert.equal(value, "['\\b402\\b', \"payment required\"]");
  assert.deepEqual(parseDaemonTable('cli.toml', [{ key: 'transient_error_patterns', val: value, line: 1 }]).transientErrorPatterns, ['\\b402\\b', 'payment required']);
});

test('TestW51ErrorPatternsWriteRefusals', () => {
  const key = parseConfigKey('model_error_patterns');
  let err = errorOf(() => configSetValue(key, ['["model \'x\' \\\\b"]']));
  assert.equal(err.message, 'config set model_error_patterns: pattern "model \'x\' \\\\b" holds \' beside a backslash, a " or a non-printable character, which the cli.toml syntax cannot express — a pattern is plain text: match a shorter part of the message that leaves the quote out');
  err = errorOf(() => configSetValue(key, ['["a\\nb"]']));
  assert.equal(err.message, 'config set model_error_patterns: pattern "a\\nb" holds a line break — the cli.toml syntax is one line');
  assert.match(errorOf(() => configSetValue(key, ['not json'])).message,
    /^config set model_error_patterns: the value is a JSON list of texts, e\.g\. '\["gateway timeout", "over quota"\]': /);
  assert.equal(configSetValue(key, ['[]']).value, '[]');
  assert.equal(configSetValue(key, ['null']).value, '[]');
});

test('error patterns: a write holding regular-expression characters says one note and is not refused (dev.30)', () => {
  const key = parseConfigKey('transient_error_patterns');
  assert.equal(configSetValue(key, ['["gateway timeout", "over quota"]']).note, undefined, 'plain text: no note');
  assert.equal(configSetValue(key, ['[]']).note, undefined);
  const one = configSetValue(key, ['["over quota", "\\\\b402\\\\b"]']);
  assert.equal(one.value, "[\"over quota\", '\\b402\\b']");
  assert.equal(one.note, 'note: transient_error_patterns: "\\\\b402\\\\b" is matched as plain text (case-insensitive), not as a regular expression; ' +
    'pf v0.3.0-dev.29 and older read these lists as RE2 regexes and refuse the whole [daemon] table if one is not valid RE2 — rewrite such a pattern before going back');
  for (const c of '\\.+*?()|[]{}^$') {
    assert.ok(configSetValue(key, [JSON.stringify([`a${c}b`])]).note?.startsWith('note: transient_error_patterns: '), c);
  }
  const two = configSetValue(parseConfigKey('model_error_patterns'), ['["(", "ok", "(a*)*b"]']);
  assert.equal(two.value, '["(", "ok", "(a*)*b"]');
  assert.ok(two.note!.startsWith('note: model_error_patterns: "(", "(a*)*b" are matched as plain text'), two.note);
});

test('TestW51ErrorPatternsQuoteNeedingItems', () => {
  const key = parseConfigKey('model_error_patterns');
  const want = ['"code":"insufficient_quota"', "model 'x' unavailable", 'tab\there'];
  const { value } = configSetValue(key, [JSON.stringify(want)]);
  assert.deepEqual(parseDaemonTable('cli.toml', [{ key: 'model_error_patterns', val: value, line: 1 }]).modelErrorPatterns, want);
  assert.ok(errorOf(() => configSetValue(key, ['["model \'x\' said \\"no\\""]'])).message.includes('model_error_patterns'));
});

test('TestW85bCatalogSetUnsetList (text half)', () => {
  let text = '[daemon]\nmax_concurrent_jobs = 2\n';
  text = editConfigText(text, { op: 'set', key: 'step_tiers.default', value: ' ["pi:prov/main", "claude:sonnet"]' });
  assert.equal(text, '[daemon]\nmax_concurrent_jobs = 2\n\n[step_tiers]\ndefault = ["pi:prov/main", "claude:sonnet"]\n');
  text = editConfigText(text, { op: 'set', key: 'step_tiers.cheap', value: ' [" pi:flash : low "]' });
  assert.ok(text.includes('cheap = ["pi:flash:low"]'));
  text = editConfigText(text, { op: 'unset', key: 'step_tiers.default' });
  text = editConfigText(text, { op: 'unset', key: 'step_tiers.cheap' });
  assert.equal(text, '[daemon]\nmax_concurrent_jobs = 2\n');
  assert.ok(errorOf(() => editConfigText(text, { op: 'set', key: 'step_tiers.BadName', value: '["pi:x"]' })).message.includes('step_tiers.BadName'));
  assert.equal(errorOf(() => editConfigText(text, { op: 'set', key: 'step_tiers.default', value: '["gpt"]' })).message,
    'config set step_tiers.default: item 0: "gpt" needs a harness prefix (pi:… or claude:…)');
  assert.equal(errorOf(() => editConfigText(text, { op: 'set', key: 'step_tiers.default', value: '[]' })).message,
    'config set step_tiers.default: name at least one candidate, or unset the tier');
});

test('configSetValue: argument shapes', () => {
  assert.deepEqual(configSetValue(parseConfigKey('[workspace."/w"]'), ['projects=a, b']), { value: '', items: ['a', 'b'] });
  assert.equal(errorOf(() => configSetValue(parseConfigKey('[workspace."/w"]'), [])).message, 'config set [workspace."/w"]: expected one value, projects=<a,b,c>');
  assert.equal(errorOf(() => configSetValue(parseConfigKey('api_key'), ['k'])).message,
    'config set api_key: the value is accepted on stdin only (never as an argument) — pipe it, e.g. `printf %s "$KEY" | pf config set api_key`');
  assert.equal(errorOf(() => configSetValue(parseConfigKey('api_key'), [], '')).message, 'config set api_key: empty input — nothing was written');
  assert.equal(configSetValue(parseConfigKey('api_key'), [], 'k_1').value, 'k_1');
  assert.equal(errorOf(() => configSetValue(parseConfigKey('server'), [])).message, 'config set server: expected exactly one value');
  assert.equal(configSetValue(parseConfigKey('server'), ['http://x']).value, 'http://x');
  assert.deepEqual(configSetValue(parseConfigKey('memory_policy.default.record'), ['["a", "b"]']).items, ['a', 'b']);
  assert.deepEqual(configSetValue(parseConfigKey('memory_policy.default.record'), ['null']).items, []);
  assert.equal(configSetValue(parseConfigKey('summarize.models'), ['pi:a, claude:b']).value, '["pi:a", "claude:b"]');
  assert.equal(configSetValue(parseConfigKey('summarize.language'), ['  English ']).value, '"English"');
  assert.equal(configSetValue(parseConfigKey('summarize.interval_sec'), [' 30 ']).value, '30');
  assert.equal(errorOf(() => configSetValue(parseConfigKey('summarize.language'), ['a\nb'])).message, 'summarize.language: must be a single line');
});

test('unmarshalStringList: encoding/json\'s answers for an []string target', () => {
  assert.deepEqual(unmarshalStringList('["a", null]'), { ok: true, items: ['a', ''] });
  assert.deepEqual(unmarshalStringList('null'), { ok: true, items: null });
  assert.deepEqual(unmarshalStringList('{}'), { ok: false, err: 'json: cannot unmarshal object into Go value of type []string' });
  assert.deepEqual(unmarshalStringList('[1]'), { ok: false, err: 'json: cannot unmarshal number into Go value of type string' });
  assert.deepEqual(unmarshalStringList(''), { ok: false, err: 'unexpected end of JSON input' });
  // Go: "invalid character 'o' in literal null (expecting 'u')" — a mid-value syntax error is TS-worded (documented deviation)
  assert.equal(unmarshalStringList('not json').ok, false);
  assert.deepEqual(unmarshalStringList('x'), { ok: false, err: "invalid character 'x' looking for beginning of value" });
});

test('the flat key editor: insertion point and quoting', () => {
  let c = new ConfigLines('');
  c.setFlat('server', 'http://x');
  assert.equal(c.toString(), 'server = "http://x"\n');
  c = new ConfigLines('user_id = "u"\n\n[daemon]\nstep_timeout = "1m"\n');
  c.setFlat('server', 'a"b\\c\u00a0');
  assert.equal(c.toString(), 'user_id = "u"\n\nserver = "a\\"b\\\\c\\u00a0"\n[daemon]\nstep_timeout = "1m"\n');
  c = new ConfigLines('user_id = "u"\n');
  c.setFlat('server', 'x');
  assert.equal(c.toString(), 'user_id = "u"\nserver = "x"\n');
  c.unsetFlat('user_id');
  c.unsetFlat('absent');
  assert.equal(c.toString(), 'server = "x"\n');
});

test('renderCellFile: pf cell add\'s new file', () => {
  assert.equal(renderCellFile({ server: 'http://hub:1', apiKey: ' k \n' }), 'server = "http://hub:1"\napi_key = "k"\n');
  assert.equal(renderCellFile({ server: 'http://hub:1', apiKey: 'k', modelSource: 'shared-default', workspace: '/w', projects: 'a, ,b' }),
    'server = "http://hub:1"\napi_key = "k"\n\n[model]\nsource = "shared-default"\n\n[workspace."/w"]\nprojects = ["a", "b"]\n');
});

test('TestInitMemoryPolicyWritesTheBuiltinBlockOnce', async () => {
  clearEnv();
  const ws = tempDir();
  const path = join(tempDir(), 'cli.toml');
  const orig = `# operator\nserver = "http://x"\n\n[workspace."${ws}"]\nprojects = ["alpha"]\n`;
  writeFileSync(path, orig, { mode: 0o600 });
  assert.equal(await initMemoryPolicy(path, ws), 'inserted');
  const raw = readFileSync(path, 'utf8');
  assert.ok(raw.startsWith(orig) && raw.includes('# memory_policy:'));
  assert.equal(raw, appendDefaultPolicyBlock(orig, ws));
  const builtin = defaultMemoryPolicy();
  const got = parseConfigText(path, raw).memoryPolicy!.get(ws)!.get('default')!;
  assert.deepEqual([got.record, got.skip], [builtin.record, builtin.skip]);
  assert.equal(await initMemoryPolicy(path, ws), 'unchanged');
  assert.equal(readFileSync(path, 'utf8'), raw);
  const own = orig + `\n[memory_policy."${ws}".alpha]\nrecord = ["mine"]\n`;
  writeFileSync(path, own, { mode: 0o600 });
  assert.equal(await initMemoryPolicy(path, ws), 'unchanged');
  assert.equal(await initMemoryPolicy(path, tempDir()), 'unmapped');
  assert.equal(readFileSync(path, 'utf8'), own);
  assert.equal(statSync(path).mode & 0o777, 0o600);
});

test('writeConfigAtomic keeps an existing mode, a new file is 0600; bytes survive', () => {
  const dir = tempDir();
  const fresh = join(dir, 'cli-a.toml');
  writeConfigAtomic(fresh, 'server = "x"\n');
  assert.equal(statSync(fresh).mode & 0o777, 0o600);
  const kept = join(dir, 'cli.toml');
  writeFileSync(kept, '', { mode: 0o644 });
  writeConfigAtomic(kept, 'a\udcffb\n');
  assert.equal(statSync(kept).mode & 0o777, 0o644);
  assert.deepEqual(readFileSync(kept), Buffer.from([0x61, 0xff, 0x62, 0x0a]));
  assert.deepEqual(readConfigText(kept), { text: 'a\udcffb\n', exists: true });
  assert.deepEqual(readConfigText(join(dir, 'absent.toml')), { text: '', exists: false });
});

test('withConfigWriter: one file\'s read-modify-writes never interleave', async () => {
  const path = join(tempDir(), 'cli.toml');
  writeFileSync(path, 'n = 0\n');
  const order: number[] = [];
  await Promise.all([1, 2, 3].map((i) => withConfigWriter(path, async () => {
    const cur = readFileSync(path, 'utf8');
    await new Promise((r) => setTimeout(r, 5 * (4 - i)));
    order.push(i);
    writeFileSync(path, cur + `w${i}\n`);
  })));
  assert.deepEqual(order, [1, 2, 3]);
  assert.equal(readFileSync(path, 'utf8'), 'n = 0\nw1\nw2\nw3\n');
  await assert.rejects(withConfigWriter(path, () => { throw new Error('boom'); }), /boom/);
  assert.equal(await withConfigWriter(path, () => 7), 7);
});

test('editConfigFile: validate before write; a refusal writes nothing', async () => {
  clearEnv();
  const ws = tempDir();
  const path = join(tempDir(), 'cli.toml');
  writeFileSync(path, 'server = "http://x"\n', { mode: 0o600 });
  const cfg = await editConfigFile(path, (t) => editConfigText(t, { op: 'set', key: `[workspace."${ws}"]`, value: 'projects=a' }), { touchesMapping: true });
  assert.deepEqual(cfg.mapping.workspaces(), [ws]);
  assert.equal(readFileSync(path, 'utf8'), `server = "http://x"\n\n[workspace."${ws}"]\nprojects = ["a"]\n`);
  const before = readFileSync(path);
  await assert.rejects(editConfigFile(path, (t) => editConfigText(t, { op: 'set', key: 'step_timeout', value: 'soon' })), /"soon" is not a Go duration/);
  assert.deepEqual(readFileSync(path), before);
  const missing = join(tempDir(), 'nope');
  await assert.rejects(editConfigFile(path, (t) => editConfigText(t, { op: 'set', key: `[workspace."${missing}"]`, value: 'projects=b' }), { touchesMapping: true }), /no such file or directory/);
  assert.deepEqual(readFileSync(path), before);
});
