import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';
import { requiredGroups } from '../result.mjs';

const read = file => readFileSync(file, 'utf8');
const unit = groupsTsv.split('\n').find(line => line.startsWith('item\tG8\tunit-packages\t')).split('\t');

function fixture(t) {
  const cwd = tempDir(t);
  const put = (file, text) => {
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    writeFileSync(join(cwd, file), text);
  };
  const git = (...args) => execFileSync('git', args, { cwd });
  const commit = () => {
    git('add', '.');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'fixture');
  };
  git('init', '-q');
  put('root', 'test');
  commit();
  const shell = (body, env) => execFileSync('bash', ['-euc', `
    source "$GATE/lib/groups.sh"
    source "$GATE/lib/record.sh"
    utc() { echo now; }
    say() { :; }
    ${body}`], { cwd, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: undefined, REPO: cwd, GATE: gateDir, ...env } });
  return { cwd, put, commit, shell };
}

test('every gate runs the native host matrix', () => {
  assert.match(groupsTsv, /^group\tG5\tnever\talways$/m);
  assert.match(groupsTsv, /^item\tG5\thost-native\tcmd\tnetns\t"\$GATE_NODE" .*--test apps\/hostop\/test\/\*\.test\.mjs$/m);
});

test('scenario replay is manual only: no gate round selects it, not even --release', t => {
  assert.ok(!requiredGroups(groupsTsv, false).includes('SC'));
  assert.ok(!requiredGroups(groupsTsv, true).includes('SC'));
  assert.match(groupsTsv, /^group\tSC\tnever\tmanual$/m);
  assert.match(groupsTsv, /^item\tSC\treplay\tcmd\thost\t"\$GATE_NODE" --conditions=source tools\/scenario\/run.mjs --scenario all --times 3$/m);
  const { shell, put, commit } = fixture(t);
  const selected = (group, release, base) => shell(`if gate_due ${group} ${release} ${base}; then echo yes; else echo no; fi`).trim();
  assert.equal(selected('SC', 0, 'HEAD'), 'no');
  assert.equal(selected('SC', 1, 'HEAD'), 'no');
  assert.equal(selected('Q', 0, 'HEAD'), 'yes');
  for (const path of ['packages/execution/src/x.ts', '_butler/a', 'workflows/_butler/common.md', 'workflows/_butler/ticket.md', 'tools/scenario/lib/check.mjs']) {
    put(path, 'test');
    commit();
    assert.equal(selected('SC', 0, 'HEAD^'), 'no', path);
    assert.equal(selected('SC', 1, 'HEAD^'), 'no', path);
  }
});

test('KIT leaves out exactly what its command hides', t => {
  const [policy] = groupsTsv.match(/(?<=^group\tKIT\t)\S+/m);
  const [command] = groupsTsv.match(/(?<=^item\tKIT\trelease-selftest\t.*\t)[^\t]+$/m);
  const hidden = [...command.matchAll(/mount -t tmpfs none (\S+) && /g)].map(([, dir]) => dir);
  const [, names] = /^tree-except:\^apps\/\(([a-z|]+)\)\/test\/$/.exec(policy);
  assert.deepEqual(hidden, names.split('|').map(name => `apps/${name}/test`));
  const { put, commit, shell } = fixture(t);
  const fingerprint = path => { put(path, `${path} again`); commit(); return shell('gate_group_fingerprint KIT tools'); };
  let last = fingerprint('root');
  for (const dir of hidden) assert.equal(fingerprint(`${dir}/deep/new.spec.ts`), last, dir);
  for (const path of ['tools/release/lib/common.sh', 'packages/ui/src/page.ts', 'apps/desktop/src/main.ts', 'apps/pf/test/a.test.ts']) {
    const now = fingerprint(path);
    assert.notEqual(now, last, path);
    last = now;
  }
});

test('only green units with matching transitive trees, shared inputs and toolchain are reused', t => {
  assert.deepEqual(unit.slice(3, 5), ['items', 'netns']);
  const { cwd, put, commit, shell } = fixture(t);
  const out = tempDir(t), records = tempDir(t);
  const packages = ['base', 'a', 'b', 'c', 'd', 'ui', 'contract'];
  const contract = 'packages/contract';
  put(`${contract}/test/reach.test.ts`, `console.log('check.cjs');`);
  put('.polyforge/arch.tsv', [
    `contract\t${contract}/**\t0\tbase`, 'base\tpackages/base/**\t0\t-', 'a\tpackages/a/**\t1\t-', 'b\tpackages/b/**\t2\ta',
    'c\tpackages/c/**\t3\tb', 'd\tpackages/d/**\t1\t-', 'ui-b\tpackages/ui/src/b/**\t6\tb/model', 'ui\tpackages/ui/**\t6\tui-*',
  ].join('\n'));
  put('package.json', JSON.stringify({ workspaces: ['packages/*'] }));
  for (const name of packages) {
    put(`packages/${name}/package.json`, JSON.stringify({ name, scripts: { 'test:unit': 'node check.cjs' } }));
    put(`packages/${name}/check.cjs`, `if (process.env.RED === '${name}') process.exit(7);`);
  }
  put('tools/test-unit.sh', read('tools/test-unit.sh'));
  for (const file of ['tools/archlint/map.mjs', 'tools/gate/lib/packages.mjs']) {
    mkdirSync(join(cwd, dirname(file)), { recursive: true });
    copyFileSync(file, join(cwd, file));
  }
  put(`${contract}/package.json`, JSON.stringify({ name: 'contract', scripts: { 'test:unit': 'node --test test/reach.test.ts' } }));
  put('tools/gate/groups.tsv', groupsTsv);
  commit();
  execFileSync('npm', ['install', '--offline', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd });
  put('.gitignore', 'node_modules/\n');
  commit();
  let n = 0;
  const run = (options = {}) => {
    const record = join(records, `${++n}.txt`);
    const dir = join(out, String(n));
    mkdirSync(dir);
    shell(`gate_isolate() { shift; "$@"; }
      : > "$GATE_OUT/groups"
      echo tools > "$GATE_OUT/tools"
      gate_run_item G8 unit-packages items netns "$(cut -f6 "$GATE_TABLE" | grep 'bash tools/test-unit.sh$')"
      gate_merge_results
      gate_record_write "$REC" "$GATE_OUT/tools" "$GATE_OUT/codes.tsv" "$GATE_OUT/groups" "$GATE_OUT" 0`,
    { GATE_TABLE: join(cwd, 'tools/gate/groups.tsv'), GATE_OUT: dir, GATE_RECORDS: records, REC: record,
      GATE_REUSE: '1', GATE_TOOLS: 'node-1', TEST_UNIT_SERIAL: '1', ...options });
    const rows = read(record).split('\n').filter(line => line.startsWith('item\t')).map(line => line.split('\t'));
    assert.deepEqual(rows.map(r => r[1]).sort(), all.map(name => `G8.unit-${name}`).sort(), read(join(dir, 'G8.unit-packages.log')));
    for (const [, name, rc, log] of rows) {
      assert.equal(rc === '0', name !== `G8.unit-${options.RED}`);
      assert.match(read(log), /check.cjs/);
    }
    return rows.filter(r => r[4] === 'run').map(r => r[1].slice('G8.unit-'.length)).sort();
  };
  const all = [...packages].sort();
  assert.deepEqual(run({ RED: 'd' }), all);
  const first = join(records, '1.txt');
  writeFileSync(first, read(first).replace(/^(item\tG8\.unit-a\t0\t\S+\t)run/m, '$1flaky'));
  assert.deepEqual(run(), ['a', 'd'], 'neither a red nor a flaky unit is reused');
  assert.deepEqual(run(), []);
  put('packages/a/src/new.ts', 'x'); commit();
  assert.deepEqual(run(), ['a', 'b', 'c', 'contract', 'ui']);
  put('packages/a/src/new.ts', 'y'); commit();
  assert.deepEqual(run(), ['a', 'b', 'c', 'contract', 'ui']);
  put('packages/base/new', 'x'); commit();
  assert.deepEqual(run(), all);
  assert.deepEqual(run({ GATE_TOOLS: 'node-2' }), all);
  assert.deepEqual(run({ GATE_REUSE: '0', TEST_UNIT_SERIAL: '0' }), all);
  put('package-lock.json', '{}'); commit();
  assert.deepEqual(run(), all);
});
