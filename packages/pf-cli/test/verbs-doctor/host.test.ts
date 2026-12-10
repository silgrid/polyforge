// host.test.ts — the doctor's probe rows (polyforge#286 dev.29 C8; ports
// internal/polyforge/cli/doctor_devnull_test.go, doctor_disk_test.go,
// doctor_audit_tools_test.go, doctor_light_fallbacks_test.go,
// doctor_host_requires_test.go, w386_doctor_command_path_test.go and
// w473_python_test.go, same names). TestDaemonPythonKey tests the config
// key, not the doctor: C4's (pf-core config) — not applicable here.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { probePython } from '@polyforge/pf-core/config';
import { auditToolsCheck, devNullCheck, pythonCheck, type LookPath } from '../../src/verbs/doctor/host.ts';
import { capsuleBytes, diskCheck, diskSeams, statfsDisk, usedPct, type DiskFS } from '../../src/verbs/doctor/disk.ts';
import { lightFallbackKind, lightFallbacksCheck } from '../../src/verbs/doctor/lightfallbacks.ts';
import { hostRequiresRow } from '../../src/verbs/doctor/hostrequires.ts';
import { commandPathCheck, daemonCommandPathCheck } from '../../src/verbs/doctor/commandpath.ts';
import { checkOf, doctorChecks, onceRow, zeroStatus, type DoctorRun } from '../../src/verbs/doctor/ladder.ts';
import { DoctorReport } from '../../src/verbs/doctor/report.ts';
import { marshal } from '@polyforge/pf-core/contract';
import { deadSocket, doctorJSON, find, machine, Temps } from './helpers.ts';

const t = new Temps();
const savedDisk = { ...diskSeams };
afterEach(async () => {
  Object.assign(diskSeams, savedDisk);
  await t.cleanup();
});
const T = { timeout: 60_000 };
const repoRoot = join(import.meta.dirname, '..', '..', '..', '..');
const GiB = 1n << 30n;
const run = (over: Partial<DoctorRun>): DoctorRun => ({ present: [], sockOK: true, status: zeroStatus(), dirs: null, firstCell: null, cell: 'default',
  env: {}, cfg: { daemon: { commandPath: '' } }, ...over }) as DoctorRun;

test('TestDoctorNullDeviceRow', T, () => {
  const broken = join(t.dir(), 'null');
  writeFileSync(broken, 'bash: line 1: x: command not found\n', { mode: 0o644 });
  const c = devNullCheck(broken);
  assert.equal(c.name, 'null device');
  assert.equal(c.status, 'fail');
  assert.equal(
    c.detail,
    `${broken} is a regular file of 35 bytes (mode -rw-r--r--), not the character device 1,3 — restore it as root: mknod -m 666 /dev/null.new c 1 3 && mv -f /dev/null.new /dev/null (until then every 2>/dev/null redirect writes into it and git calls that read it as config fail)`,
  );
  const missing = join(t.dir(), 'missing');
  assert.ok(devNullCheck(missing).detail.startsWith(`${missing} cannot be read: lstat ${missing}: no such file or directory — restore it as root`));
  assert.deepEqual([devNullCheck('/dev/zero').status, devNullCheck('/dev/zero').detail.split(' — ')[0]], ['fail', '/dev/zero is the character device 1,5, not the null device 1,3']);
  assert.deepEqual(devNullCheck('/dev/null'), { name: 'null device', status: 'pass', detail: '/dev/null is the character device 1,3' });
  assert.ok(doctorChecks.some((d) => d.name === 'null device' && d.need === 0 && d.scope === 'host'));
});

/** Go touch: a 1-byte file with its parents. */
function touch(p: string) {
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, 'x');
}

test('TestDoctorDiskWatermark', T, async (tt) => {
  // the fixture per subtest: the file's afterEach cleans the temps after each subtest too
  const fixture = () => {
    const ws = t.dir();
    touch(join(ws, 'capsules', 'demo-1', 'repos', 'demo', 'a.bin'));
    touch(join(ws, 'capsules', 'demo-1', 'artifacts', 'plan.md'));
    writeFileSync(join(ws, 'capsules', 'demo-2.bin'), Buffer.alloc(2046));
    const outside = t.dir();
    writeFileSync(join(outside, 'big'), Buffer.alloc(1 << 20));
    symlinkSync(outside, join(ws, 'capsules', 'demo-1', 'link'));
    return ws;
  };
  for (const c of [
    { name: 'below', used: 700n * GiB, status: 'pass', pct: '70% used (700.0 GiB of 1000.0 GiB)' },
    { name: 'above', used: 701n * GiB, status: 'warn', pct: '71% used (701.0 GiB of 1000.0 GiB)' },
  ]) {
    await tt.test(c.name, () => {
      const ws = fixture();
      diskSeams.diskStat = (): DiskFS => ({ dev: 1n, total: 1000n * GiB, used: c.used, avail: 1000n * GiB - c.used });
      const got = diskCheck([ws]);
      assert.equal(got.status, c.status, got.detail);
      assert.ok(got.detail.includes(c.pct) && got.detail.includes(ws + ' capsules/ 2.0 KiB'), got.detail);
      assert.equal(got.detail.includes('above the 70% watermark'), c.status === 'warn');
    });
  }
});

test('TestDoctorDiskSharedFilesystemOnceAndUnreadableNamed', T, () => {
  const a = t.dir();
  const b = t.dir();
  const gone = join(t.dir(), 'gone');
  diskSeams.diskStat = (p) => (p === gone ? new Error('no such file or directory') : { dev: 7n, total: 100n * GiB, used: 10n * GiB, avail: 90n * GiB });
  const got = diskCheck([a, b, gone]);
  assert.equal(got.status, 'warn');
  assert.equal(got.detail.split('% used (').length - 1, 1);
  assert.equal(got.detail, `filesystems holding the mapped workspaces (warn above 70% used): 10% used (10.0 GiB of 100.0 GiB) — ${a} capsules/ 0 B, ${b} capsules/ 0 B; not measured: ${gone}: no such file or directory`);
});

test('TestDoctorDiskRealStatfs', T, () => {
  const d = statfsDisk(t.dir());
  assert.ok(!(d instanceof Error));
  assert.ok(d.total > 0n && d.used <= d.total && usedPct(d) <= 100);
  assert.equal(capsuleBytes(join(t.dir(), 'nowhere')).unread, 0, 'a workspace without capsules/ is no unreadable entry');
});

const look = (...present: string[]): LookPath => (name) => (present.includes(name) ? '/bin/' + name : null);

test('TestDoctorAuditToolsCheck', T, () => {
  assert.deepEqual(auditToolsCheck(look('npm', 'govulncheck')), { name: 'audit tools', status: 'pass', detail: "the dependency-audit gate's tools are on PATH: npm, govulncheck" });
  const c = auditToolsCheck(look('npm'));
  assert.equal(c.status, 'warn');
  assert.ok(c.detail.includes('govulncheck — GOBIN=$HOME/.local/bin go install golang.org/x/vuln/cmd/govulncheck@v1.10.0') && !c.detail.includes('npm —'), c.detail);
  const none = auditToolsCheck(look());
  assert.equal(none.status, 'warn');
  assert.ok(none.detail.includes('npm — install Node.js with npm') && none.detail.includes('govulncheck —'), none.detail);
});

test('TestDoctorAuditToolsRow', T, async () => {
  // the row reads the invocation's PATH; a missing tool never moves the exit code or ok
  const withPath = (...tools: string[]) => {
    const dir = t.dir();
    for (const tool of tools) writeFileSync(join(dir, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const m = machine(t, deadSocket(t), []);
    return { ...m.env, PATH: dir };
  };
  const all = await doctorJSON(withPath('python3', 'git', 'npm', 'govulncheck'));
  assert.equal(find(all.doc, 'audit tools').status, 'pass');
  const none = await doctorJSON(withPath('python3', 'git'));
  const row = find(none.doc, 'audit tools');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('npm —') && row.detail.includes('govulncheck —'));
  assert.deepEqual([none.code, none.doc.ok], [all.code, all.doc.ok]);
});

/** Go writeVerifyRun. */
function writeVerifyRun(ws: string, capsule: string, n: string, body: string) {
  const p = join(ws, 'capsules', capsule, 'runtime-state', 'verify', n, 'result.json');
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, body);
}

test('TestLightFallbacksCountsTheLatestRunsThatRanFull', T, () => {
  const ws = t.dir();
  const goList = 'repos/app: go list failed: `GOWORK=off go list -e -test -f <record format> ./...` exited 1: go: updates to go.mod needed; falling back to the full tier';
  const stackConf = "repos/app: --light: changed path go.mod is the go analyzer's own config file, which it cannot scope; falling back to the full tier";
  const runJSON = (requested: string, effective: string, ...reasons: string[]) =>
    `{"mechanical_verdict":"pass","tier":{"requested":"${requested}","effective":"${effective}"` + (reasons.length > 0 ? `,"reasons":${JSON.stringify(reasons)}` : '') + '}}\n';
  writeVerifyRun(ws, 'a', '9', runJSON('light', 'full', 'repos/app: carries: changed path lib/x.js is covered by no carries: declaration; falling back to the full tier'));
  writeVerifyRun(ws, 'a', '10', runJSON('light', 'full', goList, stackConf));
  writeVerifyRun(ws, 'b', '1', runJSON('light', 'light'));
  writeVerifyRun(ws, 'c.quarantined.x', '1', runJSON('light', 'full', 'repos/app: conf rejects an empty suite_glob; falling back to the full tier: suite_glob='));
  writeVerifyRun(ws, 'd', '1', runJSON('full', 'full', 'repos/app: not a git work tree; falling back to the full tier'));
  writeVerifyRun(ws, 'e', '1', '{not json\n');
  assert.deepEqual(lightFallbacksCheck(run({ present: [ws] })), ['pass', 'the latest light verification of 1 capsule(s) ran full — reasons: go package graph ×1, stack config file changed ×1']);
  writeVerifyRun(ws, 'a', '11', runJSON('light', 'light'));
  const [st, detail] = lightFallbacksCheck(run({ present: [ws] }));
  assert.equal(st, 'pass');
  assert.ok(!detail.includes('ran full —'));
  assert.equal(lightFallbacksCheck(run({}))[0], 'skip');
  assert.ok(doctorChecks.some((d) => d.name === 'light verification fallbacks'));
});

test('TestLightFallbackKinds', T, () => {
  const cases: [string, string][] = [
    ['repos/app: go list failed: `GOWORK=off go list -e -test -f <record format> ./...` exited 1: go: updates to go.mod needed; falling back to the full tier', 'go package graph'],
    ['repos/app: go list failed: `GOWORK=off go list -e -test -f <record format> ./...` reports a package error: pattern all:dist: contains no embeddable files; falling back to the full tier', 'go package graph'],
    ['repos/app: unexpected go list -test output shape; falling back to the full tier', 'go package graph'],
    ["repos/app: --light: changed path go.mod is the go analyzer's own config file, which it cannot scope; falling back to the full tier", 'stack config file changed'],
    ["repos/app: --light: changed path package.json is the npm analyzer's own config file, which it cannot scope; falling back to the full tier", 'stack config file changed'],
    ['repos/app: carries: suite e2e/flow.mjs declares no carries: header in its opening comment block; falling back to the full tier', 'carries'],
    ['repos/app: carries: changed path lib/x.js is covered by no carries: declaration; falling back to the full tier', 'carries'],
    ['repos/app: carries: e2e_map names e2e/gone.mjs, which is not a discovered suite; falling back to the full tier', 'carries'],
    ['repos/app: conf rejects an empty suite_glob; falling back to the full tier: suite_glob=', 'conf'],
    ['repos/app: conf rejects a second e2e_runner; falling back to the full tier: e2e_runner=npm test', 'conf'],
    ["repos/app: no supported stack manifest (go.mod, package.json, pyproject.toml, requirements.txt or Cargo.toml); falling back to the full tier with the conf's commands only", 'no analyzer'],
    ['repos/app: several stack manifests (go.mod package.json) are present without a stack= pin; falling back to the full tier with no commands (the conf declares none)', 'no analyzer'],
    ["repos/app: cannot read package.json scripts; falling back to the full tier with the conf's commands only", 'no analyzer'],
    ['repos/app: python: no test imports the changed module app/x.py (directly or through another module); its affected tests cannot be resolved, falling back to the full tier', 'analyzer could not resolve'],
    ['repos/app: rust: the crate root src/lib.rs changed; its affected tests cannot be narrowed, falling back to the full tier', 'analyzer could not resolve'],
    ['repos/app: not a git work tree; falling back to the full tier', 'git'],
    ["repos/app: cannot resolve the engine root's place in the git work tree; falling back to the full tier", 'git'],
    ['repos/app: cannot resolve the base (merge-base HEAD origin/main); falling back to the full tier', 'git'],
    ['repos/app: cannot diff abc123..HEAD; falling back to the full tier', 'git'],
    ['repos/app: changed path ../x is outside the engine root (sub of the git work tree); falling back to the full tier', 'git'],
    ['repos/app: engine-failed: the engine exited 2: boom', 'unplanned'],
    ['repos/app: empty: the engine planned no command (stack "", conf none)', 'unplanned'],
    ['no touched repo has a plan', 'unplanned'],
    ['repos/app: the engine answered mode full with no fallback diagnostic (a forced-full path or a full-only declaration)', 'unexplained'],
    ['repos/app: something the engine says one day', 'other'],
    ['', 'other'],
  ];
  for (const [reason, kind] of cases) assert.equal(lightFallbackKind(reason), kind, reason);
});

const engine = join(repoRoot, 'workflows', '_shared', 'scripts', 'verify-scope');

/** Go hostReqClone: ws/.repo/<name>, a committed repo carrying conf as its .polyforge/verify-scope.conf ("" = none). */
function hostReqClone(ws: string, name: string, conf: string) {
  const dir = join(ws, '.repo', name);
  mkdirSync(join(dir, '.polyforge'), { recursive: true });
  writeFileSync(join(dir, 'README'), 'demo\n');
  if (conf !== '') writeFileSync(join(dir, '.polyforge', 'verify-scope.conf'), conf);
  for (const args of [['init', '-q', '-b', 'main'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'init']]) {
    execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore', env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null' } });
  }
}

test('TestDoctorHostRequiresRow', T, async (tt) => {
  const stepPath = process.env.PATH ?? '';
  await tt.test('pass', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', "host_requires=fake-tool|printf 'fake-tool 9.9.9\\n'|get-fake-tool --now\n");
    const c = await hostRequiresRow([ws], engine, stepPath, 10_000, process.env);
    assert.deepEqual(c, { name: 'host prerequisites', status: 'pass', detail: `probed under the step PATH from each clone's root: \`demo\` (${ws}): fake-tool — fake-tool 9.9.9`,
      items: [{ subject: `demo (${ws})`, name: 'fake-tool', status: 'pass', detail: 'fake-tool 9.9.9', hint: 'get-fake-tool --now' }] });
  });
  await tt.test('fail', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', 'host_requires=fake-tool|echo nope; exit 3|get-fake-tool --now\n');
    const c = await hostRequiresRow([ws], engine, stepPath, 10_000, process.env);
    assert.equal(c.status, 'fail');
    assert.equal(
      c.detail,
      `unmet under the step PATH, probed from each clone's root: \`demo\` (${ws}): fake-tool — probe \`echo nope; exit 3\` exited 3: nope — install: get-fake-tool --now — the doctor installs nothing: install each by hand (the repository's fast gate fails on this host until then), then re-run the doctor`,
    );
  });
  await tt.test('timeout', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', 'host_requires=fake-tool|sleep 5|get-fake-tool --now\n');
    const start = Date.now();
    const c = await hostRequiresRow([ws], engine, stepPath, 300, process.env);
    assert.equal(c.status, 'fail');
    for (const w of ['`demo`', 'fake-tool', 'timed out after 300ms', 'get-fake-tool --now']) assert.ok(c.detail.includes(w), c.detail);
    assert.ok(Date.now() - start < 2000, 'a timed-out probe must not hold the row');
  });
  await tt.test('none', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', '# declares no host prerequisite\n');
    hostReqClone(ws, 'plain', '');
    assert.deepEqual(await hostRequiresRow([ws], engine, stepPath, 10_000, process.env), {
      name: 'host prerequisites',
      status: 'pass',
      detail: 'no mapped repo declares a host prerequisite (`host_requires=` in its .polyforge/verify-scope.conf)',
    });
  });
  await tt.test('registered', () => {
    const names = doctorChecks.map((d) => d.name);
    const idx = names.indexOf('host prerequisites');
    assert.equal(idx, names.indexOf('audit tools') + 1);
    assert.equal(doctorChecks[idx]!.need, 1);
    assert.ok(readFileSync(join(repoRoot, 'skills', 'polyforge', 'verbs', 'doctor.md'), 'utf8').includes('| `host prerequisites` |'));
  });
});

test('the host prerequisites row lists each declared tool as one item of --json (its repo, verdict and install hint)', T, async () => {
  const ws = join(t.dir(), 'ws');
  hostReqClone(ws, 'demo', "host_requires=fake-tool|printf 'fake-tool 9.9.9\\n'|get-fake-tool --now\n" +
    'host_requires=other-tool|echo nope; exit 3|install it: `apt-get install other-tool`\n');
  const c = await hostRequiresRow([ws], engine, process.env.PATH ?? '', 10_000, process.env);
  assert.equal(c.status, 'fail');
  assert.deepEqual(c.items, [
    { subject: `demo (${ws})`, name: 'fake-tool', status: 'pass', detail: 'fake-tool 9.9.9', hint: 'get-fake-tool --now' },
    { subject: `demo (${ws})`, name: 'other-tool', status: 'fail', detail: 'probe `echo nope; exit 3` exited 3: nope',
      hint: 'install it: `apt-get install other-tool`' },
  ]);
  // The human words are those of the row without items.
  assert.ok(c.detail.startsWith("unmet under the step PATH, probed from each clone's root: `demo`"), c.detail);
});

test('TestDoctorHostRequiresOwnConf', T, async () => {
  const probe = 'python3 -m mypy --version';
  const conf = readFileSync(join(repoRoot, '.polyforge', 'verify-scope.conf'), 'utf8');
  const ws = join(t.dir(), 'ws');
  hostReqClone(ws, 'self', conf);
  const out = execFileSync(engine, ['--json', '--base', 'HEAD'], { cwd: join(ws, '.repo', 'self'), encoding: 'utf8' });
  const rep = JSON.parse(out) as { host_requires?: { name: string; probe: string; hint: string }[] };
  const decl = (rep.host_requires ?? []).find((h) => h.probe === probe);
  assert.ok(decl, `this repo's conf declares no host_requires= whose probe is ${probe}`);
  let probeOK = true;
  try {
    execFileSync('bash', ['-c', probe], { cwd: join(ws, '.repo', 'self'), stdio: 'ignore' });
  } catch {
    probeOK = false;
  }
  const c = await hostRequiresRow([ws], engine, process.env.PATH ?? '', 30_000, process.env);
  assert.equal(c.status, probeOK ? 'pass' : 'fail', c.detail);
  for (const w of ['`self`', decl.name, ...(probeOK ? [] : [decl.hint])]) assert.ok(c.detail.includes(w), w);
});

/** Go w386ToolDir / w386Workspace. */
function toolDir(...tools: string[]): string {
  const dir = t.dir();
  for (const tool of tools) writeFileSync(join(dir, tool), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  return dir;
}
function goWorkspace(files: Record<string, string>): string {
  const ws = t.dir();
  const clone = join(ws, '.repo', 'app');
  mkdirSync(clone, { recursive: true });
  execFileSync('git', ['init', '-q', clone], { stdio: 'ignore' });
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(join(clone, rel, '..'), { recursive: true });
    writeFileSync(join(clone, rel), body);
  }
  return ws;
}

test('TestW386DoctorCommandPath', T, () => {
  const goRepo = goWorkspace({ 'go.mod': 'module x.test/app\n' });
  const confOnly = goWorkspace({ 'go.mod': 'module x.test/app\n', '.polyforge/verify-scope.conf': 'stack=none\nfast_gate=make lint\n' });
  const full = toolDir('pf', 'git', 'go');
  const noGo = toolDir('pf', 'git');
  const check = (present: string[], stepPath: string, up: boolean) => {
    const st = zeroStatus();
    st.step_path = stepPath;
    return commandPathCheck(run({ present, sockOK: up, status: st }));
  };
  let p = [noGo, '/nonexistent-w386'].join(':');
  let [st, detail] = check([goRepo], p, true);
  assert.equal(st, 'warn');
  assert.ok(detail.includes('`go`') && detail.includes(p) && !detail.includes('`git` does not'), detail);
  p = full;
  [st, detail] = check([goRepo], p, true);
  assert.equal(st, 'pass');
  assert.ok(detail.includes(p));
  assert.equal(check([confOnly], noGo, true)[0], 'pass');
  p = t.dir();
  [st, detail] = check([], p, true);
  assert.equal(st, 'warn');
  assert.ok(detail.includes('`git`') && detail.includes(p));
  [st, detail] = check([], toolDir('git'), true);
  assert.equal(st, 'warn');
  assert.ok(detail.includes('`pf` does not resolve') && !detail.includes('`git` does not'), detail);
  assert.deepEqual(check([goRepo], '', false), ['skip', 'not run: the daemon is unreachable, so the PATH its steps run under is unknown (start the station — the workstation launcher runs it — then re-run the doctor)']);
});

test('the command path row lists each tool it resolves as one item of --json, a missing one with its fix', T, () => {
  const goRepo = goWorkspace({ 'go.mod': 'module x.test/app\n' });
  const dir = toolDir('pf', 'git');
  const c = daemonCommandPathCheck(true, dir, [goRepo], [], null, '');
  assert.equal(c.status, 'warn');
  assert.deepEqual(c.items?.map(({ hint, ...rest }) => rest), [
    { name: 'pf', status: 'pass', detail: join(dir, 'pf') },
    { name: 'git', status: 'pass', detail: join(dir, 'git') },
    { name: 'go', status: 'warn', detail: `does not resolve (needed by the engine's \`go list\` for ${goRepo})` },
  ]);
  assert.deepEqual(c.items?.slice(0, 2).map(item => item.hint), [undefined, undefined]);
  assert.match(c.items?.[2]?.hint ?? '', /^set `\[daemon\] command_path`/);
  assert.equal(daemonCommandPathCheck(false, dir, [], []).items, undefined);
});

test('--json carries a row\'s items after its cell and omits them when there are none; the ladder keeps them', T, async () => {
  const doc = JSON.parse(marshal(DoctorReport, { ok: true, checks: [
    { name: 'a', status: 'warn', detail: 'd', cell: 'default', items: [{ name: 'x', status: 'warn', detail: 'gone', hint: 'h' }, { subject: 's', name: 'y', status: 'pass' }] },
    { name: 'b', status: 'pass', detail: 'd', items: [] },
  ] })) as { checks: Record<string, unknown>[] };
  assert.deepEqual(Object.keys(doc.checks[0]!), ['name', 'status', 'detail', 'cell', 'items']);
  assert.deepEqual(doc.checks[0]!.items, [{ name: 'x', status: 'warn', detail: 'gone', hint: 'h' }, { subject: 's', name: 'y', status: 'pass' }]);
  assert.deepEqual(Object.keys((doc.checks[0]!.items as object[])[0]!), ['name', 'status', 'detail', 'hint']);
  assert.deepEqual(Object.keys(doc.checks[1]!), ['name', 'status', 'detail']);
  const items = [{ name: 'x', status: 'fail' }];
  assert.deepEqual(checkOf('host prerequisites', 'default', ['fail', 'd', items]), { name: 'host prerequisites', status: 'fail', detail: 'd', cell: 'default', items });
  assert.deepEqual(checkOf('pf build', undefined, ['pass', 'd']), { name: 'pf build', status: 'pass', detail: 'd' });
  // A workspace another Cell judges first: the row's note is added, its items stay.
  const ws = t.dir();
  const once = onceRow(() => ['fail', 'd', items]);
  assert.deepEqual(await once(run({ present: [ws, '/elsewhere'], firstCell: new Map([[ws, 'default'], ['/elsewhere', 'other']]) })),
    ['fail', "d; a workspace several Cells map is judged once, in the first Cell's rows: /elsewhere (Cell other)", items]);
});

test('the command path row names mise when mise holds a tool the step PATH misses, and never asks for a version directory', T, () => {
  const goRepo = goWorkspace({ 'go.mod': 'module x.test/app\n' });
  const stepPath = toolDir('pf', 'git');
  const mise = t.dir();
  const shims = join(mise, 'shims');
  mkdirSync(join(mise, 'installs', 'go', '1.26.11', 'bin'), { recursive: true });
  const check = (env: Record<string, string>, commandPath: string) => {
    const st = zeroStatus();
    st.step_path = commandPath === '' ? stepPath : `/station/pf/bin:${commandPath}`;
    return commandPathCheck(run({ present: [goRepo], status: st, env, cfg: { daemon: { commandPath } } as DoctorRun['cfg'] }));
  };
  // unset: the station's engine PATH lacks the shims (a station the workstation does not start)
  let [st, detail] = check({ HOME: t.dir(), MISE_DATA_DIR: mise }, '');
  assert.equal(st, 'warn');
  assert.ok(detail.includes(`mise has \`go\` installed (${join(mise, 'installs', 'go')}) but its shims directory ${shims} is not on that PATH`), detail);
  assert.ok(detail.includes(`put mise's shims directory first in \`[daemon] command_path\`: \`pf config set command_path '${shims}:${stepPath}'\``), detail);
  assert.ok(detail.includes('never a tool\'s own version directory'), detail);
  assert.ok(!detail.includes('to a PATH that holds them'), `the generic advice invites a version directory: ${detail}`);
  // set: the shims go first in the key, or the key goes and the engine's PATH (shims first) applies; the key names a
  // directory of the test's own, as this host's /usr/bin may hold a go
  const keyed = toolDir('git');
  [st, detail] = check({ HOME: t.dir(), MISE_DATA_DIR: mise }, keyed);
  assert.equal(st, 'warn');
  assert.ok(detail.includes(`\`pf config set command_path '${shims}:${keyed}'\``), detail);
  assert.ok(detail.includes('or remove the key (`pf config unset command_path`)'), detail);
  // a shim alone is mise's too; mise's place defaults to HOME's
  const home = t.dir();
  mkdirSync(join(home, '.local', 'share', 'mise', 'shims'), { recursive: true });
  writeFileSync(join(home, '.local', 'share', 'mise', 'shims', 'go'), '#!/bin/sh\n', { mode: 0o755 });
  [st, detail] = check({ HOME: home }, '');
  assert.ok(detail.includes(`mise has \`go\` installed (${join(home, '.local', 'share', 'mise', 'shims', 'go')})`), detail);
  // no mise: the advice is as before
  [st, detail] = check({ HOME: t.dir() }, '');
  assert.ok(detail.includes('to a PATH that holds them') && !detail.includes('mise'), detail);
});

/** Go fakePython / lookIn. */
function fakePython(dir: string, name: string, v: string): string {
  const p = join(dir, name);
  writeFileSync(p, `#!/bin/sh\necho ${v}\n`, { mode: 0o755 });
  return p;
}
const lookIn = (dir: string): LookPath => (name) => {
  try {
    readFileSync(join(dir, name));
    return join(dir, name);
  } catch {
    return null;
  }
};
const probe = probePython(process.env);

// TestResolvePythonRule: the rule is pf-core's (config/python.ts), tested in pf-core/test/exec.test.ts.

test('TestDoctorPythonRow', T, async () => {
  const dir = t.dir();
  fakePython(dir, 'python3', '3.12.3');
  let c = await pythonCheck('', lookIn(dir), probe);
  assert.deepEqual([c.name, c.status], ['python3', 'pass']);
  assert.equal(c.detail, `Python 3.12.3 at ${join(dir, 'python3')} (python3 on PATH; the step scripts need >= 3.12)`);
  c = await pythonCheck('', lookIn(t.dir()), probe);
  assert.equal(c.status, 'fail');
  assert.ok(c.detail.includes('not on PATH') && c.detail.includes('refuses to start'));
  c = await pythonCheck(fakePython(t.dir(), 'py', '3.8.10'), lookIn(dir), probe);
  assert.equal(c.status, 'fail');
  assert.ok(c.detail.includes('older than 3.12'));
  const hostLook: LookPath = (name) => {
    for (const d of (process.env.PATH ?? '').split(':')) {
      try {
        readFileSync(join(d, name));
        return join(d, name);
      } catch {
        // next
      }
    }
    return null;
  };
  assert.equal((await pythonCheck('', hostLook, probe)).status, 'pass', "this host's python3");
});
