import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';

function command(group, name, isolation) {
  const row = groupsTsv.split('\n').find(line => line.startsWith(`item\t${group}\t${name}\t`));
  assert.ok(row, `${group}.${name}`);
  const fields = row.split('\t');
  assert.deepEqual(fields.slice(3, 5), ['cmd', isolation]);
  return fields[5];
}

test('the isolated crash and entry gates run both matrices and the surviving production suites', () => {
  for (const file of ['matrix', 'restart']) {
    assert.equal(command('G3', file, 'netns'), `"$GATE_NODE" --conditions=source --test packages/execution/test/guard/${file}.ts`);
  }
  assert.equal(command('G6', 'reach', 'netns'), '"$GATE_NODE" --conditions=source --test packages/contract/test/reach.test.ts');
  for (const [group, suite, minimum] of [['G3', 'kill9', 1], ['G6', 'entry', 3]]) {
    assert.equal(command(group, suite, 'netns'), `bash tools/gate/lib/e2e.sh list ${suite}.d`);
    assert.ok(readdirSync(`test/suites/${suite}.d`).length >= minimum, suite);
  }
});

test('the release and audit gate select the same Go and npm trees and production threshold', t => {
  const audit = cwd => execFileSync(process.execPath, [join(gateDir, 'lib/audit.mjs')], { cwd, encoding: 'utf8' }).trim();
  assert.equal(audit(process.cwd()), command('AU', 'audit', 'host'));
  const cwd = tempDir(t);
  const git = (...args) => execFileSync('git', args, { cwd });
  git('init', '-q');
  mkdirSync(join(cwd, '.polyforge'));
  mkdirSync(join(cwd, 'app'));
  const conf = text => writeFileSync(join(cwd, '.polyforge/verify-scope.conf'), text);
  conf('stack=go\n');
  git('add', '.');
  assert.throws(() => audit(cwd), /no dependency-audit command/);
  for (const path of ['go.mod', 'package-lock.json', 'app/npm-shrinkwrap.json']) writeFileSync(join(cwd, path), '');
  git('add', '.');
  conf('stack=go\naudit_prod_level=low\n');
  assert.equal(audit(cwd), "sh tools/audit-deps --go --npm '.' --npm 'app' --npm-prod-level low");
  conf('stack=none\n');
  assert.throws(() => audit(cwd), /no dependency-audit command/);
});
