#!/usr/bin/env node
// A fake pf for workflows.test.ts: `pf --json workflows [validate|check|show|simulate]` and `pf --profile <cell> --json
// queue`, judged by markers in the lane files (WFG interface shapes, lanes/D26-dist/WFG/interface.md). It reads
// pf-workflows-fixture.json next to itself and logs every call to pf-workflows-calls.jsonl there.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = JSON.parse(readFileSync(join(here, 'pf-workflows-fixture.json'), 'utf8'));
const argv = process.argv.slice(2);
appendFileSync(join(here, 'pf-workflows-calls.jsonl'), `${JSON.stringify({ argv, cwd: process.cwd() })}\n`);

function out(doc, code = 0) {
  process.stdout.write(`${JSON.stringify(doc, null, 2)}\n`);
  process.exit(code);
}
function fail(message) {
  process.stderr.write(`pf: ${message}\n`);
  process.exit(1);
}

let profile;
if (argv[0] === '--profile') { profile = argv[1]; argv.splice(0, 2); }
if (argv[0] !== '--json') fail('fixture expects --json');
const args = argv.slice(1);
const flags = new Set(['--cwd', '--workspace', '--scenarios', '--scenario', '--project', '--status', '--limit', '--after']);
const flag = name => { const at = args.indexOf(name); return at >= 0 ? args[at + 1] : undefined; };
const positional = [];
for (let index = 0; index < args.length; index++) {
  if (flags.has(args[index])) index++;
  else if (!args[index].startsWith('--')) positional.push(args[index]);
}

const builtin = fixture.builtin;
const sha = data => createHash('sha256').update(data).digest('hex');
const lineOf = (text, marker) => text.split('\n').findIndex(line => line.includes(marker)) + 1;
const userRoot = ws => join(ws, '.polyforge', 'workflows');
const lanesIn = root => existsSync(root) ? readdirSync(root, { withFileTypes: true })
  .filter(entry => entry.isDirectory() && !entry.name.startsWith('_') && existsSync(join(root, entry.name, 'workflow.yaml')))
  .map(entry => entry.name).sort() : [];
const mirror = dir => /\/\.polyforge\/workflows\/[^/]+$/.test(dir);
const yamlOf = dir => { try { return readFileSync(join(dir, 'workflow.yaml'), 'utf8'); } catch { return undefined; } };
const stepsOf = text => [...(text ?? '').matchAll(/^\s*- id: (\S+)/gm)].map(match => match[1]);

function files(dir, prefix = '') {
  const rows = [];
  if (!existsSync(join(dir, prefix))) return rows;
  for (const entry of readdirSync(join(dir, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    const abs = join(dir, path);
    if (entry.isDirectory()) { rows.push(...files(dir, path)); continue; }
    const symlink = lstatSync(abs).isSymbolicLink();
    const kind = path === 'workflow.yaml' ? 'workflow' : path === 'README.md' ? 'readme' : path.startsWith('steps/') ? 'step' :
      path.startsWith('skills/') ? 'skill' : path.startsWith('fragments/') ? 'fragment' : path.startsWith('scripts/') ? 'script' :
      path.startsWith('tests/') ? 'test' : 'other';
    rows.push({ path, kind, size: symlink ? 0 : lstatSync(abs).size, sha256: symlink ? '' : sha(readFileSync(abs)), symlink });
  }
  return rows.sort((a, b) => a.path < b.path ? -1 : 1);
}

function judge(dir) {
  const name = basename(dir);
  const source = mirror(dir) ? 'workspace' : 'builtin';
  const text = yamlOf(dir);
  const file = join(dir, 'workflow.yaml');
  const errors = [];
  if (text === undefined) errors.push({ code: 'WFC-110', file, message: 'no workflow.yaml' });
  else {
    if (text.includes('BROKEN')) errors.push({ code: 'WFC-150', file, line: lineOf(text, 'BROKEN'), path: 'steps[0]', message: 'broken fixture' });
    if (source === 'workspace' && existsSync(join(builtin, name, 'workflow.yaml'))) {
      errors.push({ code: 'WFC-122', file, line: lineOf(text, 'name:'), path: 'name', message: `a built-in lane is named ${name}` });
    }
  }
  return { name, dir, source, ok: !errors.length, errors };
}

if (fixture.unavailable) fail('no built-in lane root');

if (args[0] === 'queue') {
  const items = fixture.queue?.[`${profile}/${flag('--project')}/${flag('--status')}`] ?? [];
  out({ items, next_cursor: '', total: items.length });
}
if (args[0] !== 'workflows') fail(`fixture does not know ${args[0]}`);
const verb = positional[1];

if (verb === undefined) {
  const ws = flag('--cwd');
  if (fixture.daemonDown) out({ workflows_dir: '', daemon_reachable: false, reason: 'the daemon is not reachable', workspace: ws ?? null,
    projects: [], write_capable: false, write_reason: '', bundles: [], bundle_errors: [] });
  const bundles = [];
  for (const name of lanesIn(builtin)) bundles.push({ name, source: 'builtin', dir: join(builtin, name) });
  for (const name of ws ? lanesIn(userRoot(ws)) : []) {
    if (!existsSync(join(builtin, name))) bundles.push({ name, source: 'workspace', dir: join(userRoot(ws), name) });
  }
  out({ workflows_dir: builtin, daemon_reachable: true, reason: '', workspace: ws ?? null, projects: [], write_capable: true, write_reason: '',
    bundles: bundles.map(({ name, source, dir }) => {
      const text = yamlOf(dir) ?? '';
      return { name, source, description: /^description: (.*)$/m.exec(text)?.[1] ?? '', defaults: { model_candidates: [] },
        steps: stepsOf(text).map(id => ({ id })) };
    }), bundle_errors: [] });
}

if (verb === 'validate') {
  const ws = flag('--workspace');
  const dirs = positional.slice(2);
  const lanes = dirs.length ? dirs.map(judge) : [...lanesIn(builtin).map(name => judge(join(builtin, name))),
    ...lanesIn(userRoot(ws)).map(name => judge(join(userRoot(ws), name)))];
  const ok = lanes.every(lane => lane.ok);
  out({ ok, contract: 1, ...(ws ? { workspace: ws, lane_set: builtin, user_lanes: userRoot(ws) } : {}), lanes }, ok ? 0 : 1);
}

if (verb === 'check') {
  const dir = positional[2];
  const lane = judge(dir);
  const text = yamlOf(dir) ?? '';
  const findings = [];
  const review = [];
  if (!lane.ok) findings.push({ code: 'WFL-100', file: join(dir, 'workflow.yaml'), message: `${lane.errors.length} contract error(s)`, severity: 'error', rule: 'load' });
  else {
    if (text.includes('LINTERR')) findings.push({ code: 'WFL-191', file: join(dir, 'workflow.yaml'), line: lineOf(text, 'LINTERR'),
      path: 'steps[0].budget', message: 'step has no budget.wall_minutes', severity: 'error', rule: 'S10' });
    if (!existsSync(join(dir, 'tests'))) findings.push({ code: 'WFL-164', file: join(dir, 'workflow.yaml'),
      message: 'the lane requires acceptance and has no test scenario', severity: 'warning', rule: 'S6' });
    for (const row of files(dir).filter(row => row.kind === 'script')) {
      review.push({ kind: 'script', file: join(dir, row.path), path: row.path, sha256: row.sha256, size: row.size, referenced_by: [] });
    }
    if (text.includes('hub:')) review.push({ kind: 'key', key: 'hub.verbs', step: stepsOf(text)[0] ?? '', file: join(dir, 'workflow.yaml'),
      line: lineOf(text, 'hub:'), path: 'steps[0].hub.verbs', value: 'wrap' });
  }
  const ok = !findings.some(finding => finding.severity === 'error');
  out({ ok, contract: 1, profile: 'authoring', ...(flag('--cwd') ? { workspace: flag('--cwd') } : {}),
    lanes: [{ name: lane.name, dir, source: lane.source, ok, errors: findings, review, scenarios: existsSync(join(dir, 'tests')) ? join(dir, 'tests') : '' }] },
  ok ? 0 : 1);
}

if (verb === 'show') {
  const target = positional[2];
  const ws = flag('--cwd');
  let dir = target;
  if (!target.includes('/')) {
    dir = existsSync(join(builtin, target)) ? join(builtin, target) : ws && existsSync(join(userRoot(ws), target)) ? join(userRoot(ws), target) : '';
    if (!dir) fail(`no lane named ${target}`);
  }
  const lane = judge(dir);
  const text = yamlOf(dir) ?? '';
  const shared = join(builtin, '_shared');
  out({ contract: 1, workflows_dir: builtin, workspace: ws ?? null, projects: [], reason: '', name: lane.name, dir, source: lane.source,
    shared, ok: lane.ok, errors: lane.errors, description: /^description: (.*)$/m.exec(text)?.[1] ?? '', acceptance: 'required',
    exclusive: false, max_rewinds: 0, uncounted_rewinds: null, landing_lock: null, epic: false, children_branch: '', resume_reset: '',
    defaults: { model_candidates: [], tiers: {}, effective: {} },
    steps: stepsOf(text).map((id, index) => {
      const own = join(dir, 'steps', `${id}.md`);
      const common = join(shared, 'steps', `${id}.md`);
      const definition = existsSync(own) ? { file: own, from: 'lane' } : existsSync(common) ? { file: common, from: 'shared' } : { file: own, from: 'missing' };
      const skillName = new RegExp(`- id: ${id}\\n\\s+skill: (\\S+)`).exec(text)?.[1];
      const skill = skillName ? { name: skillName, file: join(shared, 'skills', `${skillName}.md`), from: 'shared', description: '', commands: [] } : null;
      return { id, index, gate: false, on_fail: '', waivable: false, skippable: false, rewind_only: false, protected_stop: false,
        human_mergeable: false, model_tier: '', model_candidates: [], tier_candidates: [], budget: { wall_minutes: 30, tool_minutes: 0 },
        resources: { admission: '', locks: [] }, hub: { verbs: [], attrs: [], allowed: [] }, wrap_attrs: [], fast_check_proof: null,
        facts_proof: null, params: {}, vars: {}, definition, skill, host_effective: { models: [], from: '' }, effective: {}, skip: {}, by: {},
        param_values: {} };
    }),
    files: files(dir) });
}

if (verb === 'simulate') {
  const dir = positional[2];
  const scenario = flag('--scenario');
  const auto = args.includes('--auto');
  if (!scenario && !auto) fail('simulate needs --scenario or --auto');
  if (fixture.simulateCrash) fail('the lane does not load');
  const steps = stepsOf(yamlOf(dir));
  const run = (name, file, autoKind, ok) => ({ name, file, auto: autoKind, ok, error: '', final: 'completed', steps, asks: 0, rewinds: 0,
    timeline: [...steps.flatMap((step, index) => [{ seq: index * 2 + 1, kind: 'step_start', step, round: 1, resume: false },
      { seq: index * 2 + 2, kind: 'handoff', step, status: 'done' }]), { seq: steps.length * 2 + 1, kind: 'wrap', step: '', status: 'completed' }],
    expect: ok ? null : { final: 'blocked' }, mismatches: ok ? [] : ['final: want blocked, got completed'] });
  const scenarios = [];
  if (scenario) {
    const list = lstatSync(scenario).isDirectory() ? readdirSync(scenario).filter(name => name.endsWith('.yaml')).sort().map(name => join(scenario, name)) : [scenario];
    for (const file of list) scenarios.push(run(basename(file, '.yaml'), file, '', !readFileSync(file, 'utf8').includes('EXPECTFAIL')));
  }
  if (auto) scenarios.push(run('auto:all-green', '', 'all-green', true));
  const ok = scenarios.every(item => item.ok);
  out({ ok, contract: 1, lane: basename(dir), dir, source: mirror(dir) ? 'workspace' : '', scenarios }, ok ? 0 : 1);
}

fail(`fixture does not know workflows ${verb}`);
