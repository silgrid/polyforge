// workflow-prep.test.ts — the preparation's mechanical reading: the predecessors and whether the change fits a lane.

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { confDeclared, deadPredecessors, laneFitProblems } from '../src/index.ts';
import { parkedPredecessors } from '../../contract/index.ts';

const T = { timeout: 10_000 };

test('dead and parked predecessors: edge blockers only, a child never', T, () => {
  const waiting = [
    { slug: 'p#9', status: 'failed' },
    { slug: 'p#8', status: 'canceled', via: 'child' },
    { slug: 'p#7', status: 'parked' },
    { slug: 'p#6', status: 'running' },
    { slug: 'p#5', status: 'canceled' },
  ];
  assert.deepEqual(deadPredecessors(waiting).map((w) => w.slug), ['p#9', 'p#5']);
  assert.deepEqual(parkedPredecessors(waiting).map((w) => w.slug), ['p#7']);
  assert.deepEqual(parkedPredecessors([{ slug: 'p#4', status: 'parked', via: 'child' }]), []);
});

test('laneFitProblems: the paths the conf key declares; an unreadable repository is not judged', T, () => {
  const paths = [{ repo: 'app', path: 'docs/guide.md' }, { repo: 'app', path: 'README.md' }, { repo: 'app', path: 'src/a.ts' }, { repo: 'other', path: 'x.go' }];
  const conf = (repo: string, key: string): string[] | null => (repo === 'app' && key === 'docs_path' ? ['docs/', 'README.md'] : null);
  assert.deepEqual(laneFitProblems(undefined, paths, conf), [], 'a lane that declares no fits fits everything');
  assert.deepEqual(laneFitProblems({ conf_paths: 'docs_path' }, paths, conf), ['app:src/a.ts 不在仓库 app 用 docs_path 声明的路径里']);
  assert.equal(laneFitProblems({ conf_paths: 'docs_path' }, paths.slice(0, 1), () => []).length, 1, 'a repository that declares none takes no path');
  assert.deepEqual(confDeclared('# c\ndocs_path=docs/\ndocs_check=x\n docs_path = README.md \n', 'docs_path'), ['docs/', 'README.md']);
});
