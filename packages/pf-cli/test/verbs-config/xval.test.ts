// xval.test.ts — G4 for the config verbs (polyforge#286 dev.29 C4): the Go pf's `pf config set|unset|get|list|
// validate` and `pf init` — cli.Run's answers, frozen in conformance/tables/c4-config-xval-vectors.json from
// conformance/go/b2configxval at ac290ede (the tool is deleted with the Go pf) — against this package's `pf` (the
// kernel's run, in process), step by step over B2's bases and steps plus the --expect-hash precondition: the same
// exit code, the same stdout and stderr (paths mapped), and the same written bytes after every step. No station
// answers either side. Every path lives under one realpath'd temp root laid out as it was for Go, <root> in the
// table; the TS side writes its root as <root>, and the edited file's sha256 just before and just after a run as
// <sha:before> and <sha:after>, before comparing.

import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gotext } from '@polyforge/pf-core/config';
import { repoRoot, runPf } from './helpers.ts';
import { xvalText } from '../replay/allowed.ts';

interface Step {
  args: string[];
  stdin?: string;
  /** --expect-hash: 'current' (the file's own hash), 'stale', 'absent' */
  expect?: 'current' | 'stale' | 'absent';
}
/** One frozen Go run: stdout and stderr are Go's text before the xval rewrites; file is the edited file after it (null: absent). */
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

/** The registered allowed differences (conformance/allowed-diffs.json xval: A-C4-4, A-C4-5), applied to the Go side's text. */
const allowed = xvalText;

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

test('G4: TS `pf config set|unset` writes the Go pf\'s bytes and says the same, step by step', { timeout: 600_000 }, async () => {
  const wsA = sub('c4-wsa-x');
  sub('c4-wsb-x');
  symlinkSync(wsA, join(sub('c4-wsl-x'), 'link'));
  const steps = table.steps.map((st) => ({ ...st, args: st.args.map(expand) }));
  let compared = 0;
  let refusals = 0;
  for (const { base: name, text, runs } of table.bases) {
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
        assert.equal(ts.code, go.code, `${label}: exit (go stderr ${JSON.stringify(go.stderr)}, ts ${JSON.stringify(ts.stderr)})`);
        assert.equal(map(ts.stdout), allowed(go.stdout), `${label}: stdout`);
        assert.equal(map(ts.stderr), allowed(go.stderr), `${label}: stderr`);
        const file = read(tsPath);
        assert.equal(file === null ? null : norm(file), go.file, `${label}: written bytes`);
        if (go.code !== 0) refusals++;
        compared++;
      }
    }
    assert.equal(r, runs.length, `${name}: runs`);
  }
  console.log(`G4 config: ${table.bases.length} bases × ${steps.length} steps → ${compared} runs compared (exit, stdout, stderr, bytes), ${refusals} refusals agreed`);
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

test('G4: TS `pf init` leaves the Go pf\'s workspace tree and Cell file, and says the same', { timeout: 300_000 }, async () => {
  let compared = 0;
  // the tree's modes were frozen under this umask
  const saved = process.umask(parseInt(table.umask, 8));
  try {
    for (const go of table.init) {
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
      assert.equal(ts.code, go.code, `${kind}: exit ${go.stderr} / ${ts.stderr}`);
      assert.equal(map(ts.stdout), allowed(go.stdout), `${kind}: stdout`);
      assert.equal(map(ts.stderr), allowed(go.stderr), `${kind}: stderr`);
      assert.deepEqual(tree(ws), go.tree, `${kind}: workspace tree`);
      assert.equal(map(read(cfg)!), go.cli_toml_after, `${kind}: cli.toml`);
      compared++;
    }
  } finally {
    process.umask(saved);
  }
  console.log(`G4 init: ${compared} cases compared`);
});
