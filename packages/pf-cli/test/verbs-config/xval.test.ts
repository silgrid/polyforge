// xval.test.ts — G4 for the config verbs (polyforge#286 dev.29 C4): `pf config set|unset|get|list|validate` and
// `pf init` through this package's `pf` (the kernel's run, in process), step by step over B2's bases and steps plus
// the --expect-hash precondition, held to the recorded answers: the same exit code, the same stdout and stderr
// (paths mapped), and the same written bytes after every step. No station answers. The bases, steps and init cases
// are the frozen Go cross-check's (conformance/tables/c4-config-xval-vectors.json, from conformance/go/b2configxval
// at ac290ede); the answers are the TS pf's own, recorded in conformance/golden/config-xval.json (dev.30: the Go
// answers differed only where dev.29 dropped --expect-state and config workspace/reload/migrate).
// PF_RECORD_GOLDEN=1 records the answers instead of comparing. Every path lives under one realpath'd temp root
// laid out as it was for Go, <root> in the table; the TS side writes its root as <root>, and the edited file's
// sha256 just before and just after a run as <sha:before> and <sha:after>, before comparing.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gotext } from '@polyforge/pf-core/config';
import { repoRoot, runPf } from './helpers.ts';

interface Step {
  args: string[];
  stdin?: string;
  /** --expect-hash: 'current' (the file's own hash), 'stale', 'absent' */
  expect?: 'current' | 'stale' | 'absent';
}
/** One frozen Go run: its step and argv drive the TS run (Go's answers are not compared since dev.30). */
interface GoRun { step: number; json: boolean; argv: string[]; code: number; stdout: string; stderr: string; file: string | null }
interface GoInit {
  kind: string;
  cli_toml: string;
  claude_md: string | null;
  argv: string[];
  cwd: string;
  code: number;
  stdout: string;
  stderr: string;
  tree: Record<string, string>;
  cli_toml_after: string;
}
interface Table { umask: string; steps: Step[]; bases: { base: string; text: string; runs: GoRun[] }[]; init: GoInit[] }

const table = JSON.parse(readFileSync(join(repoRoot, 'conformance', 'tables', 'c4-config-xval-vectors.json'), 'utf8')) as Table;

/** One recorded TS answer: exit, stdout and stderr (paths mapped), the edited file after it (null: absent). */
interface Answer { code: number; stdout: string; stderr: string; file: string | null }
/** One recorded `pf init`: exit, stdout and stderr, the workspace tree and the Cell file after it. */
interface InitAnswer { kind: string; code: number; stdout: string; stderr: string; tree: Record<string, string>; cli_toml_after: string }
interface Golden { recording: string; commit: string; bases: { base: string; runs: Answer[] }[]; init: InitAnswer[] }

const GOLDEN = join(repoRoot, 'conformance', 'golden', 'config-xval.json');
const RECORD = process.env.PF_RECORD_GOLDEN === '1';
const golden: Golden = RECORD ? { recording: '', commit: '', bases: [], init: [] } : (JSON.parse(readFileSync(GOLDEN, 'utf8')) as Golden);
const recorded = { set: false, init: false };

/** The golden as a file: one answer per line, so a re-record's diff names the runs that changed. */
function writeGolden(g: Golden): void {
  const J = (v: unknown) => JSON.stringify(v);
  const out = ['{', ` "recording": ${J(g.recording)},`, ` "commit": ${J(g.commit)},`, ' "bases": ['];
  g.bases.forEach((b, i) => {
    out.push(`  {"base": ${J(b.base)}, "runs": [`);
    b.runs.forEach((r, j) => out.push(`   ${J(r)}${j < b.runs.length - 1 ? ',' : ''}`));
    out.push(`  ]}${i < g.bases.length - 1 ? ',' : ''}`);
  });
  out.push(' ],', ' "init": [');
  g.init.forEach((r, i) => out.push(`  ${J(r)}${i < g.init.length - 1 ? ',' : ''}`));
  out.push(' ]', '}');
  writeFileSync(GOLDEN, out.join('\n') + '\n');
}

/** Under PF_RECORD_GOLDEN=1, once both tests recorded: the golden written, with what it was recorded from. */
function recordedPart(part: 'set' | 'init'): void {
  recorded[part] = true;
  if (!recorded.set || !recorded.init) return;
  const head = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
  golden.recording = "the TS pf's answers to conformance/tables/c4-config-xval-vectors.json's bases, steps and init cases (packages/pf-cli/test/verbs-config/xval.test.ts under PF_RECORD_GOLDEN=1)";
  golden.commit = head;
  writeGolden(golden);
}

const made: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const root = realpathSync(tmp('c4-xv-'));
/** A directory of the frozen layout under the root. */
const sub = (name: string) => {
  const d = join(root, name);
  mkdirSync(d);
  return d;
};
const env: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'xdg'),
  POLYFORGE_DATA_DIR: join(root, 'data'),
  PF_DAEMON_SOCKET: join(root, 'data', 'no-daemon.sock'),
  TMPDIR: tmpdir(),
};
for (const d of [env.HOME!, env.XDG_CONFIG_HOME!, env.POLYFORGE_DATA_DIR!]) mkdirSync(d, { recursive: true });

/** A table input with <root> as this run's root. */
const expand = (s: string) => s.split('<root>').join(root);
/** A TS text with this run's root written as the table's <root>. */
const norm = (s: string) => s.split(root).join('<root>');

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** The TS pf: the kernel's run, in process (the config helpers' runner: process.env swapped, isolation asserted; Sink.text decodes as Go). */
function tsPf(args: string[], stdin: string, cwd: string): Promise<Ran> {
  return runPf(args, env, { stdin, cwd });
}

/** A file's bytes as a Go string (null: absent). */
const read = (p: string): string | null => {
  try {
    return gotext.decodeGoString(readFileSync(p));
  } catch {
    return null;
  }
};
const sha = (p: string): string | null => {
  try {
    return createHash('sha256').update(readFileSync(p)).digest('hex');
  } catch {
    return null;
  }
};

test('G4: `pf config set|unset` writes the recorded bytes and says the recorded text, step by step', { timeout: 600_000 }, async () => {
  const wsA = sub('c4-wsa-x');
  sub('c4-wsb-x');
  symlinkSync(wsA, join(sub('c4-wsl-x'), 'link'));
  const steps = table.steps.map((st) => ({ ...st, args: st.args.map(expand) }));
  let compared = 0;
  let refusals = 0;
  for (const [bi, { base: name, text, runs }] of table.bases.entries()) {
    const answers: Answer[] = [];
    if (RECORD) golden.bases.push({ base: name, runs: answers });
    const want = RECORD ? undefined : golden.bases[bi];
    assert.equal(RECORD || want?.base === name, true, `${name}: the golden's base ${bi}`);
    const dir = sub(`c4-x-${name}-x`);
    const goPath = join(dir, 'go', 'cli.toml');
    const tsPath = join(dir, 'ts', 'cli.toml');
    mkdirSync(join(dir, 'ts'));
    if (name !== 'empty') writeFileSync(tsPath, gotext.encodeGoString(expand(text)), { mode: 0o600 });
    let r = 0;
    for (const [i, st] of steps.entries()) {
      for (const json of st.args[0] === 'get' || st.args[0] === 'list' || st.expect === 'stale' ? [false, true] : [false]) {
        const go = runs[r++]!;
        const a = [...st.args];
        if (st.expect === 'current') a.push('--expect-hash', sha(tsPath) ?? 'absent');
        if (st.expect === 'stale') a.push('--expect-hash', '0'.repeat(64));
        if (st.expect === 'absent') a.push('--expect-hash', 'absent');
        const argv = [...(json ? ['--json'] : []), '--config', tsPath, 'config', ...a];
        const before = sha(tsPath);
        const ts = await tsPf(argv, st.stdin ?? '', dir);
        const afterRun = sha(tsPath);
        const map = (x: string) => {
          let y = x.split(tsPath).join(goPath).split(join(dir, 'ts')).join(join(dir, 'go'));
          if (before !== null) y = y.split(before).join('<sha:before>');
          if (afterRun !== null) y = y.split(afterRun).join('<sha:after>');
          return norm(y);
        };
        const label = `${name}: ${json ? '--json ' : ''}${st.args.join(' ')}${st.expect ? ' --expect-hash ' + st.expect : ''}`;
        assert.deepEqual([go.step, go.json, go.argv], [i, json, argv.map(map)], `${label}: the table's run`);
        const file = read(tsPath);
        const got: Answer = { code: ts.code, stdout: map(ts.stdout), stderr: map(ts.stderr), file: file === null ? null : norm(file) };
        if (RECORD) answers.push(got);
        else {
          const w = want?.runs[r - 1];
          assert.ok(w !== undefined, `${label}: no recorded answer`);
          assert.equal(got.code, w.code, `${label}: exit (recorded stderr ${JSON.stringify(w.stderr)}, ts ${JSON.stringify(got.stderr)})`);
          assert.equal(got.stdout, w.stdout, `${label}: stdout`);
          assert.equal(got.stderr, w.stderr, `${label}: stderr`);
          assert.equal(got.file, w.file, `${label}: written bytes`);
        }
        if (got.code !== 0) refusals++;
        compared++;
      }
    }
    assert.equal(r, runs.length, `${name}: runs`);
    if (!RECORD) assert.equal(want?.runs.length, runs.length, `${name}: recorded answers`);
  }
  if (RECORD) recordedPart('set');
  else assert.equal(golden.bases.length, table.bases.length, 'recorded bases');
  console.log(`G4 config: ${table.bases.length} bases × ${steps.length} steps → ${compared} runs ${RECORD ? 'recorded' : 'compared (exit, stdout, stderr, bytes)'}, ${refusals} refusals`);
});

/** A workspace tree read back: relative path → kind, mode and bytes (as a Go string, the root as <root>). */
function tree(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string, rel: string) => {
    for (const name of readdirSync(d).sort()) {
      const p = join(d, name);
      const st = statSync(p);
      const r = rel === '' ? name : rel + '/' + name;
      if (st.isDirectory()) {
        out[r] = `d ${(st.mode & 0o777).toString(8)}`;
        walk(p, r);
      } else out[r] = `f ${(st.mode & 0o777).toString(8)} ${norm(read(p)!)}`;
    }
  };
  walk(dir, '');
  return out;
}

test('G4: `pf init` leaves the recorded workspace tree and Cell file, and says the recorded text', { timeout: 300_000 }, async () => {
  let compared = 0;
  // the tree's modes were frozen under this umask
  const saved = process.umask(parseInt(table.umask, 8));
  try {
    for (const [ii, go] of table.init.entries()) {
      const kind = go.kind;
      const goBase = join(root, `c4-init-${kind}-go-x`);
      const base = sub(`c4-init-${kind}-ts-x`);
      /** Go's input as this side's: its base directory for Go's. */
      const toTs = (x: string) => expand(x).split(goBase).join(base);
      const ws = toTs(go.cwd);
      mkdirSync(ws);
      if (go.claude_md !== null) writeFileSync(join(ws, 'CLAUDE.md'), go.claude_md);
      const cfg = join(base, 'cli.toml');
      writeFileSync(cfg, toTs(go.cli_toml), { mode: 0o600 });
      const ts = await tsPf(go.argv.map(toTs), '', ws);
      const map = (x: string) => norm(x.split(base).join(goBase));
      const got: InitAnswer = { kind, code: ts.code, stdout: map(ts.stdout), stderr: map(ts.stderr), tree: tree(ws), cli_toml_after: map(read(cfg)!) };
      if (RECORD) golden.init.push(got);
      else {
        const w = golden.init[ii];
        assert.ok(w !== undefined && w.kind === kind, `${kind}: the golden's init case ${ii}`);
        assert.equal(got.code, w.code, `${kind}: exit ${w.stderr} / ${got.stderr}`);
        assert.equal(got.stdout, w.stdout, `${kind}: stdout`);
        assert.equal(got.stderr, w.stderr, `${kind}: stderr`);
        assert.deepEqual(got.tree, w.tree, `${kind}: workspace tree`);
        assert.equal(got.cli_toml_after, w.cli_toml_after, `${kind}: cli.toml`);
      }
      compared++;
    }
  } finally {
    process.umask(saved);
  }
  if (RECORD) recordedPart('init');
  else assert.equal(golden.init.length, table.init.length, 'recorded init cases');
  console.log(`G4 init: ${compared} cases ${RECORD ? 'recorded' : 'compared'}`);
});
