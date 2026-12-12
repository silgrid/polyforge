// carries: packages/contract/src/projects.ts
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { newProjectName, repoDescriptionProblem, repoNameProblem, repoUrlProblem } from '../src/projects.ts';

test('a repo name is one safe directory and git ref segment', { timeout: 10_000 }, () => {
  for (const name of ['repo', 'my-repo.v2', 'A_1']) assert.equal(repoNameProblem(name), undefined, name);
  for (const name of ['', '-x', '.x', 'a..b', 'x.lock', 'a/b', 'x'.repeat(65), 3]) assert.match(repoNameProblem(name) ?? '', /^仓库名只能用/, String(name));
});

test('a repo address is trimmed, on one line, without credentials', { timeout: 10_000 }, () => {
  for (const url of ['https://github.com/o/r.git', ' git@github.com:o/r.git ', 'ssh://git@host/r']) assert.equal(repoUrlProblem(url), undefined, url);
  assert.equal(repoUrlProblem('  '), '请填写仓库地址。');
  assert.equal(repoUrlProblem(undefined), '请填写仓库地址。');
  for (const url of ['a b', '-x', 'x\u0085', 'x'.repeat(2049)]) assert.match(repoUrlProblem(url) ?? '', /^仓库地址不能/, url.slice(0, 20));
  for (const url of ['https://token@github.com/o/r', 'ssh://user:pw@host/r']) assert.match(repoUrlProblem(url) ?? '', /^地址里不要写/, url);
});

test('a description is one line of at most 500 characters; a project name is AIHub\'s rule', { timeout: 10_000 }, () => {
  assert.equal(repoDescriptionProblem(` ${'x'.repeat(500)} `), undefined);
  for (const text of ['x'.repeat(501), 'a\nb', 1]) assert.match(repoDescriptionProblem(text) ?? '', /^仓库说明最多 500 个字符/);
  assert.ok(newProjectName.test('p-1_x'));
  for (const name of ['P', '-p', 'x'.repeat(41)]) assert.ok(!newProjectName.test(name), name);
});
