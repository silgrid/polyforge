import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { assertions } from '../lib/assert.mjs';
import { createRepo } from '../lib/repo.mjs';

function artifacts(head) {
  return {
    W1: {
      run: { status: 'done', head },
      ledger: [
        { kind: 'StepEnded', step: 'b' },
        { kind: 'Decision', rework: 'a', evidence: ['red', 'other'] },
      ],
      evidence: [
        { id: 'red', label: 'check', exit: 1, head },
        { id: 'green', label: 'check', exit: 0, head },
      ],
      comments: [{ ledgerSeq: 1 }, { ledgerSeq: 2 }],
    },
  };
}

function check({ run, evidence, ledger, git, hub }) {
  run('W1').status('done');
  const red = evidence('W1', { label: 'check', exit: 1 }).one();
  ledger('W1').decision({ rework: 'a' }).cites([red.id]);
  evidence('W1', { label: 'check', exit: 0, head: run('W1').head() }).atLeast(1);
  git.branch('main').contains(run('W1').head());
  hub.comments('W1').unique('ledgerSeq');
}

test('the replay check accepts an ancestor, but not an unmerged commit', t => {
  const fixture = createRepo();
  t.after(() => fixture.remove());
  const { repo, env } = fixture;
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  const base = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'advance');
  git('switch', '-qc', 'candidate');
  git('commit', '--allow-empty', '-qm', 'not landed');
  check(assertions(repo, artifacts(base)));
  assert.throws(() => check(assertions(repo, artifacts(git('rev-parse', 'HEAD')))), /main/);
});

test('reject missing, ambiguous or contradictory products rather than passing vacuously', t => {
  const fixture = createRepo();
  t.after(() => fixture.remove());
  const { repo, env } = fixture;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env, encoding: 'utf8' }).trim();
  for (const [why, corrupt] of Object.entries({
    status: a => { a.run.status = 'parked'; },
    head: a => { delete a.run.head; },
    stale: a => { a.evidence[1].head = 'stale'; },
    label: a => { a.evidence[0].label = 'wrong'; },
    duplicate: a => a.evidence.push(a.evidence[0]),
    type: a => { a.evidence[1].exit = '0'; },
    missing: a => { a.ledger.length = 0; },
    wrongKind: a => { a.ledger[1].kind = 'StepStarted'; },
    wrongStep: a => { a.ledger[1].rework = 'c'; },
    wrongCitation: a => { a.ledger[1].evidence = ['green']; },
    substring: a => { a.ledger[1].evidence = 'not-red'; },
    missingId: a => { delete a.evidence[0].id; },
    duplicateComment: a => a.comments.push({ ledgerSeq: 1 }),
    missingSequence: a => a.comments.push({}),
    noComments: a => { a.comments = []; },
  })) {
    const items = artifacts(head);
    corrupt(items.W1);
    assert.throws(() => check(assertions(repo, items)), assert.AssertionError, why);
  }
  const multiple = artifacts(head);
  multiple.W1.ledger.push({ kind: 'Decision', rework: 'a', evidence: ['later'] });
  const { run, ledger } = assertions(repo, multiple);
  assert.throws(() => run('W2').status('done'), /W2/);
  assert.throws(() => ledger('W1').decision({ rework: 'a' }).cites(['red', 'later']), /later/);
});
