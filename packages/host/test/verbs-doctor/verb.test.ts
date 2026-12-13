// verb.test.ts — `pf doctor`'s report shape, exit codes, each check's
// distinct failure and the not-faked-green contract (polyforge#286 dev.29
// C8; ports internal/polyforge/cli/verbs_doctor_test.go, same names).
//
// Not applicable (the rows are cut, dev.29 cut-list): TestRetiredEnvCheck,
// TestDaemonEnvCheck, TestDaemonEnvCheckPiModelsRefs (D7: retired env /
// daemon env), TestPrerequisitesCheck, TestDoctorPrerequisitesRow
// (doctor_layout.go, plan-arch's bare-metal rows).

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { healthChecks } from '@polyforge/contract';
import { reloadCheck, zeroStatus, type DoctorRun } from '../../src/verbs/doctor/ladder.ts';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { deadSocket, doctorJSON, fakeStation, find, machine, readyQueueHub, runPf, statusDoc, Temps, writeLane } from './helpers.ts';

const t = new Temps();
const saved = { ...seams };
afterEach(async () => {
  Object.assign(seams, saved);
  await t.cleanup();
});
const T = { timeout: 60_000 };
const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');

/** A live station (GET /status, the given lane set) relaying /aihub to a ready-queue hub. */
async function live(known: string[], opts: { workflowsDir?: string; stepPath?: string; hubStatus?: number; hubBody?: string } = {}) {
  return fakeStation(t, { status: () => statusDoc('m-d', { workflowsDir: opts.workflowsDir, stepPath: opts.stepPath }), hub: readyQueueHub(new Set(known), opts.hubStatus ?? 0, opts.hubBody ?? '') });
}

/** A step PATH with a pf in front, as the station puts its own pf's directory there; this host's PATH may have none. */
function stepPathWithPf(): string {
  const bin = t.dir();
  writeFileSync(join(bin, 'pf'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return `${bin}:${process.env.PATH ?? ''}`;
}

/** Host facts the healthy machine needs regardless of this host (Go ran them on the host). */
function hostFacts() {
  seams.lookPath = () => (name) => '/usr/bin/' + name;
  seams.probePython = () => async () => '3.12.3';
}

test('TestDoctorHealthyMachineAllPassExit0', T, async () => {
  hostFacts();
  const st = await live(['polyforge'], { workflowsDir: join(repoRoot, 'workflows'), stepPath: stepPathWithPf() });
  const m = machine(t, st.socket, ['polyforge']);
  const ws = m.ws.polyforge!;
  writeFileSync(m.cfgPath, `\n[memory_policy."${ws}".default]\nrecord = ["r"]\n\n[step_tiers]\ndefault = ["pi:prov/model-a"]\n`, { flag: 'a' });
  writeFileSync(join(ws, '.polyforge.yaml'), 'steps:\n  polyforge:\n    default: { models: [pi:prov/model-a] }\n');
  writeFileSync(join(m.home, '.gitconfig'), '[user]\n\tname = Station\n\temail = station@example.com\n');
  const r = await doctorJSON(m.env);
  assert.deepEqual(r.doc.checks.map(c => c.name), healthChecks.doctor.map(c => c.name));
  for (const c of r.doc.checks) {
    if (c.name === 'disk watermark' && c.status === 'warn' && c.detail.includes('above the 70% watermark')) continue; // the host's own filesystem
    assert.equal(c.status, 'pass', `${c.name}: ${c.detail}`);
  }
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.doc.ok, true);
  // the --json document's field order is Go's struct order: ok, checks[name,status,detail,cell?], cells
  assert.match(r.stdout, /^\{"ok":true,"checks":\[\{"name":"config","status":"pass","detail":"loaded from [^"]*","cell":"default"\},\{"name":"workspace mapping",/);
  assert.match(r.stdout, /\{"name":"pf build","status":"pass","detail":"dev"\}/); // a Host-level row carries no cell
  assert.ok(r.stdout.endsWith('],"cells":{"default":{}}}\n'), r.stdout.slice(-80));
  // human mode: every row prints, then the verdict, exit 0
  const h = await runPf(['doctor'], m.env);
  assert.equal(h.code, 0, h.stderr);
  assert.ok(h.stdout.includes('pass   workspace mapping  1 workspace(s) mapping 1 project(s)\n'), h.stdout);
  assert.ok(h.stdout.endsWith('\nok: true\n'));
});

test('TestDoctorMappingChecksFailDistinctly', T, async (tt) => {
  await tt.test('mapping absent', async () => {
    const st = await live([]);
    const m = machine(t, st.socket, []);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 0, JSON.stringify(r.doc.checks.filter((c) => c.status === 'fail')));
    assert.equal(r.doc.ok, true);
    const mp = find(r.doc, 'workspace mapping');
    assert.equal(mp.status, 'warn');
    assert.ok(mp.detail.startsWith('unbound:') && mp.detail.includes('[workspace'), mp.detail);
    const d = find(r.doc, 'workspace dirs');
    assert.deepEqual(d, { status: 'skip', detail: 'not run: the mapping is absent' });
  });
  await tt.test('workspace dir missing', async () => {
    const st = await live(['polyforge']);
    const m = machine(t, st.socket, []);
    const missing = join(m.root, 'gone-ws');
    writeFileSync(m.cfgPath, `server = "http://hub.invalid"\napi_key = "k"\ndaemon_socket = "${st.socket}"\n\n[workspace."${missing}"]\nprojects = ["polyforge"]\n`);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 1);
    assert.equal(r.doc.ok, false);
    assert.deepEqual(find(r.doc, 'workspace dirs'), {
      status: 'fail',
      detail: `mapped workspace directory missing or not a directory: ${missing} — create it (the daemon never does) or fix the [workspace] key`,
    });
    assert.match(r.stderr, /^pf: doctor: [0-9]+ check\(s\) failed — see the report above\n$/);
  });
  await tt.test('project unknown to aihub', async () => {
    const st = await live([]);
    const m = machine(t, st.socket, ['polyforge']);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 1);
    assert.equal(r.doc.ok, false);
    const p = find(r.doc, 'aihub projects');
    assert.equal(p.status, 'fail');
    assert.equal(p.detail, `project "polyforge" (workspace ${m.ws.polyforge}) is unknown to aihub, or this api key's user is not a member of it: CORE-404: no such project`);
  });
  await tt.test('auth rejected', async () => {
    const st = await live([], { hubStatus: 401, hubBody: '{"code":"AUTH-401","detail":"bad key"}' });
    const m = machine(t, st.socket, ['polyforge']);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 1);
    assert.equal(r.doc.ok, false);
    assert.deepEqual(find(r.doc, 'auth'), { status: 'fail', detail: `aihub rejected the credential with a 401/403 answer — fix the api key (config api_key in ${m.cfgPath})` });
  });
});

test('TestDoctorConnectivityFailsDistinctly', T, async (tt) => {
  await tt.test('server unreachable', async () => {
    // the station answers, its Cell's AIHub does not: the station's typed 503
    const st = await fakeStation(t, {
      status: () => statusDoc('m-d'),
      hub: () => ({ status: 503, body: '{"code":"DAEMON-503","detail":"Cell \\"default\\": its AIHub is unreachable: dial tcp 127.0.0.1:1: connect: connection refused"}' }),
    });
    const m = machine(t, st.socket, ['polyforge']);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 1);
    assert.equal(r.doc.ok, false);
    assert.deepEqual(find(r.doc, 'server reach'), {
      status: 'fail',
      detail: `the default Cell's aihub is unreachable through the daemon: DAEMON-503: Cell "default": its AIHub is unreachable: dial tcp 127.0.0.1:1: connect: connection refused`,
    });
    for (const name of ['aihub projects', 'auth']) assert.ok(['skip', 'fail'].includes(find(r.doc, name).status), `${name} behind an unreachable server`);
  });
  await tt.test('daemon socket dead', async () => {
    const dead = deadSocket(t);
    const m = machine(t, dead, ['polyforge']);
    const r = await doctorJSON(m.env);
    assert.equal(r.code, 1);
    assert.equal(r.doc.ok, false);
    assert.deepEqual(find(r.doc, 'daemon socket'), {
      status: 'fail',
      detail: `daemon socket ${dead} does not answer GET /status: Get "http://daemon/status": dial unix ${dead}: connect: no such file or directory — the daemon is not running: start the station (the host's service manager runs it)`,
    });
    assert.deepEqual(r.doc.cells, { default: { probe_error: `Get "http://daemon/status?harnesses=1": dial unix ${dead}: connect: no such file or directory` } });
  });
});

test('TestDoctorUnloadableConfigDoesNotFakeGreen', T, async () => {
  const root = t.dir();
  mkdirSync(join(root, 'xdg', 'polyforge'), { recursive: true });
  writeFileSync(join(root, 'xdg', 'polyforge', 'cli.toml'), 'server = "http://x:1"\napi_key = "k"\n[other]\nx = "1"\n');
  const r = await doctorJSON({ XDG_CONFIG_HOME: join(root, 'xdg'), HOME: root });
  assert.equal(r.code, 1);
  assert.equal(r.doc.ok, false);
  const c = find(r.doc, 'config');
  assert.equal(c.status, 'fail');
  assert.ok(c.detail.includes('other') && c.detail.endsWith(' — see the install docs for the migration steps'), c.detail);
  let skips = 0;
  for (const x of r.doc.checks.slice(1)) {
    assert.notEqual(x.status, 'pass', `check ${x.name} faked pass on an unloadable config`);
    assert.deepEqual([x.status, x.detail], ['skip', 'config-dependent check not run: the config could not be loaded']);
    skips++;
  }
  assert.equal(skips, 26, 'every rung of the ladder reports its skip');
  assert.equal(r.doc.cells, undefined, 'no Cell is probed without a config');
});

test('TestDoctorUsageErrorExit2', T, async () => {
  const bogus = await runPf(['doctor', '--bogus'], {});
  assert.equal(bogus.code, 2);
  assert.ok(bogus.stderr.startsWith('flag provided but not defined: -bogus\nUsage of pf doctor:\n  -prune-capsules\n'), bogus.stderr);
  assert.equal((await runPf(['doctor', '--prune-git-dirs'], {})).code, 2, 'renamed to --prune-capsules, no alias');
  // the cut flags are gone (dev.29: K-1, D7, Y3, doctor_layout)
  for (const f of ['--harness', '--prune-chat-state', '--fix-harness-prompts', '--fix-install-layout']) assert.equal((await runPf(['doctor', f], {})).code, 2, f);
  const extra = await runPf(['doctor', 'x', 'y'], {});
  assert.deepEqual(extra, { code: 1, stdout: '', stderr: 'pf: doctor: unexpected arguments [x y]\n' });
});

test('TestDoctorWorkspaceYamlReportsUnknownStepKeys', T, async () => {
  const wf = t.dir();
  writeLane(wf, 'autopilot', 'steps:\n  - { id: fix }\n');
  const st = await fakeStation(t, { status: () => JSON.stringify({ machine_id: 'm-y', workflows_dir: wf, jobs: [], queue: {} }), hub: readyQueueHub(new Set(['polyforge'])) });
  const m = machine(t, st.socket, ['polyforge']);
  const yaml = join(m.ws.polyforge!, '.polyforge.yaml');
  const yamlRow = async () => find((await doctorJSON(m.env)).doc, 'workspace yaml');

  writeFileSync(yaml, 'steps:\n  polyforge:\n    default: { models: [pi:a] }\n    fix: { models: [pi:b] }\n    gate: { models: [pi:c] }\n    verify-judge: { models: [pi:d] }\n');
  let y = await yamlRow();
  assert.equal(y.status, 'warn');
  assert.ok(y.detail.includes('steps.polyforge.gate, ') && y.detail.includes('steps.polyforge.verify-judge'), y.detail);
  assert.ok(!y.detail.includes('steps.polyforge.fix') && !y.detail.includes('steps.polyforge.default'), y.detail);
  assert.ok(y.detail.includes('docs/upgrade.md') && y.detail.includes('v0.2.0, the first public release: workflow contract 1'), y.detail);

  writeFileSync(yaml, 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
  assert.equal((await yamlRow()).status, 'pass');

  writeFileSync(yaml, 'models:\n  polyforge:\n    fix: [b]\n');
  y = await yamlRow();
  assert.equal(y.status, 'fail');
  assert.ok(y.detail.includes('unknown top-level key "models"'), y.detail);

  writeFileSync(yaml, 'steps:\n  ghost:\n    fix: { models: [pi:b] }\n');
  y = await yamlRow();
  assert.equal(y.status, 'warn');
  assert.ok(y.detail.includes('.polyforge.yaml: ghost') && y.detail.includes('no Cell of this machine maps in that directory'), y.detail);

  // a station reporting no workflows dir
  const old = await fakeStation(t, { status: () => statusDoc('m-old'), hub: readyQueueHub(new Set(['polyforge'])) });
  const m2 = machine(t, old.socket, ['polyforge']);
  writeFileSync(join(m2.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
  y = find((await doctorJSON(m2.env)).doc, 'workspace yaml');
  assert.deepEqual(y, { status: 'warn', detail: '1 .polyforge.yaml file(s) parse, but the per-step keys are unchecked: the daemon reported no workflows dir (an older daemon?)' });

  // the station down
  const m3 = machine(t, deadSocket(t), ['polyforge']);
  writeFileSync(join(m3.ws.polyforge!, '.polyforge.yaml'), 'steps:\n  polyforge:\n    fix: { models: [pi:b] }\n');
  y = find((await doctorJSON(m3.env)).doc, 'workspace yaml');
  assert.deepEqual(y, { status: 'warn', detail: '1 .polyforge.yaml file(s) parse, but the per-step keys are unchecked: the daemon is unreachable, so its workflows dir is unknown' });
});

test('TestDoctorReloadRow', T, () => {
  const run = (over: Partial<DoctorRun>): DoctorRun => ({ sockOK: true, status: zeroStatus(), ...over }) as DoctorRun;
  const st = zeroStatus();
  st.reload = { pending: ['server'], overridden: ['claude_bin'] };
  assert.deepEqual(reloadCheck(run({ status: st })), [
    'warn',
    'pending restart: server; overridden by flag: claude_bin — apply a pending change by restarting the station (the host\'s service manager runs it)',
  ]);
  const empty = zeroStatus();
  empty.reload = {};
  assert.deepEqual(reloadCheck(run({ status: empty })), ['pass', 'no restart-only key is pending']);
  assert.deepEqual(reloadCheck(run({ sockOK: false })), ['skip', 'not run: the daemon does not answer']);
  assert.deepEqual(reloadCheck(run({})), ['skip', 'not run: the running daemon reports no reload state (an older daemon?)']);
});
