import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, copyFileSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { tmpdir } from 'node:os';

const lint = resolve('tools/archlint/archlint.mjs');
const move = resolve('tools/archmove/archmove.mjs');
const map = 'tools/archmove/files.tsv';
const pending = '.polyforge/arch-pending.tsv';
function repo(t, files, rows = []) {
  const cwd = mkdtempSync(join(tmpdir(), 'arch-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  const write = (p, text) => {
    mkdirSync(dirname(join(cwd, p)), { recursive: true });
    writeFileSync(join(cwd, p), text);
  };
  const read = p => readFileSync(join(cwd, p), 'utf8');
  const run = (...args) => {
    const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, GATE_BASE: '' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const fails = (...args) => {
    const r = spawnSync(process.execPath, args, { cwd, encoding: 'utf8', env: { ...process.env, GATE_BASE: '' } });
    assert.equal(r.status, 1);
    return r.stderr;
  };
  git('init', '-q');
  write(map, rows.map(r => r.join('\t') + '\n').join(''));
  mkdirSync(join(cwd, '.polyforge'), { recursive: true });
  copyFileSync('.polyforge/arch.tsv', join(cwd, '.polyforge/arch.tsv'));
  for (const [p, text] of Object.entries(files)) write(p, text);
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  };
  commit();
  return { run, fails, git, read, write, commit };
}

test('canonical source and destination identify each edge, including type imports and JS', t => {
  const { run } = repo(t, {
    'packages/kernel/src/model/x.ts': `import type {X} from 'node:fs'; import '../store/s.ts'; import('@polyforge/contract');`,
    'packages/kernel/src/store/s.ts': `export * from '../service/s.ts';`,
    'packages/kernel/src/service/s.ts': `import 'node:http';`,
    'packages/workspace/src/index.mjs': `export * from '@polyforge/hub'; require('../../identity/src/x.ts');`,
    'packages/workitem/src/model/x.ts': `type S = import('../../service/a.ts').A;`,
    'packages/hub/src/index.ts': `import '@polyforge/workspace';`,
    'packages/settings/src/index.ts': `import '../../../apps/pf/src/main.ts';`,
    'apps/pf/src/main.ts': `import '@polyforge/session'; import '@polyforge/contract/deep';`,
    'packages/ui/src/execution/index.ts': `import '../session/index.ts'; import '../memory/index.ts';`,
    'internal/hub/h.go': `package hub\nimport (\n x "example/internal/execution"\n)`,
    'packages/memory/test/read.test.ts': `test('PF321 reads', () => {}); it('M04 formats', f)`,
    'internal/aihub/h_test.go': `package aihub\nfunc TestW123Read(t *testing.T) {}`,
    'apps/a/a.ts': 'export const n=1;', 'apps/b/b.ts': 'export const n=1;',
    'apps/b/src/main.ts': `import '../../a/src/w.ts';`,
    'apps/b/test/harness.test.ts': `import '../../a/src/w.ts';`,
    'apps/b/build.mjs': `import '../a/src/w.ts';`,
    'packages/hub/src/x.ts': `import '../../identity/src/index.ts';`,
    'packages/ui/src/session/pane.ts': `import '../kit/pane.ts';`,
  });
  const rows = run(lint, '--list');
  for (const issue of [/model.*node:fs/, /model.*store\/s/, /store.*service\/s/, /http.*node:http/,
    /edge.*kernel.*contract/, /edge.*workspace.*identity/, /edge.*hub.*workspace/, /edge.*settings.*apps/,
    /deep.*apps\/pf.*contract/, /edge.*ui-execution.*ui-memory/, /edge.*internal\/hub.*execution/,
    /name.*PF321/, /name.*M04/, /name.*TestW123Read/, /duplicate.*a\.ts.*b\.ts/,
    /app\tapps\/b\/src\/main\.ts\tapps\/a\/src\/w\.ts/,
    /relative\tpackages\/hub\/src\/x\.ts\tpackages\/identity\/src\/index\.ts/]) assert.match(rows, issue);
  assert.doesNotMatch(rows, /edge.*workspace.*hub|edge.*ui-execution.*ui-session|deep.*session/);
  assert.doesNotMatch(rows, /relative.*ui\/src\/session/);
  // Only an application's production code (src) owes the no-other-app rule; a
  // test harness or build script boots the apps it tests.
  assert.doesNotMatch(rows, /app\tapps\/b\/(test|build)/);
});

test('exact workspace exports resolve to their tracked files without granting access to internals', t => {
  const { run } = repo(t, {
    'packages/session/package.json': JSON.stringify({
      name: '@polyforge/session',
      exports: {
        '.': './src/index.ts',
        './service': './index.ts',
        './api': { source: './index.ts', default: './dist/api.mjs' },
        './impl': './src/private.ts',
        './*': { source: './src/*/index.ts', default: './dist/*.mjs' },
      },
    }),
    'packages/session/index.ts': 'export const entry = 1;',
    'packages/session/src/index.ts': 'export const base = 2;',
    'packages/session/src/service/index.ts': 'export const service = 3;',
    'packages/session/src/private.ts': 'export const internal = 4;',
    'packages/session/src/driver/index.ts': 'export const driver = 5;',
    'packages/kernel/src/index.ts': `import '@polyforge/session/api';`,
    'apps/pf/src/main.ts': `
      import '@polyforge/session';
      import '@polyforge/session/service';
      import '@polyforge/session/impl';
      import '@polyforge/session/driver';`,
    'apps/pf/src/other.ts': `import '../../../packages/session/src/service/index.ts';`,
  });
  assert.deepEqual(run(lint, '--list').trim().split('\n'), [
    'deep\tapps/pf/src/main.ts\tpackages/session/src/driver/index.ts',
    'deep\tapps/pf/src/main.ts\tpackages/session/src/private.ts',
    'deep\tapps/pf/src/other.ts\tpackages/session/src/service/index.ts',
    'edge\tkernel\tpackages/kernel/src/index.ts\tsession\tpackages/session/index.ts',
    'relative\tapps/pf/src/other.ts\tpackages/session/src/service/index.ts',
  ]);
});

test('model subpath exports open only the declared model index', t => {
  const { run } = repo(t, {
    'packages/execution/package.json': JSON.stringify({ name: '@polyforge/execution', exports: {
      '.': './src/index.ts', './model': './src/model/index.ts', './secret': './src/model/other.ts',
    } }),
    'packages/execution/src/index.ts': 'export const entry = 1;',
    'packages/execution/src/model/index.ts': 'export const model = 1;',
    'packages/execution/src/model/other.ts': 'export const other = 1;',
    'packages/ui/src/execution/allowed.ts': `import '@polyforge/execution/model'; export const allowed = 1;`,
    'packages/ui/src/execution/other.ts': `import '@polyforge/execution/secret'; export const other = 1;`,
    'packages/ui/src/workflow/disallowed.ts': `import '@polyforge/execution/model'; export const disallowed = 1;`,
  });
  const rows = run(lint, '--list');
  assert.doesNotMatch(rows, /execution\/allowed\.ts/);
  assert.match(rows, /deep\tpackages\/ui\/src\/execution\/other\.ts\tpackages\/execution\/src\/model\/other\.ts/);
  assert.match(rows, /edge\tui-workflow\tpackages\/ui\/src\/workflow\/disallowed\.ts\texecution\tpackages\/execution\/src\/model\/index\.ts/);
});

test('desktop consumes UI through explicit workspace indexes only', t => {
  const { run } = repo(t, {
    'packages/ui/package.json': JSON.stringify({ name: '@polyforge/ui', exports: {
      './session': './src/session/index.ts', './session/pane': './src/session/pane/index.ts',
      './kit': './src/kit/missing.ts', './workspace': './src/session/index.ts', './files': './src/files/private.ts',
      './memory': './src/memory/internal/index.ts',
    } }),
    'packages/ui/src/session/pane/index.ts': 'export const pane = true;',
    'packages/ui/src/kit/index.ts': 'export const kit = true;',
    'packages/ui/src/files/private.ts': 'export const hidden = true;',
    'packages/ui/src/memory/internal/index.ts': 'export const internal = true;',
    'apps/desktop/src/bad.ts': `import '@polyforge/ui/kit'; import '@polyforge/ui/workspace'; import '@polyforge/ui/files'; import '@polyforge/ui/memory';`,
    'packages/ui/src/session/index.ts': 'export const session = true;',
    'packages/ui/src/settings/index.ts': 'export const settings = true;',
    'apps/desktop/src/main.ts': `import '@polyforge/ui/session'; import '@polyforge/ui/session/pane'; import '@polyforge/ui/settings';`,
    'apps/desktop/src/other.ts': `import '../../../packages/ui/src/session/index.ts';`,
  });
  assert.deepEqual(run(lint, '--list').trim().split('\n'), [
    'deep\tapps/desktop/src/bad.ts\tpackages/ui/src/files/private.ts',
    'deep\tapps/desktop/src/bad.ts\tpackages/ui/src/kit/index.ts',
    'deep\tapps/desktop/src/bad.ts\tpackages/ui/src/memory/internal/index.ts',
    'deep\tapps/desktop/src/bad.ts\tpackages/ui/src/session/index.ts',
    'deep\tapps/desktop/src/main.ts\tpackages/ui/src/settings/index.ts',
    'deep\tapps/desktop/src/other.ts\tpackages/ui/src/session/index.ts',
    'relative\tapps/desktop/src/other.ts\tpackages/ui/src/session/index.ts',
  ]);
});

test('missing rows in old trees are errors, new domain files including reach are owned', t => {
  const { fails } = repo(t, {
    'packages/pf-engine/missing.ts': 'a', 'webui/missing.css': 'b', 'workflows/develop/unknown': 'c',
    'packages/contract/test/reach.test.ts': 'd', 'packages/contract/test/reach-extra.ts': 'e',
  });
  const errors = fails(lint);
  for (const file of ['missing.ts', 'missing.css', 'unknown']) assert.ok(errors.includes(file));
  assert.doesNotMatch(errors, /reach/);
});

test('no architecture debt can be hidden by adding a ledger, even in the baseline', t => {
  const p = 'packages/kernel/src/a.ts';
  const { run, fails, write, commit } = repo(t, { [p]: `import '@polyforge/hub';` });
  const before = run(lint, '--list');
  assert.match(fails(lint), /hub/);
  write(pending, before);
  assert.match(fails(lint), /pending/);
  commit();
  assert.match(fails(lint), /pending/);
  const seeded = repo(t, { [p]: `import '@polyforge/hub';`, [pending]: before });
  assert.match(seeded.fails(lint), /hub/);
  seeded.write(p, `import '@polyforge/workitem';`);
  assert.match(seeded.fails(lint), /workitem/);
  assert.equal(seeded.read(pending), before);
  seeded.write(p, 'export {};');
  assert.match(seeded.fails(lint), /pending/);
  seeded.write(pending, '');
  assert.match(seeded.fails(lint), /pending/);
  seeded.git('rm', '-f', pending);
  seeded.run(lint);
});

test('moves rewrite imports, calculated paths, split path literals and whole workspace references once', t => {
  const old = 'packages/pf-cli';
  const kernel = `${old}/src/kernel/command.ts`;
  const file = `${old}/src/verbs/doctor/host.ts`;
  const boot = 'apps/workstation/bundle/build-station.mjs';
  const { run, git, read, write } = repo(t, {
    [kernel]: `const spec = '../verbs/' + dir + '/index.ts'; import './flags.ts';`,
    [`${old}/src/kernel/flags.ts`]: `export * from '../verbs/doctor/host.ts';`,
    [`${old}/src/verbs/doctor/index.ts`]: `export * from './host.ts';`,
    [file]: `import '../../kernel/flags.ts'; import 'node:http';`,
    [`${old}/package.json`]: '{"name":"@polyforge/pf-cli"}',
    'package.json': '{"workspaces":["packages/*"]}',
    [boot]: `export const service = resolve(here, '..', 'service'); join(repo,'packages','pf-cli','src','kernel'); import '../../../packages/pf-cli/src/kernel/command.ts';`,
    'apps/workstation/service/src.ts': 'export const entry = 1;',
    'AGENTS.md': file, 'tools/gate/groups.tsv': `bash tools/test-unit.sh ${old}`,
    '.polyforge/verify-scope.conf': `component=cli|${old}\n`,
    'test/path_test.go': `p := filepath.Join(root, "packages", "pf-cli", "src", "kernel")`,
    'conformance/golden/x.meta.json': `{"command":"node ${kernel}"}`,
  }, [
    ...['src/kernel/command.ts', 'src/kernel/flags.ts', 'src/verbs/doctor/index.ts', 'package.json']
      .map(p => [`${old}/${p}`, 'apps', 'M12', `apps/pf/${p}`, '-']),
    [file, 'host', 'M08', 'packages/host/src/doctor/host.ts', '-'],
    [boot, 'apps', 'M08', 'apps/station/bundle/build-station.mjs', '-'],
    ['apps/workstation/service/src.ts', 'apps', 'M12', 'apps/station/src/src.ts', '-'],
  ]);
  const before = run(lint, '--list');
  run(move, 'M08');
  assert.equal(read('AGENTS.md'), 'packages/host/src/doctor/host.ts');
  assert.match(read(`${old}/src/kernel/flags.ts`), /host\/src\/doctor\/host.ts/);
  assert.equal(run(lint, '--list'), before);
  run(move, 'M12');
  const builder = read('apps/station/bundle/build-station.mjs');
  assert.match(builder, /'apps',\s*'pf',\s*'src',\s*'kernel'/);
  assert.match(builder, /resolve\(repo, 'apps\/station\/src'\)/);
  assert.match(read('test/path_test.go'), /"apps", "pf"/);
  assert.match(read('apps/pf/src/kernel/command.ts'), /\.\.\/verbs\//);
  assert.match(read('conformance/golden/x.meta.json'), /apps\/pf\/src\/kernel/);
  assert.match(read('.polyforge/verify-scope.conf'), /apps\/pf/);
  assert.match(read('tools/gate/groups.tsv'), /apps\/pf/);
  assert.ok(JSON.parse(read('package.json')).workspaces.includes('apps/pf'));
  git('add', '.');
  run(move, 'M12');
  assert.equal(git('diff'), '');
  write('AGENTS.md', file);
  run(move, 'M08');
  assert.equal(git('diff'), '');
});
