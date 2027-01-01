import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { gateDir, groupsTsv, tempDir } from './helpers.mjs';

const items = groupsTsv.split('\n').map(line => line.split('\t')).filter(f => f[0] === 'item' && f[1] === 'Q');

test('quick.sh picks the same checks for each kind of change', () => {
  const picked = (...paths) => execFileSync('bash', [join(gateDir, 'quick.sh'), '--list', ...paths], { encoding: 'utf8' }).split('\n').filter(Boolean);
  for (const [path, want] of Object.entries({
    'packages/ui/src/kit/format.ts': ['arch-lint', 'word-lint', 'word-test', 'code-shape', 'knob-audit', 'comment-lint-all', 'diff-check'],
    'apps/desktop/package.json': ['arch-lint', 'code-shape', 'knob-audit', 'comment-lint-all', 'diff-check', 'gate-selftest', 'repo-checks'],
    'apps/desktop/test/launcher-row-actions.spec.ts': ['arch-lint', 'code-shape', 'knob-audit', 'comment-lint-all', 'diff-check', 'repo-checks'],
    'internal/aihub/server.go': ['arch-lint', 'comment-lint-all', 'diff-check'],
    'conformance/go/handbook/handbook_test.go': ['arch-lint', 'diff-check'],
    'skills/polyforge/SKILL.md': ['comment-lint-all', 'docs-pins', 'diff-check'],
    'workflows/develop/steps/build.md': ['arch-lint', 'docs-pins', 'diff-check'],
    'deploy/sql/v0.9.0/upgrade.sql': ['comment-lint-all', 'sql-frozen', 'diff-check'],
    'tools/release/lib/knobs.tsv': ['arch-lint', 'knob-audit', 'kit-scripts', 'comment-lint-all', 'diff-check', 'repo-checks'],
    'tools/release/lib/aihub-build.sh': ['arch-lint', 'kit-scripts', 'comment-lint-all', 'sql-frozen', 'diff-check', 'repo-checks'],
    'tools/release/lib/common.sh': ['arch-lint', 'kit-scripts', 'comment-lint-all', 'diff-check', 'gate-selftest', 'repo-checks'],
    'tools/release/dev-release.sh': ['arch-lint', 'comment-lint-all', 'diff-check', 'repo-checks'],
    'tools/gate/groups.tsv': ['arch-lint', 'comment-lint-all', 'diff-check', 'gate-selftest'],
    '.polyforge/arch.tsv': ['arch-lint', 'arch-test', 'comment-lint-all', 'diff-check', 'gate-selftest'],
    '.polyforge/ui-words.tsv': ['word-lint', 'word-test', 'comment-lint-all', 'diff-check'],
    'docs/install.md': ['docs-pins', 'diff-check'],
    LICENSE: ['diff-check'],
  })) {
    assert.deepEqual(picked(path).map(line => line.split('\t')[0].slice(2)), want, path);
  }
  assert.deepEqual(picked('.polyforge/arch.tsv', '.polyforge/ui-words.tsv', 'packages/ui/src/kit/format.ts', 'deploy/sql/v0.9.0/upgrade.sql', 'tools/release/lib/knobs.tsv', 'docs/install.md'),
    items.map(f => `Q.${f[2]}\t${f[5]}`));
});

test('quick.sh runs every check a change reaches, and a red one fails it', t => {
  const cwd = tempDir(t);
  const put = (file, text) => { mkdirSync(join(cwd, file, '..'), { recursive: true }); writeFileSync(join(cwd, file), text); };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { cwd });
  mkdirSync(join(cwd, 'tools/gate/lib'), { recursive: true });
  for (const file of ['quick.sh', 'lib/groups.sh']) copyFileSync(join(gateDir, file), join(cwd, 'tools/gate', file));
  const table = ['group\tQ\tnever\talways', 'item\tQ\tred\tcmd\thost\texit 3', 'item\tQ\tbase\tcmd\thost\techo "base $GATE_BASE"',
    'item\tQ\tother\tcmd\thost\techo not reached', 'paths\tQ.red\tsrc/*,x', 'paths\tQ.base\t*.ts', 'paths\tQ.other\tdocs/*', 'queue\tbefore\tQ'];
  put('tools/gate/groups.tsv', table.join('\n') + '\n');
  git('init', '-q'); git('add', '-A'); git('commit', '-qm', 'one');
  put('src/说明.ts', '1'); git('add', '-A'); git('commit', '-qm', 'two');
  const quick = () => spawnSync('bash', ['tools/gate/quick.sh', 'HEAD^'], { cwd, encoding: 'utf8' });
  let r = quick();
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^base HEAD\^$/m);
  assert.doesNotMatch(r.stdout, /not reached/);
  assert.match(r.stderr, /failed: Q\.red$/m);
  put('tools/gate/groups.tsv', table.join('\n').replace('exit 3', 'true') + '\n');
  assert.equal(quick().status, 0);

  for (const [from, to, says] of [['paths\tQ.base\t*.ts\n', '', /no paths row for Q\.base/], ['paths\tQ.other', 'paths\tQ.othr', /paths row for Q\.othr/]]) {
    put('tools/gate/groups.tsv', table.join('\n').replace(from, to) + '\n');
    r = quick();
    assert.equal(r.status, 2);
    assert.match(r.stderr, says);
  }
});
