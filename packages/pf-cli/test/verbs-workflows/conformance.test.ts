// conformance.test.ts — G1 for `pf workflows show` and `validate`
// (polyforge#286 dev.29 C7): the dev.28 goldens under
// conformance/golden/workflows/ (show/<lane>.json: the five shipped lanes;
// validate/wfc-*.json: every contract-defect fixture), replayed against a
// bin/pf built from this tree the way test/conformance_workflows_test.go
// runs the pf under test: from the repository root, a hermetic --config,
// the root written <repo>; exit, stdout and stderr byte for byte.
// PF_RECORD_GOLDEN=1 rewrites show/<lane>.json from this tree's pf instead,
// in Go's encoding/json form (the Go suite reads the same files), so a merge
// can write them again on the merged tree.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repo = join(pkg, '..', '..');
const golden = join(repo, 'conformance', 'golden', 'workflows');
const dir = mkdtempSync(join(tmpdir(), 'c7-conf-'));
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

/** runConformance: the pf under test from the repository root, a hermetic config, no station. */
function runConformance(args: string[]): Golden {
  const home = join(dir, 'home');
  mkdirSync(home, { recursive: true });
  const cfg = join(dir, 'hermetic-cli.toml');
  writeFileSync(cfg, '# hermetic harness config: deliberately empty\n', { mode: 0o600 });
  const env = { PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), POLYFORGE_DATA_DIR: join(home, 'data'), TZ: 'UTC' };
  const r = spawnSync(process.execPath, [pfBin(), '--config', cfg, ...args], { cwd: repo, encoding: 'utf8', env });
  const norm = (s: string) => s.replaceAll(repo, '<repo>');
  return { argv: args, exit: r.status ?? -1, stdout: norm(r.stdout), stderr: norm(r.stderr) };
}

const RECORD = process.env.PF_RECORD_GOLDEN === '1';

/** Go's json.Encoder string form with SetEscapeHTML(false). */
function goQuote(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\r') out += '\\r';
    else if (ch === '\t') out += '\\t';
    else if (c < 0x20 || c === 0x2028 || c === 0x2029) out += '\\u' + c.toString(16).padStart(4, '0');
    else out += ch;
  }
  return out + '"';
}

function goldenText(g: Golden): string {
  const argv = g.argv.map((a) => '    ' + goQuote(a)).join(',\n');
  return `{\n  "argv": [\n${argv}\n  ],\n  "exit": ${g.exit},\n  "stdout": ${goQuote(g.stdout)},\n  "stderr": ${goQuote(g.stderr)}\n}\n`;
}

function check(rel: string, got: Golden): void {
  if (RECORD) {
    writeFileSync(join(golden, rel), goldenText(got));
    return;
  }
  const want = JSON.parse(readFileSync(join(golden, rel), 'utf8')) as Golden;
  assert.deepEqual(got.argv, want.argv, rel);
  assert.equal(got.stderr, want.stderr, `${rel}: stderr`);
  assert.equal(got.stdout, want.stdout, `${rel}: stdout`);
  assert.equal(got.exit, want.exit, `${rel}: exit`);
}

test('G1: `pf --json workflows show workflows/develop` is the dev.28 golden', { timeout: 60_000 }, () => {
  check('show/develop.json', runConformance(['--json', 'workflows', 'show', 'workflows/develop']));
});

test('G1: `pf --json workflows show` of the five shipped lanes (5/5)', { timeout: 60_000 }, () => {
  const lanes = readdirSync(join(golden, 'show')).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  assert.deepEqual(lanes, ['develop', 'epic', 'integrate', 'micro', 'release']);
  for (const lane of lanes) check(`show/${lane}.json`, runConformance(['--json', 'workflows', 'show', 'workflows/' + lane]));
});

test('G1: `pf --json workflows validate` of every wfc-* defect fixture (29/29)', { timeout: 120_000 }, () => {
  const bad = join('internal', 'common', 'workflow', 'testdata', 'bad');
  const names = readdirSync(join(repo, bad), { withFileTypes: true }).filter((e) => e.isDirectory() && e.name.startsWith('wfc-')).map((e) => e.name).sort();
  assert.equal(names.length, 29);
  for (const name of names) check(`validate/${name}.json`, runConformance(['--json', 'workflows', 'validate', join(bad, name)]));
});
