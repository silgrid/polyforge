import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';

function sandbox(t) {
  const dir = tempDir(t);
  for (const sub of ['tools/gate/lib', 'packages/contract/src']) mkdirSync(join(dir, sub), { recursive: true });
  copyFileSync(join(gateDir, 'lib/compat.mjs'), join(dir, 'tools/gate/lib/compat.mjs'));
  copyFileSync(join(gateDir, '../../packages/contract/src/release-order.mjs'), join(dir, 'packages/contract/src/release-order.mjs'));
  const git = (...args) => execFileSync('git', ['-C', dir, '-c', 'user.name=Compat Fixture', '-c', 'user.email=compat@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', ...args], { encoding: 'utf8' }).trim();
  git('init', '-q');
  git('commit', '--allow-empty', '-qm', 'one');
  const run = () => spawnSync(process.execPath, ['tools/gate/lib/compat.mjs'], { cwd: dir, encoding: 'utf8' });
  return { git, run };
}

test('every gate runs the native host matrix, a release gate compat too', () => {
  assert.match(groupsTsv, /^group\tG5\tnever\talways$/m);
  assert.match(groupsTsv, /^item\tG5\thost-native\tcmd\tnetns\tbash tools\/gate\/host-native$/m);
  assert.match(groupsTsv, /^group\tG7\tnever\trelease$/m);
  assert.match(groupsTsv, /^item\tG7\tcompat\tcmd\tnetns\t"\$GATE_NODE" tools\/gate\/lib\/compat\.mjs$/m);
});

test('compat is N/A and passes until a prior native release is reachable, then blocks', (t) => {
  const { git, run } = sandbox(t);
  git('tag', 'v0.3.0-rc.4.dev.5');
  git('tag', 'v0.3.0-rc.4');
  let r = run();
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'N/A compat: no prior native release (A4)\n');
  git('tag', 'v0.3.0-rc.5'); git('tag', 'v0.3.0-rc.6');
  r = run();
  assert.equal(r.status, 0, 'the release tag on HEAD itself is not a prior release');
  git('commit', '--allow-empty', '-qm', 'two');
  r = run();
  assert.equal(r.status, 0, r.stderr);
  git('tag', 'v0.3.0'); git('commit', '--allow-empty', '-qm', 'three');
  r = run();
  assert.equal(r.status, 78);
  assert.match(r.stderr, /^BLOCKED compat: prior native release v0\.3\.0;/m);
  assert.equal(r.stdout, '');
});
