import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { auditToolsCheck, devNullCheck, type LookPath } from '../../src/verbs/doctor/host.ts';
import { diskCheck, diskSeams, statfsDisk, usedPct, type DiskFS } from '../../src/verbs/doctor/disk.ts';
import { lightFallbackKind, lightFallbacksCheck } from '../../src/verbs/doctor/lightfallbacks.ts';
import { hostRequiresRow } from '../../src/verbs/doctor/hostrequires.ts';
import { repoChecksCheck } from '../../src/verbs/doctor/repochecks.ts';
import { commandPathCheck, daemonCommandPathCheck, goEngineClones } from '../../src/verbs/doctor/commandpath.ts';
import { envDeclsRow } from '../../src/verbs/doctor/envs.ts';
import { gitIdentityCheck } from '../../src/verbs/doctor/gitident.ts';
import { seams } from '../../src/verbs/doctor/seams.ts';
import { checkOf, doctorChecks, onceRow, zeroStatus, type DoctorRun } from '../../src/verbs/doctor/ladder.ts';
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
  env: {}, ...over }) as DoctorRun;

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
});

test('TestDoctorDiskWatermark', T, async (tt) => {
  const head = 'filesystems holding the mapped workspaces (warn above 70% used): ';
  for (const c of [
    { name: 'below', used: 700n * GiB, status: 'pass', detail: (ws: string) => `${head}70% used (700.0 GiB of 1000.0 GiB) — ${ws}` },
    {
      name: 'above', used: 701n * GiB, status: 'warn',
      detail: (ws: string) => `${head}71% used (701.0 GiB of 1000.0 GiB) — ${ws}; above the 70% watermark — free space before steps fail on a full disk (\`pf doctor\` names what \`--prune-capsules\` and \`--prune-scratch\` reclaim)`,
    },
  ]) {
    await tt.test(c.name, () => {
      const ws = t.dir();
      mkdirSync(join(ws, 'capsules'));
      writeFileSync(join(ws, 'capsules', 'demo.bin'), 'x');
      diskSeams.diskStat = (): DiskFS => ({ dev: 1n, total: 1000n * GiB, used: c.used, avail: 1000n * GiB - c.used });
      assert.deepEqual(diskCheck([ws]), { name: 'disk watermark', status: c.status, detail: c.detail(ws) });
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
  assert.equal(got.detail, `filesystems holding the mapped workspaces (warn above 70% used): 10% used (10.0 GiB of 100.0 GiB) — ${a}, ${b}; not measured: ${gone}: no such file or directory`);
});

test('TestDoctorDiskRealStatfs', T, () => {
  const d = statfsDisk(t.dir());
  assert.ok(!(d instanceof Error));
  assert.ok(d.total > 0n && d.used <= d.total && usedPct(d) <= 100);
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
  const all = await doctorJSON(withPath('git', 'npm', 'govulncheck'));
  assert.equal(find(all.doc, 'audit tools').status, 'pass');
  const none = await doctorJSON(withPath('git'));
  const row = find(none.doc, 'audit tools');
  assert.equal(row.status, 'warn');
  assert.ok(row.detail.includes('npm —') && row.detail.includes('govulncheck —'));
  assert.deepEqual([none.code, none.doc.ok], [all.code, all.doc.ok]);
});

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

test('host prerequisites use declarations in order, keeping the first valid probe and the entire hint', async () => {
  const ws = t.dir();
  hostReqClone(ws, 'demo', [
    'host_requires=.invalid|exit 1|bad', 'host_requires=none| |bad', 'host_requires=nohint|exit 1|',
    'host_requires=invalid|$(echo bad)|hint', 'host_requires=first|echo ok|a|b',
    'host_requires=first|exit 1|bad', 'host_requires=last|echo ready|hint',
  ].join('\n'));
  const c = await hostRequiresRow([ws], process.env.PATH ?? '', 10000, process.env);
  assert.equal(c.status, 'pass');
  assert.deepEqual(c.items?.map(i => [i.name, i.detail, i.hint]), [['first', 'ok', 'a|b'], ['last', 'ready', 'hint']]);
});

/** conf is its .polyforge/verify-scope.conf ("" = none). */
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
    const c = await hostRequiresRow([ws], stepPath, 10_000, process.env);
    assert.deepEqual(c, { name: 'host prerequisites', status: 'pass', detail: `probed under the step PATH from each clone's root: \`demo\` (${ws}): fake-tool — fake-tool 9.9.9`,
      items: [{ subject: `demo (${ws})`, name: 'fake-tool', status: 'pass', detail: 'fake-tool 9.9.9', hint: 'get-fake-tool --now' }] });
  });
  await tt.test('fail', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', "host_requires=other-tool|printf 'other-tool 9.9.9\\n'|install it: `apt-get install other-tool`\n" +
      'host_requires=fake-tool|echo nope; exit 3|get-fake-tool --now\n');
    const c = await hostRequiresRow([ws], stepPath, 10_000, process.env);
    assert.equal(c.status, 'fail');
    assert.equal(
      c.detail,
      `unmet under the step PATH, probed from each clone's root: \`demo\` (${ws}): fake-tool — probe \`echo nope; exit 3\` exited 3: nope — install: get-fake-tool --now — the doctor installs nothing: install each by hand (the repository's fast gate fails on this host until then), then re-run the doctor; satisfied: \`demo\` (${ws}): other-tool — other-tool 9.9.9`,
    );
    assert.deepEqual(c.items, [
      { subject: `demo (${ws})`, name: 'other-tool', status: 'pass', detail: 'other-tool 9.9.9', hint: 'install it: `apt-get install other-tool`' },
      { subject: `demo (${ws})`, name: 'fake-tool', status: 'fail', detail: 'probe `echo nope; exit 3` exited 3: nope', hint: 'get-fake-tool --now' },
    ]);
  });
  await tt.test('timeout', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', 'host_requires=fake-tool|sleep 5|get-fake-tool --now\n');
    const start = Date.now();
    const c = await hostRequiresRow([ws], stepPath, 300, process.env);
    assert.equal(c.status, 'fail');
    for (const w of ['`demo`', 'fake-tool', 'timed out after 300ms', 'get-fake-tool --now']) assert.ok(c.detail.includes(w), c.detail);
    assert.ok(Date.now() - start < 2000, 'a timed-out probe must not hold the row');
  });
  await tt.test('none', async () => {
    const ws = join(t.dir(), 'ws');
    hostReqClone(ws, 'demo', '# declares no host prerequisite\n');
    hostReqClone(ws, 'plain', '');
    assert.deepEqual(await hostRequiresRow([ws], stepPath, 10_000, process.env), {
      name: 'host prerequisites',
      status: 'pass',
      detail: 'no mapped repo declares a host prerequisite (`host_requires=` in its .polyforge/verify-scope.conf)',
    });
  });
});

test('a repository with a manifest and no declared checks is named', T, () => {
  const ws = join(t.dir(), 'ws');
  const add = (name: string, ...files: string[]) => {
    for (const file of files) {
      mkdirSync(join(ws, '.repo', name, file, '..'), { recursive: true });
      writeFileSync(join(ws, '.repo', name, file), '');
    }
  };
  add('declared', '.git', 'go.mod', '.polyforge/verify-scope.conf');
  add('docs', '.git', 'README.md');
  add('not-a-clone', 'package.json');
  assert.deepEqual(repoChecksCheck({ present: [ws, t.dir()] }),
    ['pass', 'every mapped repository with a manifest declares its checks (.polyforge/verify-scope.conf)']);
  for (const [name, manifest] of [['go', 'go.mod'], ['node', 'package.json'], ['py', 'pyproject.toml'], ['py-old', 'requirements.txt'], ['rs', 'Cargo.toml']] as const) add(name, '.git', manifest);
  // A workspace whose .repo cannot be listed does not hide the others.
  const unreadable = t.dir();
  writeFileSync(join(unreadable, '.repo'), '');
  const [status, detail, items] = repoChecksCheck({ present: [unreadable, ws] });
  const named = ['go', 'node', 'py', 'py-old', 'rs'];
  assert.equal(status, 'pass');
  assert.ok(detail.includes(named.map(name => `${name} (${ws})`).join(', ')), detail);
  assert.doesNotMatch(detail, /declared \(|docs|not-a-clone/);
  assert.deepEqual(items?.map(item => item.name), named);
});

test('a workspace whose .repo cannot be listed is skipped by every check that reads clones, and a linked clone counts only where it did', T, async () => {
  const unreadable = t.dir();
  writeFileSync(join(unreadable, '.repo'), '');
  const ws = t.dir();
  const add = (dir: string, conf: string) => {
    mkdirSync(join(dir, '.polyforge', 'envs'), { recursive: true });
    execFileSync('git', ['init', '-q', dir]);
    writeFileSync(join(dir, 'go.mod'), '');
    if (conf) writeFileSync(join(dir, '.polyforge', 'verify-scope.conf'), conf);
    writeFileSync(join(dir, '.polyforge', 'envs', 'broken.json'), '{');
  };
  const present = [unreadable, ws];
  add(join(ws, '.repo', 'app'), 'host_requires=tool|echo ok|get it\n');
  add(join(ws, '.repo', 'bare'), '');
  const outside = join(t.dir(), 'outside');
  add(outside, '');
  symlinkSync(outside, join(ws, '.repo', 'linked'));

  assert.deepEqual(goEngineClones(present), [join(ws, '.repo', 'app'), join(ws, '.repo', 'bare')]);
  assert.deepEqual(envDeclsRow(present).items?.map(item => item.subject), [`app (${ws})`, `bare (${ws})`]);
  assert.deepEqual((await hostRequiresRow(present, process.env.PATH ?? '', 10_000, process.env)).items?.map(item => item.subject), [`app (${ws})`]);
  assert.deepEqual(repoChecksCheck({ present })[2]?.map(item => item.name), ['bare', 'linked']);
  const home = t.dir();
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Owner\n\temail = owner@example.com\n');
  const savedSeams = { ...seams };
  seams.identityEnv = { GIT_CONFIG_NOSYSTEM: '1' };
  try {
    assert.deepEqual(await gitIdentityCheck(run({ present, env: { HOME: home, PATH: process.env.PATH ?? '' } })),
      ['pass', 'default identity Owner <owner@example.com>; 3 repository clone(s) resolve a committer identity']);
  } finally {
    Object.assign(seams, savedSeams);
  }
});

test('TestDoctorHostRequiresOwnConf', T, async () => {
  const probe = 'go version';
  const conf = readFileSync(join(repoRoot, '.polyforge', 'verify-scope.conf'), 'utf8');
  const ws = join(t.dir(), 'ws');
  hostReqClone(ws, 'self', conf);
  const clone = join(ws, '.repo', 'self');
  // The files this repo's probes read their pins from.
  for (const rel of ['.nvmrc', '.polyforge/Dockerfile.verify', 'tools/gate/lib/pin.sh']) {
    mkdirSync(join(clone, rel, '..'), { recursive: true });
    writeFileSync(join(clone, rel), readFileSync(join(repoRoot, rel)));
  }
  const decls = conf.split('\n').filter(l => l.startsWith('host_requires=')).map(line => {
    const [name, probe, ...hint] = line.slice('host_requires='.length).split('|');
    return { name: name!, probe: probe!, hint: hint.join('|') };
  });
  const decl = decls.find((h) => h.probe === probe);
  assert.ok(decl, `this repo's conf declares no host_requires= whose probe is ${probe}`);
  const unmet = decls.filter((h) => {
    try {
      execFileSync('bash', ['-c', h.probe], { cwd: clone, stdio: 'ignore' });
      return false;
    } catch {
      return true;
    }
  });
  const c = await hostRequiresRow([ws], process.env.PATH ?? '', 30_000, process.env);
  assert.equal(c.status, unmet.length === 0 ? 'pass' : 'fail', c.detail);
  for (const w of ['`self`', ...decls.map((h) => h.name), ...unmet.map((h) => h.hint)]) assert.ok(c.detail.includes(w), w);
});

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
  assert.deepEqual(check([goRepo], '', false), ['skip', 'not run: the daemon is unreachable, so the PATH its steps run under is unknown (start the station (open the Polyforge app and connect to this host), then re-run the doctor)']);
});

test('the command path row lists each tool it resolves as one item of --json, a missing one with its fix', T, () => {
  const goRepo = goWorkspace({ 'go.mod': 'module x.test/app\n' });
  const dir = toolDir('pf', 'git');
  const c = daemonCommandPathCheck(true, dir, [goRepo], []);
  assert.equal(c.status, 'warn');
  assert.deepEqual(c.items?.map(({ hint, ...rest }) => rest), [
    { name: 'pf', status: 'pass', detail: join(dir, 'pf') },
    { name: 'git', status: 'pass', detail: join(dir, 'git') },
    { name: 'go', status: 'warn', detail: `does not resolve (needed by the engine's \`go list\` for ${goRepo})` },
  ]);
  assert.deepEqual(c.items?.slice(0, 2).map(item => item.hint), [undefined, undefined]);
  assert.match(c.items?.[2]?.hint ?? '', /^set `\[host\] command_path`/);
  assert.equal(daemonCommandPathCheck(false, dir, [], []).items, undefined);
});

test('the ladder preserves check items and attaches workspace notes only once', T, async () => {
  const items = [{ name: 'x', status: 'fail' }];
  assert.deepEqual(checkOf('host prerequisites', 'default', ['fail', 'd', items]), { name: 'host prerequisites', status: 'fail', detail: 'd', cell: 'default', items });
  assert.deepEqual(checkOf('pf build', undefined, ['pass', 'd']), { name: 'pf build', status: 'pass', detail: 'd' });
  const ws = t.dir();
  const once = onceRow(() => ['fail', 'd', items]);
  assert.deepEqual(await once(run({ present: [ws, '/elsewhere'], firstCell: new Map([[ws, 'default'], ['/elsewhere', 'other']]) })),
    ['fail', "d; a workspace several Cells map is judged once, in the first Cell's rows: /elsewhere (Cell other)", items]);
});
