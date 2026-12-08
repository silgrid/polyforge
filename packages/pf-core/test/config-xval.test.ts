// Cross-implementation test of the config layer (polyforge#286 dev.29 B2)
// over the inputs and the Go pf's answers frozen in
// conformance/tables/b2-config-xval-vectors.json from conformance/go/b2configxval
// at c8ca3826 (the tool is deleted with the Go pf). dev.30: the read corpus
// and the write sequences are held to the TS config layer's own answers,
// recorded in conformance/golden/config-xval-core.json (PF_RECORD_GOLDEN=1
// records them instead of comparing; recorded where TS answered as Go did, so
// a re-record's diff is a behaviour change); the rest still to Go's. Go's API
// (cli.ParseConfigBytes / LoadFileConfig / LoadHostSet / cli.Run for
// `pf config set|unset`, `pf cell add`, `pf init`; cellcfg; mapping;
// workspace.LoadBytes) over the operations below, which the TS side answers here:
//
//   - read:  one corpus of cli.toml texts → Go's results (every value, every
//            refusal text, the typed-error chain);
//   - TS writes: the TS editor's bytes after every step are Go's
//            `pf config set|unset` bytes, and it refuses where Go refused;
//   - Go writes → TS reads: TS reads Go's final files and Go's Host set;
//   - TS writes → Go reads: Go's answer reading the TS file (whose bytes the
//            step comparison pins) is what TS reads from Go's.
//
// dev.30 RE2SUB rewrote the read answers of the [daemon] error-pattern texts
// (the five Go refused as uncompilable RE2 are accepted as plain text; two
// refusals name "quoted texts") — the rest is Go's.
//
// Every path lives under one realpath'd temp root, <root> in the table, laid
// out as it was for Go (HOME, XDG_CONFIG_HOME and POLYFORGE_DATA_DIR inside
// it); the TS side writes its own root as <root> before comparing.

import { recordGolden, tempDir } from './config-helpers.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { repoRoot } from '../scripts/gen-contract.ts';
import {
  ApiError, AmbiguityError, AmbiguousCwdError, DaemonKeyError, DuplicateError, HostSet, KeyError, Plan, TableKeyError,
  asError, conflicts, discover, editConfigFile, initMemoryPolicy, loadFileConfig, matchCwd,
  memoryPolicyFor, normalizeServer, parseConfigText, renderCellFile, validateConfigForDaemon,
  type Config, type Entry, type IndexEntry, type Party,
} from '../src/config/index.ts';
import { editConfigText } from './config-edit-text.ts';
import { decodeGoString, encodeGoString, goQuote } from '../src/gostd/text.ts';
import { WorkspaceError, loadWorkspaceYAMLBytes, projectKeys, type WorkspaceConfig } from '../src/config/wsyaml.ts';

const T = { timeout: 120_000 };

type Answer = Record<string, unknown>;
interface Step { op: 'set' | 'unset'; key: string; value?: string; workspace?: string; apiKey?: string }
/** One frozen cli.Run: exit code, stdout, stderr; file is the written file after it as a Go string (null: absent). */
interface PfRun { code: number; stdout: string; stderr: string; file: string | null }
interface Table {
  read: { path: string; text: string; go: Answer }[];
  write: { steps: Step[]; bases: { base: string; text: string; runs: (PfRun & { argv: string[]; stdin: string })[]; go_reads_final: Answer }[] };
  cells: {
    cases: { profile: string; server: string; key: string; model: string; ws: string; projects: string; argv: string[]; go: PfRun }[];
    init: { host: string; argv: string[]; go: PfRun };
    config_dir: Record<string, { mode: string; text: string }>;
    hostset: Answer;
  };
  host_sets: { files: Record<string, string>; hostset: Answer; discover: Answer; validate: { file: string; go: Answer }[] };
  cellcfg: {
    normalize_server: { raw: string; go: Answer }[];
    match_cwd: { index: IndexEntry[]; queries: { cwd: string; project: string; go: Answer }[] };
    conflicts: { def: Party | null; named: Party[]; go: Answer }[];
    mapping: { entries: Entry[]; cwd: string; go: Answer }[];
    memory_policy_for: { path: string; text: string; cwd: string; cases: { project: string; go: Answer }[] };
  };
  wsyaml: { path: string; cases: { text: string; go: Answer }[] };
}

const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'b2-config-xval-vectors.json'), 'utf8')) as Table;

/** One recorded write step: the editor's refusal ("" when it wrote) and the file after it (null: absent). */
interface WriteAnswer { refusal: string; file: string | null }
interface Golden { recording: string; commit: string; read: Answer[]; write: { base: string; runs: WriteAnswer[]; reads_go_final: Answer }[] }
const GOLDEN = join(repoRoot, 'conformance', 'golden', 'config-xval-core.json');
const RECORD = recordGolden;
const golden: Golden = RECORD ? { recording: '', commit: '', read: [], write: [] } : (JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden);
const recorded = { read: false, write: false };

/** Under PF_RECORD_GOLDEN=1, once both tests recorded: the golden written, one answer a line. */
function recordedPart(part: 'read' | 'write'): void {
  recorded[part] = true;
  if (!recorded.read || !recorded.write) return;
  const J = (v: unknown) => JSON.stringify(v);
  golden.recording = "the TS config layer's answers to conformance/tables/b2-config-xval-vectors.json's read corpus and write sequences (packages/pf-core/test/config-xval.test.ts under PF_RECORD_GOLDEN=1)";
  golden.commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
  const out = ['{', ` "recording": ${J(golden.recording)},`, ` "commit": ${J(golden.commit)},`, ' "read": ['];
  golden.read.forEach((a, i) => out.push(`  ${J(a)}${i < golden.read.length - 1 ? ',' : ''}`));
  out.push(' ],', ' "write": [');
  golden.write.forEach((b, i) => {
    out.push(`  {"base": ${J(b.base)}, "reads_go_final": ${J(b.reads_go_final)}, "runs": [`);
    b.runs.forEach((r, j) => out.push(`   ${J(r)}${j < b.runs.length - 1 ? ',' : ''}`));
    out.push(`  ]}${i < golden.write.length - 1 ? ',' : ''}`);
  });
  out.push(' ]', '}');
  writeFileSync(GOLDEN, out.join('\n') + '\n');
}
const root = realpathSync(tempDir('b2-xv-'));
/** A directory of the frozen layout under the root. */
const sub = (name: string) => {
  const d = join(root, name);
  mkdirSync(d);
  return d;
};
const env = { HOME: join(sub('b2-xh-x'), 'home'), XDG_CONFIG_HOME: sub('b2-xx-x'), POLYFORGE_DATA_DIR: sub('b2-xd-x') };
mkdirSync(env.HOME);
Object.assign(process.env, env);

/** v with every from in its strings (keys and values) replaced by to. */
function swap<V>(v: V, from: string, to: string): V {
  if (typeof v === 'string') return v.split(from).join(to) as V;
  if (Array.isArray(v)) return v.map((x: unknown) => swap(x, from, to)) as V;
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [swap(k, from, to), swap(x, from, to)])) as V;
  return v;
}
/** A TS answer with this run's root written as the table's <root>. */
const norm = <V>(v: V): V => swap(v, root, '<root>');
/** A table input with <root> as this run's root. */
const expand = <V>(v: V): V => swap(v, '<root>', root);
/** A file's bytes as a Go string (null: absent). */
const readText = (p: string): string | null => {
  try {
    return decodeGoString(readFileSync(p));
  } catch {
    return null;
  }
};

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
    mapping: dumpPlan(c.mapping),
    daemon: {
      step_timeout: String(d.stepTimeout), stall_window: String(d.stallWindow),
      harness_root: q(d.harnessRoot), operator_agent_dir: q(d.operatorAgentDir), python: q(d.python),
      max_concurrent_jobs: String(d.maxConcurrentJobs), max_concurrent_tasks: String(d.maxConcurrentTasks),
      max_concurrent_bars: String(d.maxConcurrentBars), bar_load_threshold: bits(d.barLoadThreshold),
      command_path: q(d.commandPath), container_engine: q(d.containerEngine),
      cell_max_concurrent_jobs: String(d.cellMaxConcurrentJobs), machine_id: q(d.machineID),
      heartbeat_every: String(d.heartbeatEvery), agent_language: q(d.agentLanguage),
      transient_error_patterns: qs(d.transientErrorPatterns), model_error_patterns: qs(d.modelErrorPatterns),
      slow_model_median_latency: String(d.slowModelMedianLatency), slow_model_p90_latency: String(d.slowModelP90Latency),
    },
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

/** Members of Go's config dumps the TS config no longer carries: [summarize], the removed automatic-reply and warm-window keys and the retired [model] source. */
const goneMembers = new Set(['summarize', 'ask_auto_reply_enabled', 'ask_auto_reply_timeout', 'ask_warm_window', 'model_source']);

/** A Go answer without its config dumps' members the TS config no longer carries. */
function noSummarize<V>(v: V): V {
  if (Array.isArray(v)) return v.map(noSummarize) as V;
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([k]) => !goneMembers.has(k)).map(([k, x]) => [k, noSummarize(x)])) as V;
  return v;
}

/** The Host set at path as the tool's hostset op answered it. */
function dumpHostSet(path: string): Answer {
  return tsAnswer(() => {
    const set = HostSet.load(path);
    return {
      ok: true, host: dumpConfig(set.host),
      cells: set.cells.map((c) => (c.invalid === '' ? { profile: q(c.profile), path: q(c.path), invalid: q(''), config: dumpConfig(c.cfg!) } : { profile: q(c.profile), path: q(c.path), invalid: q(c.invalid) })),
      index: set.diskIndex().map((e) => ({ profile: q(e.profile), workspace: q(e.workspace), projects: qs(e.projects) })),
    };
  });
}

// ---------------------------------------------------------------------------
// The read corpus (its texts are the files' bytes as Go strings, invalid UTF-8 as lone surrogates; the last
// one is the Go tests' w286 cli.toml fixture with @ROOT@ = /tmp/w286).

test('read: TS parses the corpus to the recorded results', T, () => {
  let failures = 0;
  table.read.forEach((it, i) => {
    const ts = norm(tsAnswer(() => ({ ok: true, config: dumpConfig(parseConfigText(it.path, it.text)) })));
    if (RECORD) {
      golden.read.push(ts);
      return;
    }
    try {
      assert.deepEqual(ts, golden.read[i]);
    } catch {
      failures++;
      if (failures <= 8) console.log(`case ${i} ${it.path} ${JSON.stringify(it.text)}\n  want: ${JSON.stringify(golden.read[i])}\n  ts: ${JSON.stringify(ts)}`);
    }
  });
  const ok = golden.read.filter((a) => a.ok === true).length;
  console.log(`read corpus: ${table.read.length} cases (${ok} accepted, ${table.read.length - ok} refused), ${failures} differ`);
  assert.equal(failures, 0);
  if (RECORD) recordedPart('read');
  else assert.equal(golden.read.length, table.read.length, 'the golden answers every read case');
});

// ---------------------------------------------------------------------------
// Writes: the TS editor vs Go's `pf config set|unset`, step by step.

function pfArgs(path: string, s: Step): { args: string[]; stdin: string } {
  const args = ['--config', path, 'config', s.op, s.key];
  if (s.value !== undefined) args.push(s.value);
  if (s.workspace !== undefined) args.push('--workspace', s.workspace);
  return { args, stdin: s.apiKey ?? '' };
}

test('write: the TS editor writes the recorded bytes and refuses with the recorded text, step by step; it reads Go\'s final file as recorded', T, async () => {
  const wsA = sub('b2-wsa-x');
  sub('b2-wsb-x');
  symlinkSync(wsA, join(sub('b2-wsl-x'), 'link'));
  const steps = expand(table.write.steps);
  let compared = 0;
  let refusals = 0;
  for (const [bi, base] of table.write.bases.entries()) {
    const name = base.base;
    const runs: WriteAnswer[] = [];
    const want = RECORD ? undefined : golden.write[bi];
    assert.equal(RECORD || want?.base === name, true, `${name}: the golden's base ${bi}`);
    const dir = sub(`b2-w-${name}-x`);
    const goPath = join(dir, 'go', 'cli.toml');
    const tsPath = join(dir, 'ts', 'cli.toml');
    mkdirSync(join(dir, 'go'));
    mkdirSync(join(dir, 'ts'));
    if (name !== 'empty') writeFileSync(tsPath, encodeGoString(expand(base.text)), { mode: 0o600 });
    for (const [i, s] of steps.entries()) {
      const go = base.runs[i]!;
      const label = `${name}: ${s.op} ${s.key}`;
      assert.deepEqual(norm(pfArgs(goPath, s)), { args: go.argv, stdin: go.stdin }, `${label}: the table's run`);
      let tsErr: Error | null = null;
      try {
        const wsKey = s.key.startsWith('[workspace."') ? s.key.slice('[workspace."'.length, -2) : undefined;
        await editConfigFile(tsPath, (t) => editConfigText(t, { ...s, apiKey: s.apiKey === undefined ? undefined : s.apiKey.replace(/[\r\n]+$/, '') }), { workspaceKey: wsKey });
      } catch (err) {
        tsErr = new Error((err as Error).message.split(tsPath).join(goPath));
      }
      const got: WriteAnswer = { refusal: tsErr === null ? '' : norm(tsErr.message), file: norm(readText(tsPath)) };
      if (tsErr !== null) refusals++;
      if (RECORD) runs.push(got);
      else assert.deepEqual(got, want!.runs[i], `${label}: the recorded refusal and written bytes`);
      compared++;
    }
    // cross-read the final files: TS reads Go's, as Go read TS's
    const goFinal = base.runs[base.runs.length - 1]!.file;
    if (goFinal !== null) writeFileSync(goPath, encodeGoString(expand(goFinal)), { mode: 0o600 });
    const tsReadsGo = norm(tsAnswer(() => ({ ok: true, config: dumpConfig(loadFileConfig(goPath)) })));
    if (RECORD) golden.write.push({ base: name, runs, reads_go_final: tsReadsGo });
    else assert.deepEqual(tsReadsGo, want!.reads_go_final, `${name}: reading Go's final file`);
  }
  console.log(`write sequences: ${table.write.bases.length} bases × ${steps.length} steps = ${compared} comparisons (${refusals} refusals)`);
  if (RECORD) recordedPart('write');
  else assert.equal(golden.write.length, table.write.bases.length, 'the golden answers every base');
});

test('write: `pf cell add` and `pf init`\'s memory_policy block are the TS renderers\' bytes; TS reads Go\'s Host set alike', T, async () => {
  const cfgDir = join(env.XDG_CONFIG_HOME, 'polyforge');
  mkdirSync(cfgDir);
  sub('b2-cellws-x');
  for (const c of table.cells.cases) {
    // Go's runs with a model credential source: pf cell add takes none now (the [model] source is retired)
    if (c.model !== '') continue;
    const ws = expand(c.ws);
    const args = ['cell', 'add', c.profile, '--server', c.server];
    if (ws !== '') args.push('--workspace', ws, '--projects', c.projects);
    assert.deepEqual(norm(args), c.argv, `cell add ${c.profile}: the table's run`);
    const path = join(cfgDir, `cli-${c.profile}.toml`);
    const want = renderCellFile({ server: c.server, apiKey: c.key.replace(/[\r\n]+$/, ''), workspace: ws, projects: c.projects });
    let refusal = '';
    try {
      parseConfigText(path, want);
    } catch (err) {
      refusal = norm((err as Error).message);
    }
    if (refusal !== '') {
      // the rendered file does not load: Go refused before writing, with the same text
      assert.notEqual(c.go.code, 0, `cell add ${c.profile}: TS refuses (${refusal}), Go wrote`);
      assert.ok(c.go.stderr.includes('cell add: ' + refusal), `cell add ${c.profile}: ${c.go.stderr} lacks ${refusal}`);
      continue;
    }
    assert.equal(c.go.code, 0, `cell add ${c.profile}: ${c.go.stderr}`);
    assert.equal(norm(want), c.go.file, c.profile);
  }
  // pf init <ws> writes the default memory_policy block into the Cell files mapping ws
  const initWS = sub('b2-initws-x');
  const init = table.cells.init;
  assert.deepEqual(norm(['init', initWS]), init.argv);
  assert.equal(init.go.code, 0, `pf init: ${init.go.stderr}`);
  const tsCopy = join(sub('b2-initts-x'), 'cli.toml');
  writeFileSync(tsCopy, expand(init.host), { mode: 0o600 });
  assert.equal(await initMemoryPolicy(tsCopy, initWS), 'inserted');
  assert.equal(norm(readText(tsCopy)), init.go.file, 'pf init block');
  // the Host set built from Go's files (its config dir after these runs) reads as Go read it
  for (const [name, f] of Object.entries(table.cells.config_dir)) {
    writeFileSync(join(cfgDir, name), encodeGoString(expand(f.text)));
    chmodSync(join(cfgDir, name), parseInt(f.mode, 8));
  }
  assert.deepEqual(norm(dumpHostSet(join(cfgDir, 'cli.toml'))), noSummarize(table.cells.hostset));
});

test('host sets: named Cells isolated, conflicts and symlinked workspaces judged as Go judged them', T, () => {
  const dir = sub('b2-hs-x');
  const shared = sub('b2-hs-shared-x');
  mkdirSync(join(shared, 'sub'));
  symlinkSync(shared, join(sub('b2-hs-l-x'), 'alias'));
  const hs = table.host_sets;
  for (const [n, body] of Object.entries(hs.files)) writeFileSync(join(dir, n), expand(body), { mode: 0o600 });
  mkdirSync(join(dir, 'cli-dir.toml'));
  assert.deepEqual(norm(dumpHostSet(join(dir, 'cli.toml'))), noSummarize(hs.hostset));
  assert.deepEqual(norm({ ok: true, files: discover(dir).map((f) => ({ profile: q(f.profile), path: q(f.path), name_err: q(f.nameErr) })) }), hs.discover);
  // validation of every file
  for (const v of hs.validate) {
    const ts = tsAnswer(() => {
      validateConfigForDaemon(loadFileConfig(join(dir, v.file)));
      return { ok: true };
    });
    assert.deepEqual(norm(ts), v.go, v.file);
  }
});

test('cellcfg and mapping: normalize, match, conflicts and Build answer as Go did', T, () => {
  const cc = table.cellcfg;
  for (const { raw, go } of cc.normalize_server) assert.deepEqual(tsAnswer(() => ({ ok: true, value: q(normalizeServer(raw)) })), go, JSON.stringify(raw));

  const a = sub('b2-ma-x');
  sub('b2-mb-x');
  mkdirSync(join(a, 'deep', 'er'), { recursive: true });
  symlinkSync(a, join(sub('b2-ml-x'), 'l'));
  sub('b2-mx-x');
  const index = expand(cc.match_cwd.index);
  for (const m of cc.match_cwd.queries) {
    assert.deepEqual(norm(tsAnswer(() => {
      const p = matchCwd(index, expand(m.cwd), m.project);
      return { ok: true, matched: p !== null, profile: q(p ?? '') };
    })), m.go, `${m.cwd} ${m.project}`);
  }

  for (const c of cc.conflicts) {
    const got = conflicts(expand(c.def), expand(c.named));
    assert.deepEqual(norm({ ok: true, invalid: Object.fromEntries([...got].map(([k, v]) => [q(k), q(v)])) }), c.go, JSON.stringify(c.def));
  }

  for (const x of cc.mapping) {
    assert.deepEqual(norm(tsAnswer(() => {
      const p = Plan.build(expand(x.entries));
      return { ok: true, mapping: dumpPlan(p), projects: qs(p.projects()), match: q(p.matchWorkspace(expand(x.cwd))) };
    })), x.go, JSON.stringify(x.entries));
  }

  // effective memory policy merges
  const mp = cc.memory_policy_for;
  sub('b2-mp-x');
  sub('b2-mpc-x');
  const path = expand(mp.path);
  const ws = expand(mp.cwd);
  writeFileSync(path, expand(mp.text));
  for (const { project, go } of mp.cases) {
    const eff = memoryPolicyFor(loadFileConfig(path).memoryPolicy?.get(ws) ?? null, project);
    assert.deepEqual(norm({ ok: true, record: qs(eff.record), skip: qs(eff.skip) }), go, project);
  }
});

// ---------------------------------------------------------------------------
// `.polyforge.yaml`: the TS loader vs workspace.LoadBytes over one corpus.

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

/** Go workspace.MigrateHint as the legacy refusal appends it (legacy.go:29, :107); TS drops it (C8-3). */
const MigrateHintSuffix = ' — run `pf config migrate` (it moves the values into cli.toml and deletes the section)';

test('`.polyforge.yaml`: the TS loader reads one corpus as Go\'s workspace loader did', T, () => {
  const { path, cases } = table.wsyaml;
  let failures = 0;
  let cut = 0;
  cases.forEach(({ text, go: frozen }, i) => {
    let go = frozen;
    const b = encodeGoString(text);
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
    // the `schedules:` section came after Go: its unknown-key refusal lists one more section
    go = JSON.parse(JSON.stringify(go).replaceAll('(only `steps` and `tiers`)', '(only `steps`, `schedules` and `tiers`)')) as Answer;
    const goReason = String(go.reason ?? '');
    if (goReason.endsWith(MigrateHintSuffix + '"')) {
      // dev.29 cut D6 (`pf config migrate` deleted): the same refusal — each retired
      // section's key and line — without Go's pointer to the deleted verb
      cut++;
      const cutHint = (v: unknown) => String(v).replace(MigrateHintSuffix + '"', '"');
      assert.deepEqual(ts, { ...go, error: cutHint(go.error), reason: cutHint(goReason) });
      return;
    }
    try {
      // a YAML syntax error is npm yaml's since dev.30 COMPAT: compared up to its "yaml: "
      const cut = (a: Record<string, unknown>) => JSON.parse(JSON.stringify(a).replace(/yaml: (?!unmarshal errors)(?:[^"\\]|\\.)*?(\\")"/g, 'yaml: <syntax error>$1"'));
      assert.deepEqual(cut(ts), cut(go));
    } catch {
      failures++;
      if (failures <= 8) console.log(`yaml case ${i} ${JSON.stringify(text)}\n  go: ${JSON.stringify(go)}\n  ts: ${JSON.stringify(ts)}`);
    }
  });
  console.log(`yaml corpus: ${cases.length} cases, ${failures} differ, ${cut} are the cut-D6 legacy-section refusals`);
  assert.equal(failures, 0);
});
