import { tempDir } from './cells/harness.ts';
import { diagnosticString as q } from '@polyforge/kernel';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AmbiguousCwdError, conflicts, matchCwd, nested, normalizeServer, validName, configFile,
  deployEnvFileName, unknownProfileDetail, type IndexEntry, type Party, type WorkspaceProjects,
} from '@polyforge/settings';

test('TestValidName', () => {
  for (const ok of ['default', 'a', 'alpha', 'a-1', '0abc', 'abcdefghijklmnopqrstuvwxyz012345']) assert.equal(validName(ok), '', ok);
  for (const bad of ['', '-a', 'Alpha', 'a_b', 'a.b', 'abcdefghijklmnopqrstuvwxyz0123456', 'a b']) assert.notEqual(validName(bad), '', bad);
  assert.equal(validName('A'), 'profile "A" is not a valid name: it must match [a-z0-9][a-z0-9-]{0,31}');
});

test('TestFileNames', () => {
  assert.equal(deployEnvFileName('default'), 'deploy.env');
  assert.equal(deployEnvFileName('alpha'), 'deploy-alpha.env');
  assert.equal(unknownProfileDetail('x', '/c'),
    'unknown profile "x": no AIHub connection is configured under that name — add it in 设置 › AIHub (/c/config.toml)');
});

test('TestKeyScopes: a hub cannot override host-only keys or retired settings', async t => {
  const file = configFile(join(tempDir(t), 'config.toml'));
  const section = { hub: 'a' };
  const initial = file.read(section);
  for (const key of ['socket', 'harness_root', 'operator_agent_dir', 'container_engine', 'heavy_slots', 'max_tasks',
    'model_error_patterns', 'transient_error_patterns', 'slow_model_median', 'slow_model_p90', 'default_models',
    'ask_auto_reply_enabled', 'ask_auto_reply_timeout', 'ask_warm_window']) {
    await assert.rejects(file.update(section, { server: 'https://a.test', [key]: 'invalid' }, initial), key);
    assert.deepEqual(file.read(section), initial);
  }
});

test('TestMatchCwd', t => {
  const a = tempDir(t);
  const b = tempDir(t);
  const sub = join(a, 'deep', 'er');
  mkdirSync(sub, { recursive: true });
  const idx: IndexEntry[] = [{ profile: 'default', workspace: b, projects: ['d'] }, { profile: 'alpha', workspace: a, projects: ['x'] }];
  assert.equal(matchCwd(idx, sub, ''), 'alpha');
  assert.equal(matchCwd(idx, b, 'unrelated'), 'default');
  assert.equal(matchCwd(idx, tempDir(t), ''), null);
});

test('TestMatchCwdSharedDirectory', t => {
  const shared = tempDir(t);
  const elsewhere = tempDir(t);
  const idx: IndexEntry[] = [
    { profile: 'beta', workspace: shared, projects: ['b1'] },
    { profile: 'alpha', workspace: shared, projects: ['a1', 'a2'] },
    { profile: 'alpha', workspace: elsewhere, projects: ['a3'] },
    { profile: 'default', workspace: tempDir(t), projects: ['b1x'] },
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

test('TestWorkspaceOverlapResolvesSymlinks', t => {
  const root = tempDir(t);
  const dir = join(root, 'ws');
  mkdirSync(join(dir, 'sub'), { recursive: true });
  const link = join(root, 'link');
  symlinkSync(dir, link);
  const def: Party = { profile: 'default', server: 'http://a:1', workspaces: ws(dir, 'e2e') };
  let got = conflicts(def, [
    { profile: 'alias', server: 'http://b:1', workspaces: ws(link, 'e2e') },
    { profile: 'shared', server: 'http://e:1', workspaces: ws(link, 'other') },
    { profile: 'free', server: 'http://d:1', workspaces: ws(tempDir(t), 'e2e') },
  ]);
  assert.equal(got.get('alias'), `conflicts with the default Cell: workspace ${dir} maps project(s) e2e in both Cells (a directory's project names one Cell)`);
  assert.ok(!got.has('shared') && !got.has('free'));
  got = conflicts(def, [{ profile: 'child', server: 'http://c:1', workspaces: ws(join(link, 'sub'), 'deep') }]);
  assert.equal(got.get('child'), `conflicts with the default Cell: workspace ${join(dir, 'sub')} overlaps ${dir}`);
});

test('TestSharedDirectorySameProjectIsOrderIndependent', t => {
  const dir = tempDir(t);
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

test('conflicts: several reasons join with "; ", a repeated reason is not repeated', t => {
  const dir = tempDir(t);
  const a: Party = { profile: 'a', server: 'http://s:1', workspaces: ws(dir, 'p') };
  const b: Party = { profile: 'b', server: 'http://s:1', workspaces: ws(dir, 'p') };
  const c: Party = { profile: 'c', server: 'http://t:1', workspaces: ws(dir, 'p') };
  const got = conflicts(null, [c, b, a]);
  assert.equal(got.get('a'), `conflicts with Cell b: same AIHub server http://s:1; conflicts with Cell c: workspace ${dir} maps project(s) p in both Cells (a directory's project names one Cell)`);
});

test('normalization, matching and conflicts agree with the recorded answers', { timeout: 120_000 }, t => {
  const root = tempDir(t);
  const sub = (name: string) => { const path = join(root, name); mkdirSync(path); return path; };
  const tsAnswer = (call: () => unknown) => {
    try { return call(); } catch (error) {
      return { ok: false, error: q((error as Error).message), types: error instanceof AmbiguousCwdError ? ['AmbiguousCwdError'] : [] };
    }
  };
  const cc = JSON.parse(readFileSync(new URL('./cells/fixtures/connections.json', import.meta.url), 'utf8').replaceAll('<root>', root));
  const shared = sub('b2-hs-shared-x');
  mkdirSync(join(shared, 'sub'));
  symlinkSync(shared, join(sub('b2-hs-l-x'), 'alias'));
  for (const { raw, go } of cc.normalize_server) assert.deepEqual(tsAnswer(() => ({ ok: true, value: q(normalizeServer(raw)) })), go, JSON.stringify(raw));
  const a = sub('b2-ma-x');
  sub('b2-mb-x');
  mkdirSync(join(a, 'deep', 'er'), { recursive: true });
  symlinkSync(a, join(sub('b2-ml-x'), 'l'));
  sub('b2-mx-x');
  for (const m of cc.match_cwd.queries) {
    assert.deepEqual(tsAnswer(() => {
      const p = matchCwd(cc.match_cwd.index, m.cwd, m.project);
      return { ok: true, matched: p !== null, profile: q(p ?? '') };
    }), m.go, `${m.cwd} ${m.project}`);
  }
  for (const c of cc.conflicts) {
    const got = conflicts(c.def, c.named);
    assert.deepEqual({ ok: true, invalid: Object.fromEntries([...got].map(([k, v]) => [q(k), q(v)])) }, c.go, JSON.stringify(c.def));
  }
});
