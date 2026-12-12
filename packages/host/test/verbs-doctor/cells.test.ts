// cells.test.ts — the doctor over every Cell and the per-Cell harness facts
// (polyforge#286 dev.29 C8; ports internal/polyforge/cli/
// w85_doctor_harnesses_test.go, w20_doctor_cells_test.go,
// w20_doctor_default_only_test.go, w20_doctor_mapping_test.go, same names).
// `cells.<cell>.harnesses` is the shape the black-box suite and the
// workstation's account page read: asserted field by field.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { deadSocket, doctorJSON, fakeStation, find, runPf, Temps, writeLane, type DoctorDoc } from './helpers.ts';

const t = new Temps();
const saved = { ...seams };
afterEach(async () => {
  Object.assign(seams, saved);
  await t.cleanup();
});
const T = { timeout: 60_000 };

const hostFacts = () => {
  seams.lookPath = () => (name) => '/usr/bin/' + name;
  seams.probePython = () => async () => '3.12.3';
};

/** Go w85HarnessFacts: one Cell's harness facts, with undeclared fields the typed relay must drop (an older station's credential source among them). */
function harnessFacts(stepAgent: string, claudeConfig: string, piCredential: string, claudeToken: string, credentialsFile: string): Record<string, unknown> {
  return {
    pi: { bin: 'pi', found: false, config_root: stepAgent, credential: piCredential, source: '/old/source', source_kind: 'shared-default', note: 'sk-SENTINEL-W85-undeclared' },
    claude: {
      bin: 'claude',
      found: false,
      settings_env: { ANTHROPIC_AUTH_TOKEN: claudeToken, ANTHROPIC_API_KEY: 'unset', ANTHROPIC_BASE_URL: 'unset', CLAUDE_CONFIG_DIR: 'unset', BASH_DEFAULT_TIMEOUT_MS: 'unset', BASH_MAX_TIMEOUT_MS: 'unset' },
      settings_permissions: { deny: 1, ask: 0 },
      harness_dirs: { step_agent: { path: stepAgent, exists: true }, claude_config: { path: claudeConfig, exists: true } },
      config_root: claudeConfig,
      credentials_file: credentialsFile,
    },
  };
}

/** Go w85HostFixture: a Host (default) with Cells beta, gamma (execution disabled; both files keep a retired [model] source) and delta (invalid), one station answering per X-PF-Profile. */
async function w85Host() {
  const root = t.dir('c8-w85-');
  const xdg = join(root, 'xdg');
  const cfgDir = join(xdg, 'polyforge');
  const data = join(root, 'data');
  const [wsD, wsB, wsG] = ['wsd', 'wsb', 'wsg'].map((d) => join(root, d));
  const gammaSource = join(root, 'gamma-src');
  for (const d of [cfgDir, join(data, 'cells', 'default', 'step-agent'), wsD, wsB, wsG, gammaSource]) mkdirSync(d, { recursive: true });
  writeFileSync(join(gammaSource, 'auth.json'), '{}');
  const wf = join(root, 'lanes');
  writeLane(wf, 'develop', 'steps:\n  - { id: build }\n  - { id: review }\n  - { id: sync }\n  - { id: verification }\n  - { id: publish }\n  - { id: merge }\n');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of ['pf', 'git']) writeFileSync(join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const operatorClaude = join(root, 'home', '.claude');
  const rootOf = (p: string) => join(data, 'cells', p);
  const body = (profile: string, piCred: string, token: string, credFile: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({
      machine_id: 'm-w85-' + profile, workflows_dir: wf, command_path: bin, step_path: bin, env_names: ['HOME', 'PATH'], jobs: [],
      queue: { pending: 0, running: 0, max_concurrent: 1 }, reload: {},
      harnesses: harnessFacts(join(rootOf(profile), 'step-agent'), operatorClaude, piCred, token, credFile), ...extra,
    });
  const bodies: Record<string, string> = {
    default: body('default', 'set', 'set', 'absent'),
    beta: body('beta', 'unset', 'unset', 'present'),
    gamma: body('gamma', 'set', 'unset', 'absent', { execution_disabled: 'no workspace configured — add a [workspace."<path>"] mapping to this Cell\'s file and reload' }),
  };
  const st = await fakeStation(t, {
    status: (profile) => bodies[profile === '' ? 'default' : profile],
    hub: ({ path }) => {
      if (path === '/api/v1/projects' || path === '/api/v1/work-items') return { body: '{"items":[]}' };
      if (/\/ready-queue$/.test(path)) return { body: '{"project":"p","items":[],"running":[],"paused":[]}' };
      return { body: '{}' };
    },
  });
  writeFileSync(join(cfgDir, 'cli.toml'), `server = "http://hub-d.invalid"\napi_key = "k"\ndaemon_socket = "${st.socket}"\n\n[workspace."${wsD}"]\nprojects = ["dproj"]\n`);
  writeFileSync(join(cfgDir, 'cli-beta.toml'), `server = "http://hub-b.invalid"\napi_key = "kb"\n\n[model]\nsource = "shared-default"\n\n[workspace."${wsB}"]\nprojects = ["bproj"]\n`);
  writeFileSync(join(cfgDir, 'cli-gamma.toml'), `server = "http://hub-g.invalid"\napi_key = "kg"\n\n[model]\nsource = "${gammaSource}"\n\n[workspace."${wsG}"]\nprojects = ["gproj"]\n`);
  writeFileSync(join(cfgDir, 'cli-delta.toml'), 'server = \n');
  return { env: { XDG_CONFIG_HOME: xdg, POLYFORGE_DATA_DIR: data, HOME: join(root, 'home') }, cfgDir, station: st, operatorClaude };
}

type Obj = Record<string, unknown>;
const obj = (v: unknown, what: string): Obj => {
  assert.ok(typeof v === 'object' && v !== null && !Array.isArray(v), `${what}: ${JSON.stringify(v)}`);
  return v as Obj;
};
const harness = (doc: DoctorDoc, cell: string, h: string): Obj => obj(obj(obj(doc.cells?.[cell], cell).harnesses, `${cell}.harnesses`)[h], `${cell}.harnesses.${h}`);

test('TestW85DoctorHarnessesCells', T, async () => {
  hostFacts();
  const { env, cfgDir, operatorClaude } = await w85Host();
  const r = await doctorJSON(env);
  for (const c of r.doc.checks) assert.ok(!(c.status === 'fail' && c.cell !== 'delta'), `an unexpected failing row: ${JSON.stringify(c)}`);
  assert.equal(r.code, 1, 'the invalid Cell\'s config row');
  assert.deepEqual(Object.keys(r.doc.cells ?? {}), ['beta', 'default', 'delta', 'gamma'], 'a Go map: sorted keys');
  const defPi = harness(r.doc, 'default', 'pi');
  assert.equal(defPi.credential, 'set');
  assert.equal(harness(r.doc, 'default', 'claude').credentials_file, 'absent');
  const betaPi = harness(r.doc, 'beta', 'pi');
  assert.equal(betaPi.credential, 'unset');
  assert.equal(obj(r.doc.cells?.beta, 'beta').execution_disabled, undefined);
  assert.equal(harness(r.doc, 'beta', 'claude').credentials_file, 'present');
  for (const p of ['default', 'beta', 'gamma']) {
    const cl = harness(r.doc, p, 'claude');
    assert.equal(cl.config_root, operatorClaude);
    assert.deepEqual(cl.settings_permissions, { ask: 0, deny: 1 });
    for (const v of Object.values(obj(cl.settings_env, 'settings_env'))) assert.ok(v === 'set' || v === 'unset');
    assert.ok(['set', 'unset'].includes(String(harness(r.doc, p, 'pi').credential)));
    // every Cell uses the Settings › Harness credentials: no per-Cell source or kind is reported
    for (const h of ['pi', 'claude']) {
      const facts = harness(r.doc, p, h);
      assert.ok(!('source' in facts) && !('source_kind' in facts), `${p}.${h}: ${JSON.stringify(facts)}`);
    }
  }
  // a Cell file that still carries the retired [model] source loads, and its config row names the table to delete
  for (const [p, line] of [['beta', 4], ['gamma', 4]] as const) {
    const row = find(r.doc, 'config', p);
    assert.equal(row.status, 'warn', JSON.stringify(row));
    assert.equal(row.detail, `loaded from ${join(cfgDir, `cli-${p}.toml`)}; line ${line}: [model] source is retired and never read: every Cell uses the models and credentials set in Settings › Harness — delete the [model] table (\`pf config unset model.source\` removes its row)`);
  }
  assert.equal(find(r.doc, 'config', 'default').status, 'pass');
  assert.ok(String(obj(r.doc.cells?.gamma, 'gamma').execution_disabled).includes('no workspace configured'));
  const delta = obj(r.doc.cells?.delta, 'delta');
  assert.equal(delta.harnesses, undefined, 'an invalid Cell answers no harness facts');
  assert.ok(typeof delta.probe_error === 'string' && delta.probe_error !== '');
  assert.ok(!r.stdout.includes('sk-SENTINEL'), 'the typed relay drops undeclared fields');
  // the typed relay re-encodes in the struct's field order (cli.HarnessStatus): bin, found, …, config_root, credential
  assert.ok(r.stdout.includes(`"pi":{"bin":"pi","found":false,"config_root":`), r.stdout.slice(r.stdout.indexOf('"cells"'), r.stdout.indexOf('"cells"') + 200));
  assert.ok(r.stdout.includes(`"claude":{"bin":"claude","found":false,"settings_env":{"ANTHROPIC_API_KEY":"unset","ANTHROPIC_AUTH_TOKEN":"set",`));
});

test('TestW85DoctorHarnessesDaemonDown', T, async () => {
  hostFacts();
  const { env } = await w85Host();
  const r = await doctorJSON({ ...env, PF_DAEMON_SOCKET: deadSocket(t) });
  assert.notEqual(r.code, 0);
  for (const p of ['default', 'beta', 'gamma']) {
    const c = obj(r.doc.cells?.[p], p);
    assert.equal(c.harnesses, undefined);
    assert.ok(typeof c.probe_error === 'string' && c.probe_error.includes('dial unix'), String(c.probe_error));
  }
});

/** A two-Cell machine (default maps dproj, alpha maps aproj), one station per X-PF-Profile, and the requests it saw. */
async function dualCell() {
  const root = t.dir('c8-w20-');
  const cfgDir = join(root, 'xdg', 'polyforge');
  const wsD = join(root, 'wsd');
  const wsA = join(root, 'wsa');
  for (const d of [cfgDir, wsD, wsA]) mkdirSync(d, { recursive: true });
  const wf = join(root, 'lanes');
  writeLane(wf, 'autopilot', 'steps:\n  - { id: fix }\n');
  const bin = join(root, 'bin');
  mkdirSync(bin);
  for (const tool of ['pf', 'git']) writeFileSync(join(bin, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const status = (p: string) => JSON.stringify({ machine_id: 'm-w20' + (p || 'd'), workflows_dir: wf, step_path: bin, command_path: bin, jobs: [], queue: {}, reload: {} });
  const st = await fakeStation(t, {
    status: (p) => (p === '' || p === 'alpha' ? status(p) : undefined),
    hub: ({ path }) => {
      if (path === '/api/v1/projects' || path === '/api/v1/work-items') return { body: '{"items":[]}' };
      if (/\/ready-queue$/.test(path)) return { body: '{"items":[]}' };
      return { body: '{}' };
    },
  });
  const mem = (ws: string) => `\n[memory_policy."${ws}".default]\nrecord = ["r"]\n`;
  writeFileSync(join(cfgDir, 'cli.toml'), `server = "http://hub-d.invalid"\napi_key = "k"\ndaemon_socket = "${st.socket}"\n\n[workspace."${wsD}"]\nprojects = ["dproj"]\n${mem(wsD)}`);
  writeFileSync(join(cfgDir, 'cli-alpha.toml'), `server = "http://hub-a.invalid"\napi_key = "ka"\n\n[workspace."${wsA}"]\nprojects = ["aproj"]\n${mem(wsA)}`);
  return { env: { XDG_CONFIG_HOME: join(root, 'xdg'), HOME: join(root, 'home'), POLYFORGE_DATA_DIR: join(root, 'data') }, cfgDir, st };
}

test('TestW20DoctorEveryCell', T, async () => {
  hostFacts();
  const { env, cfgDir, st } = await dualCell();
  const r = await doctorJSON(env);
  assert.equal(r.code, 0, JSON.stringify(r.doc.checks.filter((c) => c.status === 'fail')));
  assert.equal(r.doc.ok, true);
  // the default Cell's full report first, then alpha's Cell-level rows (its config row first); never a default row after alpha's
  const firstAlpha = r.doc.checks.findIndex((c) => c.cell === 'alpha');
  assert.ok(firstAlpha > 0);
  assert.deepEqual(r.doc.checks[firstAlpha], { name: 'config', status: 'pass', detail: 'loaded from ' + join(cfgDir, 'cli-alpha.toml'), cell: 'alpha' });
  for (const c of r.doc.checks.slice(firstAlpha)) assert.equal(c.cell, 'alpha', JSON.stringify(c));
  const hostRows = ['pf build', 'python3', 'null device', 'audit tools', 'git identity', 'daemon socket'];
  const alphaRows = r.doc.checks.slice(firstAlpha).map((c) => c.name);
  for (const h of hostRows) assert.ok(!alphaRows.includes(h), `the Host-level row ${h} repeats in a Cell section`);
  assert.equal(alphaRows.length, 1 + r.doc.checks.slice(0, firstAlpha).filter((c) => c.cell === 'default').length - 1, 'alpha carries every Cell-level row once');
  assert.ok(find(r.doc, 'server reach', 'default').detail.includes("the default Cell's aihub answered"));
  assert.ok(find(r.doc, 'server reach', 'alpha').detail.includes("the alpha Cell's aihub answered"));
  // human: alpha's section under its header
  const h = await runPf(['doctor'], env);
  assert.equal(h.code, 0);
  const header = '== Cell alpha: ' + join(cfgDir, 'cli-alpha.toml') + ' ==\n';
  assert.ok(h.stdout.includes(header + 'pass   config  loaded from ' + join(cfgDir, 'cli-alpha.toml') + '\n'), h.stdout);
  assert.ok(!h.stdout.includes('== Cell default'), 'the default Cell carries no header');
  // per-Cell reads carry their profile
  const seen = st.seen;
  assert.ok(seen.some((s) => s.path.includes('aproj') && s.profile === 'alpha'));
  assert.ok(seen.some((s) => s.path.includes('dproj') && s.profile === ''));
  assert.ok(!seen.some((s) => s.path.includes('dproj') && s.profile === 'alpha'));
  assert.ok(seen.some((s) => s.path === '/status' && s.profile === 'alpha'));
  assert.ok(seen.some((s) => s.path === '/status' && s.profile === ''));
  // --profile narrows nothing
  const p = await runPf(['--profile', 'alpha', 'doctor'], env);
  assert.equal(p.code, 0);
  assert.equal(p.stdout.split(header).length, 2, 'the alpha section once');
  assert.ok(p.stdout.includes('pass   config  loaded from ' + join(cfgDir, 'cli.toml')));
});

test('TestW20DoctorCellSocketFromEnv', T, async () => {
  hostFacts();
  const { env, cfgDir, st } = await dualCell();
  // the Host file names a dead socket; PF_DAEMON_SOCKET names the live one: every Cell's read dials the env's
  writeFileSync(join(cfgDir, 'cli.toml'), `server = "http://hub-d.invalid"\napi_key = "k"\ndaemon_socket = "${deadSocket(t)}"\n`);
  const r = await doctorJSON({ ...env, PF_DAEMON_SOCKET: st.socket });
  assert.equal(find(r.doc, 'aihub projects', 'alpha').status, 'pass');
  assert.ok(st.seen.some((s) => s.path.includes('aproj') && s.profile === 'alpha'));
});

test('TestW20DoctorDefaultOnly', T, async () => {
  hostFacts();
  const { env, cfgDir } = await dualCell();
  rmSync(join(cfgDir, 'cli-alpha.toml'));
  const r = await doctorJSON(env);
  assert.equal(r.code, 0);
  // the row order of the default-only report: Go's ladder less the cut rows
  assert.deepEqual(r.doc.checks.map((c) => c.name), [
    'config', 'workspace mapping', 'workspace dirs', 'workspace layout', 'workspace scratch', 'capsule retention', 'rebuildable artifacts', 'disk watermark',
    'workspace repo clones', 'light verification fallbacks', 'workspace memory policy', 'pf build', 'python3', 'null device', 'audit tools', 'host prerequisites', 'environment declarations', 'git identity',
    'server reach', 'daemon socket', 'config reload', 'daemon command path', 'workspace yaml', 'workflow lanes', 'lanes available', 'aihub projects', 'auth',
  ]);
  const host = new Set(['pf build', 'python3', 'null device', 'audit tools', 'git identity', 'daemon socket']);
  for (const c of r.doc.checks) assert.equal(c.cell, host.has(c.name) ? undefined : 'default', c.name);
});

test('TestW20DoctorMappingVerdict', T, async (tt) => {
  hostFacts();
  await tt.test('another Cell maps, the default Cell does not', async () => {
    const { env, cfgDir, st } = await dualCell();
    writeFileSync(join(cfgDir, 'cli.toml'), `server = "http://hub-d.invalid"\napi_key = "k"\ndaemon_socket = "${st.socket}"\n`);
    const r = await doctorJSON(env);
    assert.equal(r.code, 0, JSON.stringify(r.doc.checks.filter((c) => c.status === 'fail')));
    assert.equal(r.doc.ok, true);
    const d = find(r.doc, 'workspace mapping', 'default');
    assert.equal(d.status, 'warn');
    assert.ok(d.detail.includes('execution plane is closed'));
    assert.equal(find(r.doc, 'workspace mapping', 'alpha').status, 'pass');
  });
  await tt.test('default only', async () => {
    const { env, cfgDir } = await dualCell();
    rmSync(join(cfgDir, 'cli-alpha.toml'));
    const r = await doctorJSON(env);
    assert.equal(r.code, 0);
    assert.deepEqual(find(r.doc, 'workspace mapping'), { status: 'pass', detail: '1 workspace(s) mapping 1 project(s)' });
    assert.ok(!r.doc.checks.some((c) => c.cell === 'alpha'));
  });
});
