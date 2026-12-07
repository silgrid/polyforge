// simulate.test.ts — G1 / trajectory for `pf workflows simulate` (polyforge#286 dev.29 D2e; plan-test R3 ①): the
// dev.28 goldens conformance/golden/workflows/simulate/<lane>.json (`pf --json workflows simulate workflows/<lane>
// --auto`, the five shipped lanes: 42 scenarios, 1059 timeline events) replayed against a bin/pf built from this tree
// the way test/conformance_workflows_test.go runs the pf under test: from the repository root, a hermetic --config
// and home (a subprocess with a closed environment), the root written <repo>; exit, stdout and stderr byte for byte.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repo = join(pkg, '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows', 'simulate');
const dir = mkdtempSync(join(tmpdir(), 'd2e-sim-cli-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

interface Golden {
  argv: string[];
  exit: number;
  stdout: string;
  stderr: string;
}

let bin = '';
function pfBin(): string {
  if (bin === '') {
    bin = join(dir, 'bin', 'pf');
    const r = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
    assert.equal(r.status, 0, r.stderr);
  }
  return bin;
}

/** The pf under test from cwd, a hermetic config and home, no station. */
function runPf(cwd: string, args: string[]): Golden {
  const home = join(dir, 'home');
  mkdirSync(join(home, 'xdg'), { recursive: true });
  const cfg = join(dir, 'hermetic-cli.toml');
  writeFileSync(cfg, '# hermetic harness config: deliberately empty\n', { mode: 0o600 });
  const env = {
    PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), POLYFORGE_DATA_DIR: join(home, 'data'),
    PF_DAEMON_SOCKET: join(dir, 'none.sock'), TMPDIR: join(dir, 'tmp'), TZ: 'UTC',
  };
  mkdirSync(env.TMPDIR, { recursive: true });
  const r = spawnSync(process.execPath, [pfBin(), '--config', cfg, ...args], { cwd, encoding: 'utf8', env, maxBuffer: 64 << 20 });
  const norm = (s: string) => s.replaceAll(repo, '<repo>');
  return { argv: args, exit: r.status ?? -1, stdout: norm(r.stdout), stderr: norm(r.stderr) };
}

test('G1: `pf --json workflows simulate workflows/<lane> --auto` of the five shipped lanes (5/5, 42 scenarios, 1059 events)', { timeout: 300_000 }, () => {
  const lanes = readdirSync(golden).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(lanes, ['develop', 'epic', 'integrate', 'micro', 'release']);
  let scenarios = 0;
  let events = 0;
  for (const lane of lanes) {
    const rel = `${lane}.json`;
    const want = JSON.parse(readFileSync(join(golden, rel), 'utf8')) as Golden;
    const got = runPf(repo, ['--json', 'workflows', 'simulate', 'workflows/' + lane, '--auto']);
    assert.deepEqual(got.argv, want.argv, rel);
    assert.equal(got.stderr, want.stderr, `${rel}: stderr`);
    assert.equal(got.stdout, want.stdout, `${rel}: stdout`);
    assert.equal(got.exit, want.exit, `${rel}: exit`);
    const doc = JSON.parse(got.stdout) as { scenarios: { timeline: unknown[] }[] };
    scenarios += doc.scenarios.length;
    for (const s of doc.scenarios) events += s.timeline.length;
  }
  assert.deepEqual({ scenarios, events }, { scenarios: 42, events: 1059 });
  // the runs left no temporary capsule behind
  assert.deepEqual(readdirSync(join(dir, 'tmp')).filter((n) => n.startsWith('pf-simulate-')), []);
});

test('refusals: no lane directory, no scenarios, a lane that does not load, a foreign flag — exit 1, no document', { timeout: 120_000 }, () => {
  const lane = join(dir, 'broken');
  mkdirSync(lane, { recursive: true });
  writeFileSync(join(lane, 'workflow.yaml'), 'contract: 1\nname: broken\ndescription: a lane\nsteps:\n  - id: a\n    nope: 1\n');
  for (const c of [
    { args: ['workflows', 'simulate', join(repo, 'workflows', 'develop')], want: 'pf: workflows simulate: name the scenarios to run: --scenario <file|dir>, --auto, or both\n' },
    { args: ['workflows', 'simulate'], want: 'pf: workflows simulate: name one lane directory, got 0 argument(s)\n' },
    { args: ['workflows', 'simulate', 'nowhere', '--auto'], want: 'pf: workflows simulate: nowhere is not a lane directory\n' },
    { args: ['workflows', 'simulate', lane, '--auto'], want: 'WFC-111' },
    { args: ['workflows', 'simulate', join(repo, 'workflows', 'develop'), '--scenario', join(dir, 'nowhere.yaml')], want: `pf: workflows simulate: --scenario ${join(dir, 'nowhere.yaml')}: stat ${join(dir, 'nowhere.yaml')}: no such file or directory\n` },
    { args: ['workflows', 'simulate', join(repo, 'workflows', 'develop'), '--auto', '--cwd', dir], want: 'pf: workflows simulate: --cwd belongs to another `pf workflows` subcommand (see `pf help workflows`)\n' },
  ]) {
    const r = runPf(dir, c.args);
    assert.equal(r.exit, 1, `${c.args.join(' ')}: ${r.stderr}`);
    assert.equal(r.stdout, '', c.args.join(' '));
    if (c.want.endsWith('\n')) assert.equal(r.stderr, c.want, c.args.join(' '));
    else assert.ok(r.stderr.includes(c.want), `${c.args.join(' ')}: ${r.stderr}`);
  }
});

test('a scenario file that does not load is a failed entry; an expect that does not hold exits 1 with the document', { timeout: 120_000 }, () => {
  const tests = join(dir, 'scenarios');
  mkdirSync(tests, { recursive: true });
  writeFileSync(join(tests, 'a-bad.yaml'), 'scirpt: {}\n');
  writeFileSync(join(tests, 'b-green.yaml'), 'expect:\n  final: completed\n');
  writeFileSync(join(tests, 'c-wrong.yaml'), 'script:\n  review: [{fail: red}]\nexpect:\n  rewinds: 0\n');
  const r = runPf(dir, ['--json', 'workflows', 'simulate', join(repo, 'workflows', 'develop'), '--scenario', tests]);
  assert.equal(r.exit, 1, r.stderr);
  assert.equal(r.stderr, 'pf: workflows simulate: 2 of 3 scenario(s) failed — see the report above\n');
  const doc = JSON.parse(r.stdout) as { ok: boolean; scenarios: { name: string; ok: boolean; error: string; mismatches: string[]; final: string }[] };
  assert.equal(doc.ok, false);
  assert.deepEqual(doc.scenarios.map((s) => [s.name, s.ok, s.final]), [['a-bad', false, ''], ['b-green', true, 'completed'], ['c-wrong', false, 'completed']]);
  assert.match(doc.scenarios[0]!.error, /^the scenario does not load: .*a-bad\.yaml: .*scirpt/s);
  assert.deepEqual(doc.scenarios[2]!.mismatches, ['rewinds: want 0, got 1']);
});
