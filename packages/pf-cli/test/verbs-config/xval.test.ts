// xval.test.ts — G4 for the config verbs (polyforge#286 dev.29 C4): the Go pf's `pf config set|unset|get|list|
// validate` and `pf init` (cli.Run inside B2's conformance/go/b2configxval, built per run with GOWORK=off and
// B2's webui overlay) against this package's `pf` (the kernel's run, in process), step by step over B2's
// bases and steps plus the --expect-hash precondition: the same exit code, the same stdout and stderr (paths
// mapped), and the same written bytes after every step. No station answers either side.

import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { gotext } from '@polyforge/pf-core/config';
import { run } from '../../src/kernel/index.ts';
import { Sink, repoRoot } from '../kernel/helpers.ts';

const goBin = spawnSync('go', ['version'], { encoding: 'utf8' }).status === 0;
const made: string[] = [];
const tmp = (p: string) => {
  const d = mkdtempSync(join(tmpdir(), p));
  made.push(d);
  return d;
};
after(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

const root = tmp('c4-xv-');
const env: Record<string, string> = {
  PATH: process.env.PATH ?? '',
  HOME: join(root, 'home'),
  XDG_CONFIG_HOME: join(root, 'xdg'),
  POLYFORGE_DATA_DIR: join(root, 'data'),
  PF_DAEMON_SOCKET: join(root, 'data', 'no-daemon.sock'),
  TMPDIR: tmpdir(),
};
for (const d of [env.HOME!, env.XDG_CONFIG_HOME!, env.POLYFORGE_DATA_DIR!]) mkdirSync(d, { recursive: true });
let tool = '';

before(() => {
  if (!goBin) return;
  const dir = tmp('c4-xbin-');
  const stub = join(dir, 'embed_stub.go');
  writeFileSync(stub, 'package webui\n\nimport (\n\t"io/fs"\n\t"testing/fstest"\n)\n\n// Dist is the cross-test build\'s stand-in for the embedded console.\nfunc Dist() (fs.FS, error) {\n\treturn fstest.MapFS{"index.html": &fstest.MapFile{Data: []byte("stub")}}, nil\n}\n');
  writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ Replace: { [resolve(repoRoot, 'webui', 'embed.go')]: stub } }));
  tool = join(dir, 'b2configxval');
  const r = spawnSync('go', ['build', '-overlay', join(dir, 'overlay.json'), '-o', tool, './conformance/go/b2configxval'], {
    cwd: repoRoot, env: { ...process.env, GOWORK: 'off' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, `go build b2configxval: ${r.stderr}`);
});

interface Ran {
  code: number;
  stdout: string;
  stderr: string;
}

/** The Go pf: cli.Run in the b2configxval process. */
function goPf(args: string[], stdin: string, cwd: string): Ran {
  const r = spawnSync(tool, [], { input: JSON.stringify([{ op: 'pf', args, stdin }]), env, cwd, encoding: 'utf8', maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, `b2configxval: ${r.stderr}`);
  const [a] = JSON.parse(r.stdout) as { code: number; stdout: string; stderr: string }[];
  return { code: a!.code, stdout: allowed(unquoteGo(a!.stdout)), stderr: allowed(unquoteGo(a!.stderr)) };
}

/** strconv.Unquote of a %q string (\\xHH bytes kept: the result is a Go string, invalid UTF-8 escaped as pf-core's gotext does). */
function unquoteGo(q: string): string {
  const bytes: number[] = [];
  const esc: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '\\': 92, '"': 34, "'": 39 };
  for (let i = 1; i < q.length - 1; i++) {
    const c = q[i]!;
    if (c !== '\\') {
      bytes.push(...Buffer.from(String.fromCodePoint(q.codePointAt(i)!), 'utf8'));
      if (q.codePointAt(i)! > 0xffff) i++;
      continue;
    }
    const e = q[++i]!;
    if (e in esc) bytes.push(esc[e]!);
    else if (e === 'x') bytes.push(parseInt(q.slice(i + 1, (i += 2) + 1), 16));
    else if (e === 'u' || e === 'U') {
      const n = e === 'u' ? 4 : 8;
      bytes.push(...Buffer.from(String.fromCodePoint(parseInt(q.slice(i + 1, i + 1 + n), 16)), 'utf8'));
      i += n;
    } else if (/[0-7]/.test(e)) {
      bytes.push(parseInt(q.slice(i, i + 3), 8));
      i += 2;
    } else throw new Error(`unquoteGo: bad escape \\${e} in ${q}`);
  }
  return gotext.decodeGoString(Buffer.from(bytes));
}

/** The TS pf: the kernel's run, in process (process.env swapped for the run: pf-core's config reads it). */
async function tsPf(args: string[], stdin: string, cwd: string): Promise<Ran> {
  const saved = { ...process.env };
  for (const k of Object.keys(process.env)) delete process.env[k];
  Object.assign(process.env, env);
  const out = new Sink();
  const err = new Sink();
  const input = Buffer.from(stdin);
  try {
    const code = await run(args, { stdin: { readAll: () => input }, stdout: out, stderr: err, env: { ...env }, cwd });
    return { code, stdout: gotext.decodeGoString(Buffer.concat(out.chunks)), stderr: gotext.decodeGoString(Buffer.concat(err.chunks)) };
  } finally {
    for (const k of Object.keys(process.env)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

/**
 * The registered allowed differences (handoff §4), applied to the Go side's text: the TS pf has no
 * --expect-state (TS-SPLIT §9.1 K-3) and no `config workspace|reload|migrate` subcommands (K-2, M5, D6).
 */
export const GO_TEXT_ALLOWED: readonly (readonly [string, string])[] = [
  ['(only --expect-hash, --expect-state, --workspace and --cwd)', '(only --expect-hash, --workspace and --cwd)'],
  ['creating it needs --expect-hash absent (or an --expect-state whose file_sha256 is null)', 'creating it needs --expect-hash absent'],
  ['(get, set, unset, list, workspace, validate, reload, migrate)', '(get, set, unset, list, validate)'],
];
const allowed = (x: string) => GO_TEXT_ALLOWED.reduce((t, [go, ts]) => t.split(go).join(ts), x);

const read = (p: string) => {
  try {
    return readFileSync(p).toString('latin1');
  } catch {
    return '<absent>';
  }
};
const sha = (p: string) => createHash('sha256').update(readFileSync(p)).digest('hex');

interface Step {
  args: string[];
  stdin?: string;
  /** --expect-hash: 'current' (the file's own hash), 'stale', 'absent' */
  expect?: 'current' | 'stale' | 'absent';
}

test('G4: Go and TS `pf config set|unset` write the same bytes and say the same, step by step', { skip: !goBin && 'go is not on PATH', timeout: 600_000 }, async () => {
  const wsA = tmp('c4-wsa-');
  const wsB = tmp('c4-wsb-');
  const wsLink = join(tmp('c4-wsl-'), 'link');
  symlinkSync(wsA, wsLink);
  const bases: Record<string, string> = {
    empty: '',
    fresh: 'server = "http://hub:1"\n',
    commented: `# operator notes\n\nserver = "http://hub:1" # trailing\n# keep\nuser_id = "u"\n\n[workspace."${wsA}"]\nprojects = ["alpha"]   # mine\n\n[daemon]\n# knobs\nstep_timeout = "45m"\n\n\n[summarize]\nmodels = [\n  "pi:m-a",\n  "claude:m-b", # c\n]\n# summarize comment\n`,
    crlf: `server = "http://hub:1"\r\n[daemon]\r\nmax_concurrent_jobs = 2\r\n`,
    nonl: `server = "http://hub:1"\n[workspace."${wsA}"]\nprojects = ["alpha"]`,
    invalid: 'server = "http://hub:1"\nuser_id = "a\udcffb"\n# \udcfe comment\n',
  };
  const s = (...args: string[]): Step => ({ args });
  const steps: Step[] = [
    s('set', 'server', 'http://new:2'),
    s('set', 'user_id', 'usr "q" \\ é '),
    s('set', 'claude_bin', '/opt/claude'),
    { args: ['set', 'api_key'], stdin: 'k_secret\n' },
    { args: ['set', 'api_key'], stdin: '\n' },
    s('set', 'api_key', 'argv-key'),
    s('set', '[daemon] step_timeout', '1h'),
    s('set', 'max_concurrent_jobs', ' 6 '),
    s('set', 'bar_load_threshold', '7.5'),
    s('set', 'ask_auto_reply_enabled', 'false'),
    s('set', 'transient_error_patterns', '["\\\\b402\\\\b", "over quota", "tab\\there"]'),
    s('set', 'model_error_patterns', '[]'),
    s('set', 'agent_language', 'zh-CN'),
    s('set', `[workspace."${wsA}"]`, 'projects=alpha, beta'),
    s('set', `[workspace."${wsB}"]`, 'projects=gamma'),
    s('set', 'memory_policy.default.record', '["note, with comma", "两个"]', '--workspace', wsA),
    s('set', 'memory_policy.alpha.skip', '[]', '--cwd', wsA),
    s('set', 'memory_policy.default.skip', '["x"]', '--workspace', wsA),
    s('set', 'memory_policy.default.skip', '["x"]'),
    s('set', 'summarize.models', 'pi:a, claude:b'),
    s('set', 'summarize.language', ' English '),
    s('set', 'summarize.interval_sec', '30'),
    s('set', 'step_tiers.default', ' ["pi:prov/main", " claude : sonnet : high "]'),
    s('set', 'step_tiers.cheap', '["pi:flash:low"]'),
    s('set', 'step_timeout', 'soon'),
    s('set', 'max_concurrent_jobs', '0'),
    s('set', 'step_tiers.default', '["gpt"]'),
    s('set', `[workspace."${wsLink}"]`, 'projects=alpha'),
    s('set', 'server', 'http://x:3', '--workspace', wsA),
    s('set', 'server', 'a', 'b'),
    s('set', 'nosuch', 'v'),
    s('set', 'server', '--bogus'),
    s('get', 'server'),
    s('get', 'api_key'),
    s('get', 'step_timeout'),
    s('get', 'transient_error_patterns'),
    s('get', 'max_concurrent_tasks'),
    s('get', `[workspace."${wsA}"]`),
    s('get', 'summarize.models'),
    s('list'),
    s('validate'),
    { args: ['set', 'user_id', 'pinned'], expect: 'current' },
    { args: ['set', 'user_id', 'stale'], expect: 'stale' },
    { args: ['unset', 'user_id'], expect: 'stale' },
    { args: ['set', 'user_id', 'absent'], expect: 'absent' },
    s('unset', 'memory_policy.alpha.skip', '--workspace', wsA),
    s('unset', 'summarize.language'),
    s('unset', 'summarize.models'),
    s('unset', 'step_tiers.default'),
    s('unset', '[daemon] step_timeout'),
    s('unset', 'transient_error_patterns'),
    s('unset', `[workspace."${wsB}"]`),
    s('unset', 'user_id'),
    s('unset', 'absent_key'),
    s('unset', 'a', 'b'),
    s('set', 'operator_agent_dir', '/nonexistent/agent'),
    s('unset', 'step_tiers.cheap'),
    s('unset', 'summarize.interval_sec'),
    s('unset', 'memory_policy.default.record', '--workspace', wsA),
    s('unset', 'memory_policy.default.skip', '--workspace', wsA),
    s('unset', `[workspace."${wsA}"]`),
    s('list'),
    s('validate'),
  ];
  let compared = 0;
  let refusals = 0;
  for (const [name, text] of Object.entries(bases)) {
    const dir = tmp(`c4-x-${name}-`);
    const goPath = join(dir, 'go', 'cli.toml');
    const tsPath = join(dir, 'ts', 'cli.toml');
    mkdirSync(join(dir, 'go'));
    mkdirSync(join(dir, 'ts'));
    if (name !== 'empty') {
      writeFileSync(goPath, gotext.encodeGoString(text), { mode: 0o600 });
      writeFileSync(tsPath, gotext.encodeGoString(text), { mode: 0o600 });
    }
    for (const st of steps) {
      for (const json of st.args[0] === 'get' || st.args[0] === 'list' || st.expect === 'stale' ? [false, true] : [false]) {
        const tail = (path: string): string[] => {
          const a = [...st.args];
          if (st.expect === 'current') a.push('--expect-hash', readFileSyncSafe(path) === null ? 'absent' : sha(path));
          if (st.expect === 'stale') a.push('--expect-hash', '0'.repeat(64));
          if (st.expect === 'absent') a.push('--expect-hash', 'absent');
          return [...(json ? ['--json'] : []), '--config', path, 'config', ...a];
        };
        const go = goPf(tail(goPath), st.stdin ?? '', dir);
        const ts = await tsPf(tail(tsPath), st.stdin ?? '', dir);
        const label = `${name}: ${json ? '--json ' : ''}${st.args.join(' ')}${st.expect ? ' --expect-hash ' + st.expect : ''}`;
        const map = (x: string) => x.split(tsPath).join(goPath).split(join(dir, 'ts')).join(join(dir, 'go'));
        assert.equal(ts.code, go.code, `${label}: exit (go stderr ${JSON.stringify(go.stderr)}, ts ${JSON.stringify(ts.stderr)})`);
        assert.equal(map(ts.stdout), go.stdout, `${label}: stdout`);
        assert.equal(map(ts.stderr), go.stderr, `${label}: stderr`);
        assert.equal(read(tsPath), read(goPath), `${label}: written bytes`);
        if (go.code !== 0) refusals++;
        compared++;
      }
    }
  }
  console.log(`G4 config: ${Object.keys(bases).length} bases × ${steps.length} steps → ${compared} runs compared (exit, stdout, stderr, bytes), ${refusals} refusals agreed`);
});

function readFileSyncSafe(p: string): Buffer | null {
  try {
    return readFileSync(p);
  } catch {
    return null;
  }
}

/** A workspace tree read back: relative path → kind, mode and bytes. */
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
      } else out[r] = `f ${(st.mode & 0o777).toString(8)} ${readFileSync(p).toString('latin1')}`;
    }
  };
  walk(dir, '');
  return out;
}

test('G4: Go and TS `pf init` leave the same workspace tree and Cell file, and say the same', { skip: !goBin && 'go is not on PATH', timeout: 300_000 }, async () => {
  let compared = 0;
  for (const kind of ['unmapped', 'mapped', 'claude-notes', 'json']) {
    const pair: Record<string, { ws: string; cfg: string }> = {};
    for (const side of ['go', 'ts']) {
      const base = tmp(`c4-init-${kind}-${side}-`);
      const ws = join(base, 'ws');
      mkdirSync(ws);
      if (kind === 'claude-notes') writeFileSync(join(ws, 'CLAUDE.md'), '# my notes\n');
      const cfg = join(base, 'cli.toml');
      writeFileSync(cfg, `server = "http://hub:1"\n` + (kind === 'unmapped' ? '' : `\n[workspace."${ws}"]\nprojects = ["alpha"]\n`), { mode: 0o600 });
      pair[side] = { ws, cfg };
    }
    const args = (side: string) => [...(kind === 'json' ? ['--json'] : []), '--config', pair[side]!.cfg, 'init', pair[side]!.ws];
    const go = goPf(args('go'), '', pair.go!.ws);
    const ts = await tsPf(args('ts'), '', pair.ts!.ws);
    const map = (x: string) => x.split(dirnameOf(pair.ts!.ws)).join(dirnameOf(pair.go!.ws));
    assert.equal(ts.code, go.code, `${kind}: exit ${go.stderr} / ${ts.stderr}`);
    assert.equal(map(ts.stdout), go.stdout, `${kind}: stdout`);
    assert.equal(map(ts.stderr), go.stderr, `${kind}: stderr`);
    assert.deepEqual(tree(pair.ts!.ws), tree(pair.go!.ws), `${kind}: workspace tree`);
    assert.equal(map(read(pair.ts!.cfg)), read(pair.go!.cfg), `${kind}: cli.toml`);
    compared++;
  }
  console.log(`G4 init: ${compared} cases compared`);
});

function dirnameOf(p: string): string {
  return p.slice(0, p.lastIndexOf('/'));
}
