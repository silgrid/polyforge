// Go internal/polyforge/cellcfg tests (profile_test, load_test, conflict_test,
// w51/w74/w85b/w159/w239 schema tests) replayed on the TS port.

import { tempDir } from '../../settings/test/config-helpers.ts';
import { expand, norm, q, sub, table, tsAnswer } from '../../../conformance/config-fixture.mts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AmbiguousCwdError, ClassLive, ClassRestartOnly, ScopeHub, ScopeHost, hubFileName, conflicts, discover, hostOnly,
  hostOnlyKeyNames, lookup, matchCwd, nested, normalizeServer, profileOfFile, validName, validNamedProfile,
  deployEnvFileName, unknownProfileDetail, type IndexEntry, type Party, type WorkspaceProjects,
} from '../src/config/cellcfg.ts';

test('TestValidName', () => {
  for (const ok of ['default', 'a', 'alpha', 'a-1', '0abc', 'abcdefghijklmnopqrstuvwxyz012345']) assert.equal(validName(ok), '', ok);
  for (const bad of ['', '-a', 'Alpha', 'a_b', 'a.b', 'abcdefghijklmnopqrstuvwxyz0123456', 'a b']) assert.notEqual(validName(bad), '', bad);
  assert.notEqual(validNamedProfile('default'), '');
  assert.equal(validName('A'), 'profile "A" is not a valid name: it must match [a-z0-9][a-z0-9-]{0,31}');
  assert.equal(validNamedProfile('default'), 'profile "default" is reserved for the Host file cli.toml (cli-default.toml is refused)');
});

test('TestFileNames', () => {
  assert.equal(hubFileName('default'), 'cli.toml');
  assert.equal(hubFileName(''), 'cli.toml');
  assert.equal(hubFileName('alpha'), 'cli-alpha.toml');
  assert.equal(deployEnvFileName('default'), 'deploy.env');
  assert.equal(deployEnvFileName('alpha'), 'deploy-alpha.env');
  for (const [base, want] of [['cli.toml', 'default'], ['cli-alpha.toml', 'alpha'], ['cli-default.toml', 'default'], ['cli-.toml.toml', '.toml']]) {
    assert.equal(profileOfFile(base!), want, base);
  }
  for (const base of ['cli-.toml', 'other.toml', 'cli-a.toml.bak']) assert.equal(profileOfFile(base), null, base);
  assert.equal(unknownProfileDetail('x', '/c'),
    'unknown profile "x": no Cell is configured under that name — expected /c/cli-x.toml (add the Cell in the host page\'s 设置 › AIHub, which writes that file)');
});

test('TestKeyScopes', () => {
  for (const [s, n] of [['', 'daemon_socket'], ['daemon', 'max_concurrent_jobs'], ['daemon', 'harness_root'], ['daemon', 'operator_agent_dir'], ['daemon', 'max_concurrent_bars']]) {
    assert.ok(hostOnly(s!, n!), `${s}/${n} must be Host-only`);
  }
  for (const [s, n] of [['', 'server'], ['', 'api_key'], ['daemon', 'cell_max_concurrent_jobs'], ['model', 'source'], ['workspace', '/x']]) {
    assert.ok(!hostOnly(s!, n!), `${s}/${n} must be a Cell key`);
  }
});

test('TestContainerEngineIsHostOnlyRestartOnly', () => {
  const k = lookup('daemon', 'container_engine');
  assert.ok(k !== null);
  assert.deepEqual([k.section, k.scope, k.class], ['daemon', ScopeHost, ClassRestartOnly]);
  assert.ok(hostOnly('daemon', 'container_engine'));
  assert.ok(hostOnlyKeyNames().includes('container_engine'));
});

test('the removed automatic-reply keys are no Cell keys', () => {
  for (const name of ['ask_auto_reply_enabled', 'ask_auto_reply_timeout', 'ask_warm_window']) assert.equal(lookup('daemon', name), null, name);
});

test('TestW51ErrorPatternKeysHostOnlyLive', () => {
  for (const name of ['transient_error_patterns', 'model_error_patterns', 'slow_model_median_latency', 'slow_model_p90_latency']) {
    const k = lookup('daemon', name);
    assert.ok(k !== null && k.scope === ScopeHost && k.class === ClassLive && k.section === 'daemon', name);
    assert.ok(hostOnly('daemon', name));
  }
  for (const name of ['transient_error_patterns', 'slow_model_p90_latency']) assert.ok(hostOnlyKeyNames().includes(name));
});

test('TestW74MaxConcurrentTasksHostOnlyLive', () => {
  const k = lookup('daemon', 'max_concurrent_tasks');
  assert.ok(k !== null && k.scope === ScopeHost && k.class === ClassLive && k.section === 'daemon');
  assert.ok(hostOnly('daemon', 'max_concurrent_tasks'));
  assert.ok(hostOnlyKeyNames().includes('max_concurrent_tasks'));
});

test('TestW85bCatalogKeysHostOnlyLive', () => {
  for (const name of ['default', 'cheap', 'mid', 'a-tier-name-of-forty']) {
    const k = lookup('step_tiers', name);
    assert.ok(k !== null && k.scope === ScopeHost && k.class === ClassLive && k.section === 'step_tiers', name);
    assert.ok(hostOnly('step_tiers', name));
  }
  assert.ok(hostOnlyKeyNames().includes('step_tiers'));
});

test('hostOnlyKeyNames: the sorted refusal list (read-only layout_version excluded)', () => {
  assert.deepEqual(hostOnlyKeyNames(), [
    'bar_load_threshold', 'container_engine', 'daemon_socket', 'harness_root', 'max_concurrent_bars', 'max_concurrent_jobs',
    'max_concurrent_tasks', 'model_error_patterns', 'operator_agent_dir', 'python', 'slow_model_median_latency',
    'slow_model_p90_latency', 'step_tiers', 'transient_error_patterns',
  ]);
});

test('TestDiscover', () => {
  const dir = tempDir();
  for (const f of ['cli.toml', 'cli-alpha.toml', 'cli-default.toml', 'cli-Bad.toml', 'notes.txt']) writeFileSync(join(dir, f), '', { mode: 0o600 });
  const got = discover(dir);
  assert.equal(got.length, 3);
  const by = new Map(got.map((c) => [c.profile, c]));
  assert.equal(by.get('alpha')!.nameErr, '');
  assert.notEqual(by.get('default')!.nameErr, '');
  assert.notEqual(by.get('Bad')!.nameErr, '');
  assert.deepEqual(got.map((c) => c.profile), ['Bad', 'alpha', 'default'], 'sorted by profile, byte order');
  mkdirSync(join(dir, 'instances'));
  assert.throws(() => discover(dir), /the instances\/ directory is not a configuration form/);
  assert.deepEqual(discover(join(dir, 'absent')), []);
});

test('TestMatchCwd', () => {
  const a = tempDir();
  const b = tempDir();
  const sub = join(a, 'deep', 'er');
  mkdirSync(sub, { recursive: true });
  const idx: IndexEntry[] = [{ profile: 'default', workspace: b, projects: ['d'] }, { profile: 'alpha', workspace: a, projects: ['x'] }];
  assert.equal(matchCwd(idx, sub, ''), 'alpha');
  assert.equal(matchCwd(idx, b, 'unrelated'), 'default');
  assert.equal(matchCwd(idx, tempDir(), ''), null);
});

test('TestMatchCwdSharedDirectory', () => {
  const shared = tempDir();
  const elsewhere = tempDir();
  const idx: IndexEntry[] = [
    { profile: 'beta', workspace: shared, projects: ['b1'] },
    { profile: 'alpha', workspace: shared, projects: ['a1', 'a2'] },
    { profile: 'alpha', workspace: elsewhere, projects: ['a3'] },
    { profile: 'default', workspace: tempDir(), projects: ['b1x'] },
  ];
  for (const [hint, want] of [['a2', 'alpha'], ['b1', 'beta'], ['a3', 'alpha']]) assert.equal(matchCwd(idx, shared, hint!), want, hint);
  for (const hint of ['', 'ghost', 'b1x']) {
    let err: unknown;
    try {
      matchCwd(idx, shared, hint);
    } catch (e) {
      err = e;
    }
    assert.ok(err instanceof AmbiguousCwdError, hint);
    assert.deepEqual(err.candidates.map((c) => c.profile), ['alpha', 'beta']);
    for (const want of ['Cell alpha maps project(s) a1, a2', 'Cell beta maps project(s) b1', '--project', '<project>#<seq>', '--profile', 'nothing was sent']) {
      assert.ok(err.message.includes(want), want);
    }
  }
  try {
    matchCwd(idx, shared, 'ghost');
  } catch (e) {
    assert.equal((e as Error).message,
      `the working directory ${shared} is a workspace of 2 Cells (Cell alpha maps project(s) a1, a2 in ${shared}; Cell beta maps project(s) b1 in ${shared}) and project "ghost" picks none of them, so the command's Cell is ambiguous and nothing was sent — name the project with --project <project> or the work item as <project>#<seq>, or name the Cell with --profile <name>`);
  }
});

test('TestNormalizeServer', () => {
  for (const [input, want] of [
    ['http://Hub.example:8420/', 'http://hub.example:8420'],
    ['http://hub.example', 'http://hub.example:80'],
    ['https://hub.example/api/v1', 'https://hub.example:443'],
  ]) assert.equal(normalizeServer(input!), want);
  for (const bad of ['', 'hub.example', 'ftp://x']) assert.throws(() => normalizeServer(bad), bad);
  assert.throws(() => normalizeServer('  '), /^Error: server is empty$/);
  assert.throws(() => normalizeServer('hub.example'), { message: 'server "hub.example" is not an absolute http(s) URL' });
  assert.throws(() => normalizeServer('ftp://x'), { message: 'server "ftp://x" is not an http(s) URL' });
});

test('TestConflictsAreLoadOrderIndependent', () => {
  const def: Party = { profile: 'default', server: 'http://a:1', workspaces: [] };
  const alpha: Party = { profile: 'alpha', server: 'http://shared:2/', workspaces: [] };
  const beta: Party = { profile: 'beta', server: 'http://SHARED:2', workspaces: [] };
  const gamma: Party = { profile: 'gamma', server: 'http://c:3', workspaces: [] };
  for (const order of [[alpha, beta, gamma], [gamma, beta, alpha]]) {
    const got = conflicts(def, order);
    assert.ok(got.get('alpha') && got.get('beta'));
    assert.ok(!got.has('gamma'));
    assert.equal(got.get('alpha'), 'conflicts with Cell beta: same AIHub server http://shared:2');
  }
  const got = conflicts(def, [{ profile: 'x', server: 'http://A:1/', workspaces: [] }]);
  assert.equal(got.get('x'), 'conflicts with the default Cell: same AIHub server http://a:1');
});

const ws = (path: string, ...projects: string[]): WorkspaceProjects[] => [{ path, projects }];

test('TestWorkspaceOverlapResolvesSymlinks', () => {
  const root = tempDir();
  const dir = join(root, 'ws');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  const link = join(root, 'link');
  symlinkSync(dir, link);
  const def: Party = { profile: 'default', server: 'http://a:1', workspaces: ws(dir, 'e2e') };
  let got = conflicts(def, [
    { profile: 'alias', server: 'http://b:1', workspaces: ws(link, 'e2e') },
    { profile: 'shared', server: 'http://e:1', workspaces: ws(link, 'other') },
    { profile: 'free', server: 'http://d:1', workspaces: ws(tempDir(), 'e2e') },
  ]);
  assert.equal(got.get('alias'), `conflicts with the default Cell: workspace ${dir} maps project(s) e2e in both Cells (a directory's project names one Cell)`);
  assert.ok(!got.has('shared') && !got.has('free'));
  got = conflicts(def, [{ profile: 'child', server: 'http://c:1', workspaces: ws(join(link, 'sub'), 'deep') }]);
  assert.equal(got.get('child'), `conflicts with the default Cell: workspace ${join(dir, 'sub')} overlaps ${dir}`);
});

test('TestSharedDirectorySameProjectIsOrderIndependent', () => {
  const dir = tempDir();
  const alpha: Party = { profile: 'alpha', server: 'http://a:1', workspaces: ws(dir, 'p', 'q') };
  const beta: Party = { profile: 'beta', server: 'http://b:1', workspaces: ws(dir, 'q') };
  const gamma: Party = { profile: 'gamma', server: 'http://c:1', workspaces: ws(dir, 'r') };
  const def: Party = { profile: 'default', server: 'http://d:1', workspaces: ws(dir, 's') };
  for (const order of [[alpha, beta, gamma], [gamma, beta, alpha]]) {
    const got = conflicts(def, order);
    for (const p of ['alpha', 'beta']) assert.ok(got.get(p)!.includes('maps project(s) q in both Cells'), p);
    assert.ok(!got.has('gamma'));
  }
  const got = conflicts({ profile: 'default', server: '', workspaces: ws(dir, 'r') }, [gamma]);
  assert.ok(got.get('gamma')!.includes('conflicts with the default Cell'));
  assert.equal(nested(dir, dir), false);
});

test('conflicts: several reasons join with "; ", a repeated reason is not repeated', () => {
  const dir = tempDir();
  const a: Party = { profile: 'a', server: 'http://s:1', workspaces: ws(dir, 'p') };
  const b: Party = { profile: 'b', server: 'http://s:1', workspaces: ws(dir, 'p') };
  const c: Party = { profile: 'c', server: 'http://t:1', workspaces: ws(dir, 'p') };
  const got = conflicts(null, [c, b, a]);
  assert.equal(got.get('a'), `conflicts with Cell b: same AIHub server http://s:1; conflicts with Cell c: workspace ${dir} maps project(s) p in both Cells (a directory's project names one Cell)`);
});

test('discovery, normalization, matching and conflicts agree with the recorded answers', { timeout: 120_000 }, () => {
  const dir = sub('b2-hs-x');
  const shared = sub('b2-hs-shared-x');
  mkdirSync(join(shared, 'sub'));
  symlinkSync(shared, join(sub('b2-hs-l-x'), 'alias'));
  const hs = table.host_sets;
  for (const [n, body] of Object.entries(hs.files)) writeFileSync(join(dir, n), expand(body), { mode: 0o600 });
  mkdirSync(join(dir, 'cli-dir.toml'));
  assert.deepEqual(norm({ ok: true, files: discover(dir).map((f) => ({ profile: q(f.profile), path: q(f.path), name_err: q(f.nameErr) })) }), hs.discover);
  const cc = table.cellcfg;
  for (const { raw, go } of cc.normalize_server) assert.deepEqual(tsAnswer(() => ({ ok: true, value: q(normalizeServer(raw)) })), go, JSON.stringify(raw));

  const a = sub('b2-ma-x');
  sub('b2-mb-x');
  mkdirSync(join(a, 'deep', 'er'), { recursive: true });
  symlinkSync(a, join(sub('b2-ml-x'), 'l'));
  sub('b2-mx-x');
  const index = expand(cc.match_cwd.index);
  for (const m of cc.match_cwd.queries) {
    assert.deepEqual(norm(tsAnswer(() => {
      const p = matchCwd(index, expand(m.cwd), m.project);
      return { ok: true, matched: p !== null, profile: q(p ?? '') };
    })), m.go, `${m.cwd} ${m.project}`);
  }

  for (const c of cc.conflicts) {
    const got = conflicts(expand(c.def), expand(c.named));
    assert.deepEqual(norm({ ok: true, invalid: Object.fromEntries([...got].map(([k, v]) => [q(k), q(v)])) }), c.go, JSON.stringify(c.def));
  }
});
