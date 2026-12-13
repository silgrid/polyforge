// The action classes' versioned table, the glob and the segment matcher, and the shared command fixture
// (polyforge#286 dev.31 AUTH-CORE; auth-model §1.1, appendix A). test/fixtures/access-commands.json is the table the
// Pi matcher and the Claude rules are both held to (AUTH-PI, AUTH-STEP-RUN reuse it).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { test } from 'node:test';
import {
  actionGlobs, actionsVersion, commandSegments, expandAction, expandActions, globMatches, matchCommand,
  type ActionClass,
} from '../../src/access/index.ts';

const T = { timeout: 10_000 };

interface FixtureCase { command: string; hits: ActionClass[]; note?: string }
const fixture = JSON.parse(readFileSync(new URL('../fixtures/access-commands.json', import.meta.url), 'utf8')) as {
  actionsVersion: number; cases: FixtureCase[];
};

test('the action table is appendix A v1, versioned', T, () => {
  assert.equal(actionsVersion, 1);
  assert.deepEqual(actionGlobs, {
    push: ['git push', 'git push *', 'gh pr create *', 'gh pr merge *', 'gh release create *'],
    destructive: ['rm -r *', 'rm -rf *', 'rm -fr *', 'rm -R *', 'git reset --hard*', 'git clean *', 'git checkout -- *',
      'git restore *', 'git branch -D *', 'git stash drop*', 'git push --force*', 'git push -f*'],
    install: ['npm install *', 'npm i *', 'pnpm add *', 'yarn add *', 'pip install *', 'pip3 install *', 'apt install *',
      'apt-get install *', 'brew install *', 'cargo install *', 'go install *'],
  });
  assert.ok(Object.isFrozen(actionGlobs) && Object.values(actionGlobs).every(Object.isFrozen));
});

test('expandAction: a class to its globs, cmd:<glob> to its one glob', T, () => {
  assert.deepEqual(expandAction('push'), { action: 'push', globs: actionGlobs.push });
  assert.deepEqual(expandAction('cmd:docker push *'), { action: 'cmd:docker push *', globs: ['docker push *'] });
  assert.deepEqual(expandActions(['cmd:a *', 'install', 'push', 'install']).map(e => e.action), ['push', 'install', 'cmd:a *']);
});

test('globMatches: the whole text, * any run (empty too), every other character literal', T, () => {
  const cases: [string, string, boolean][] = [
    ['git push', 'git push', true],
    ['git push', 'git push origin', false],
    ['git push *', 'git push origin main', true],
    ['git push *', 'git push', false], // the space before * is literal: the bare form needs its own glob
    ['git push *', 'git pushx', false],
    ['git reset --hard*', 'git reset --hard', true],
    ['git reset --hard*', 'git reset --hard HEAD~1', true],
    ['rm -rf *', 'rm -rf /', true],
    ['make deploy', 'make deploy-all', false],
    ['a.b *', 'axb c', false], // a regex character stays literal
    ['x (y) [z] *', 'x (y) [z] w', true],
    ['echo *', 'echo a\nb', true],
    ['*', '', true],
  ];
  for (const [glob, text, want] of cases) assert.equal(globMatches(glob, text), want, `${glob} ~ ${JSON.stringify(text)}`);
});

test('commandSegments: the guard\'s segmenter, words joined by one space, nohup dropped like timeout and nice', T, () => {
  const cases: [string, string[]][] = [
    ['git push', ['git push']],
    ['cd repo && git push origin main', ['git push origin main']],
    ['a; b || c | d & e\nf', ['a', 'b', 'c', 'd', 'e', 'f']],
    ['timeout -s KILL 30 nice -n 5 make', ['make']],
    ['nohup git push', ['git push']],
    ['nohup nohup timeout 5 git push', ['git push']],
    ["git commit -m 'a; git push'", ['git commit -m a; git push']],
    ['', []],
  ];
  for (const [command, want] of cases) assert.deepEqual(commandSegments(command), want, JSON.stringify(command));
});

test('matchCommand names each action hit once, with the segment and the glob that hit', T, () => {
  const actions = expandActions(['push', 'destructive', 'cmd:docker push *']);
  assert.deepEqual(matchCommand('cd x && git push --force; docker push img:1', actions), [
    { action: 'push', segment: 'git push --force', glob: 'git push *' },
    { action: 'destructive', segment: 'git push --force', glob: 'git push --force*' },
    { action: 'cmd:docker push *', segment: 'docker push img:1', glob: 'docker push *' },
  ]);
  assert.deepEqual(matchCommand('git status', actions), []);
  assert.deepEqual(matchCommand('git push', []), []);
});

test('the shared command fixture: every case hits exactly its classes', T, () => {
  assert.equal(fixture.actionsVersion, actionsVersion);
  assert.ok(fixture.cases.length >= 50);
  const all = expandActions(['push', 'destructive', 'install']);
  const seen = new Set<string>();
  for (const c of fixture.cases) {
    assert.ok(!seen.has(c.command), `duplicate case ${JSON.stringify(c.command)}`);
    seen.add(c.command);
    assert.deepEqual(matchCommand(c.command, all).map(h => h.action), c.hits, JSON.stringify(c.command));
  }
  // every class is exercised both ways
  for (const cls of ['push', 'destructive', 'install'] as const) {
    assert.ok(fixture.cases.some(c => c.hits.includes(cls)), cls);
  }
  assert.ok(fixture.cases.some(c => c.hits.length === 0));
});

test('match.ts imports nothing, so a generated copy runs next to a copy of the guard\'s rules.ts', T, () => {
  const path = new URL('../../src/pi-extensions/policy/match.ts', import.meta.url);
  const sf = ts.createSourceFile('match.ts', readFileSync(path, 'utf8'), ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const found: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) && node.moduleSpecifier || ts.isImportEqualsDeclaration(node)) found.push(node.getText(sf));
    else if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) found.push(node.getText(sf));
    ts.forEachChild(node, visit);
  };
  visit(sf);
  assert.deepEqual(found, []);
});
