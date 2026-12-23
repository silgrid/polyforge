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

test('laneFitProblems: the conf key\'s declared paths, the lane\'s globs, the file bound; an unreadable repository is not judged', T, () => {
  const r = { paths: [{ repo: 'app', path: 'docs/guide.md' }, { repo: 'app', path: 'src/a.ts' }], files: 2 };
  const conf = (repo: string, key: string): string[] | null => (repo === 'app' && key === 'docs_path' ? ['docs/', 'README.md'] : null);
  assert.deepEqual(laneFitProblems(null, r, conf), [], 'a lane that declares no fits fits everything');
  const docs = laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, r, conf);
  assert.equal(docs.length, 1);
  assert.ok(docs[0]!.startsWith('app:src/a.ts 不在仓库 app 用 docs_path 声明的路径里'), docs[0]);
  assert.deepEqual(laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, { paths: [{ repo: 'app', path: 'README.md' }], files: 1 }, conf), []);
  assert.deepEqual(laneFitProblems({ confPaths: 'docs_path', paths: null, maxFiles: 0 }, { paths: [{ repo: 'other', path: 'x.go' }], files: 1 }, conf), [], 'a repository not here is not judged');
  assert.deepEqual(laneFitProblems({ confPaths: '', paths: ['docs/**', '*.md'], maxFiles: 0 }, { paths: [{ repo: 'app', path: 'docs/a/b.md' }, { repo: 'app', path: 'x.md' }], files: 2 }, conf), []);
  assert.equal(laneFitProblems({ confPaths: '', paths: ['docs/**'], maxFiles: 0 }, r, conf).length, 1);
  assert.equal(laneFitProblems({ confPaths: '', paths: null, maxFiles: 1 }, r, conf)[0], '改动 2 个文件，超过车道的上限 1');
  assert.deepEqual(confDeclared('# c\ndocs_path=docs/\ndocs_check=x\n docs_path = README.md \n', 'docs_path'), ['docs/', 'README.md']);
});
