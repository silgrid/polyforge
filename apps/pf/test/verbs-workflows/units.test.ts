// units.test.ts — `pf workflows` pieces no recorded golden reaches
// (polyforge#286 dev.29 C7):
//   - TestW286AuthoringSkillStatesTheLintCodes and
//     TestWorkflowsSkillUsageGlobalJSONBeforeVerb (Go, rewritten): the
//     skills state check's lint codes, layout and high-risk keys exactly,
//     and the usable `pf [--json] workflows validate` form;
//   - path.Match for the authoring layout, laneFileKind;
//   - the cut release fallback (TS-SPLIT §9 C-4): with no station, a lane
//     named by name is refused with the station wording;
//   - simulate (D2e) refuses a path that is no lane directory.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { authoringLayout, inLayout, lintCodes, pathMatch } from '../../src/verbs/workflows/check.ts';
import { laneFileKind } from '../../src/verbs/workflows/common.ts';

const pkg = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const repo = join(pkg, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'c7-units-'));
test.after(() => rmSync(dir, { recursive: true, force: true }));

test('the authoring skill states check\'s lint codes, layout and high-risk keys (TestW286AuthoringSkillStatesTheLintCodes)', { timeout: 10_000 }, () => {
  const doc = readFileSync(join(repo, 'workflows', '_authoring', 'SKILL.md'), 'utf8');
  const head = '\n### Lint codes\n';
  const i = doc.indexOf(head);
  assert.ok(i >= 0, 'the skill carries a ### Lint codes table');
  const got = new Map<string, { severity: string; rule: string }>();
  let inTable = false;
  for (const line of doc.slice(i + head.length).split('\n')) {
    if (line.startsWith('#')) break;
    if (!line.startsWith('|')) {
      if (inTable) break;
      continue;
    }
    inTable = true;
    const cells = line.replace(/^\|+|\|+$/g, '').split('|').map((c) => c.trim().replace(/^`+|`+$/g, ''));
    if (cells[0] === 'Code' || cells[0]!.startsWith('---')) continue;
    assert.equal(cells.length, 4, line);
    got.set(cells[0]!, { severity: cells[1]!, rule: cells[2]! });
  }
  for (const [c, w] of lintCodes) assert.deepEqual(got.get(c), { severity: w.severity, rule: w.rule }, c);
  for (const c of got.keys()) assert.ok(lintCodes.has(c), `the skill names ${c}, which check never reports`);
  for (const p of authoringLayout) assert.ok(doc.includes('`' + p + '`'), `layout entry ${p}`);
  for (const k of ['hub.verbs', 'hub.attrs', 'resources.locks', 'exclusive', 'landing_lock', 'human_mergeable', 'waivable', 'fast_check_proof.command', 'facts_proof.command', 'access.network']) {
    assert.ok(doc.includes('`' + k + '`'), `high-risk key ${k}`);
  }
  const row = readFileSync(join(repo, 'skills', 'polyforge', 'SKILL.md'), 'utf8').split('\n').filter((l) => l.startsWith('| write a workflow')).pop() ?? '';
  assert.ok(row.includes('workflow editor') && row.includes('docs/bundles.md') && row.includes('pf workflows check'), row);
});

test('the doctor verb doc shows --json before the verb (TestWorkflowsSkillUsageGlobalJSONBeforeVerb)', { timeout: 10_000 }, () => {
  const p = 'skills/polyforge/verbs/doctor.md';
  const b = readFileSync(join(repo, p), 'utf8');
  b.split('\n').forEach((line, i) => {
    assert.ok(!(line.includes('pf workflows') && line.includes('[--json]')), `${p}:${i + 1} shows --json after the verb: ${line}`);
  });
  assert.ok(b.includes('pf [--json] workflows validate [--workspace <dir>] [<lane-dir>…]'), `${p} lacks the usable form`);
});

test('path.Match over the authoring layout: `*` never crosses a slash', { timeout: 10_000 }, () => {
  assert.ok(pathMatch('steps/*.md', 'steps/a.md'));
  assert.ok(pathMatch('steps/*.md', 'steps/.md'));
  assert.ok(!pathMatch('steps/*.md', 'steps/x/a.md'));
  assert.ok(!pathMatch('steps/*.md', 'steps/a.mdx'));
  assert.ok(pathMatch('README.md', 'README.md') && !pathMatch('README.md', 'READMEXmd'));
  assert.ok(inLayout('scripts/run.py') && !inLayout('scripts/sub/run.py') && !inLayout('notes.txt'));
  assert.deepEqual(['workflow.yaml', 'README.md', 'steps/a.md', 'steps/a/b.md', 'skills/s.md', 'fragments/f.md', 'tests/t.yaml', 'scripts/x/y.py', 'other'].map(laneFileKind),
    ['workflow', 'readme', 'step', 'other', 'skill', 'fragment', 'test', 'script', 'other']);
});

function pfBin(): string {
  const bin = join(dir, 'bin', 'pf');
  const r = spawnSync(process.execPath, [join(pkg, 'scripts', 'build.mjs'), '--outfile', bin], { cwd: pkg, encoding: 'utf8', env: { PATH: process.env.PATH! } });
  assert.equal(r.status, 0, r.stderr);
  return bin;
}

test('no station: a lane named by name is refused (no release fallback, C-4); simulate refuses a path that is no lane directory', { timeout: 60_000 }, () => {
  const bin = pfBin();
  const home = join(dir, 'home');
  mkdirSync(join(home, 'xdg'), { recursive: true });
  const cfg = join(dir, 'cli.toml');
  writeFileSync(cfg, '# empty\n');
  const env = { PATH: process.env.PATH!, HOME: home, XDG_CONFIG_HOME: join(home, 'xdg'), POLYFORGE_DATA_DIR: join(home, 'data'), PF_DAEMON_SOCKET: join(dir, 'none.sock') };
  // a release tree where Go would have fallen back: the TS pf never reads it
  mkdirSync(join(home, 'data', 'release', 'current', 'workflows', 'develop'), { recursive: true });
  const show = spawnSync(process.execPath, [bin, '--config', cfg, 'workflows', 'show', 'develop'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(show.stdout, '');
  assert.equal(show.stderr, 'pf: workflows show: no lane set — the station does not answer or names no workflows dir; start the station (the host\'s service manager runs it)\n');
  assert.equal(show.status, 1);
  const sim = spawnSync(process.execPath, [bin, '--config', cfg, 'workflows', 'simulate', 'x', '--auto'], { cwd: dir, encoding: 'utf8', env });
  assert.equal(sim.stderr, 'pf: workflows simulate: x is not a lane directory\n');
  assert.equal(sim.status, 1);
});
