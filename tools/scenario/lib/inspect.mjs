import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { assertions } from './assert.mjs';

function git(repo, ...args) {
  return execFileSync('git', args, {
    cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1' },
  }).trim();
}

export function rows(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line));
}

function project({ dir, comments, ...observed }) {
  const run = JSON.parse(readFileSync(join(dir, 'run.json'), 'utf8'));
  const [repo] = run.lane.repos;
  const head = git(repo.dir, 'rev-parse', 'HEAD');
  const decisions = comments.flatMap(({ body }) => {
    const match = /^\[ledgerSeq=(\d+)\] /.exec(body);
    return match ? [{ ledgerSeq: Number(match[1]), body }] : [];
  });
  const entries = rows(join(dir, 'ledger.jsonl'));
  assert.equal(entries.length, run.seq);
  const ledger = entries.map(({ seq, change }, index) => {
    assert.equal(seq, index + 1);
    if (change.kind !== 'decision') return { ...change, seq };
    const rework = change.action === 'rework' ? change.target : undefined;
    return { ...change, seq, kind: 'Decision', rework };
  });
  const evidence = rows(join(dir, 'evidence.jsonl')).map(e => ({ ...e, head: e.heads[repo.name].head }));
  return {
    ...observed, dir, comments: decisions, ledger, evidence, run: { ...run, head }, repo: repo.name,
    handoffs: rows(join(dir, 'handoffs.jsonl')),
    dispatches: rows(join(dir, 'logs/fakepi.jsonl')).filter(e => e.type === 'by_step'),
  };
}

export function inspectRun(repo, tickets, events = []) {
  const items = Object.fromEntries(Object.entries(tickets).map(([wi, ticket]) => [wi, project(ticket)]));
  const api = assertions(repo, items);
  for (const [wi, { ledger, comments, evidence }] of Object.entries(items)) {
    api.hub.comments(wi).unique('ledgerSeq');
    const decisions = ledger.filter(e => e.kind === 'Decision');
    assert.deepEqual(comments.map(c => c.ledgerSeq).sort((a, b) => a - b), decisions.map(e => e.seq));
    for (const d of decisions) {
      for (const id of d.evidence ?? []) assert.ok(evidence.some(e => e.id === id), `unknown reference ${id}`);
    }
  }
  return { ...api, items, repo, events };
}

export function one(rows, description) {
  assert.equal(rows.length, 1, description);
  return rows[0];
}

export function ordered(ctx, ids, status = 'done', wi = 'W1') {
  const item = ctx.items[wi];
  ctx.run(wi).status(status);
  const starts = item.ledger.filter(e => ['step.started', 'tool.started'].includes(e.kind));
  assert.deepEqual(starts.map(s => s.step ?? s.tool), ids);
  return starts.map((s, i) => {
    const interval = item.ledger.slice(s.seq, starts[i + 1]?.seq - 1 || undefined);
    const end = one(interval.filter(e => ['step.handed_off', 'step.ended', 'step.overtime', 'tool.done'].includes(e.kind)), ids[i]);
    if (s.session) assert.equal(end.session, s.session);
    else assert.equal(end.tool, s.tool);
    return { ...s, end, decisions: interval.filter(e => e.kind === 'Decision') };
  });
}

export function session(ctx, start, { label = start.step, exit = 0, missing = false, wi = 'W1' } = {}) {
  const { step, end, decisions } = start;
  const { handoffs, run, repo, checks } = ctx.items[wi];
  assert.equal(end.kind, 'step.handed_off');
  const handoff = one(handoffs.filter(h => h.session === start.session && h.step === step), `handoff ${step}`);
  assert.equal(handoff.status, exit ? 'fail' : 'done');
  assert.ok(handoff.body.trim());
  const owes = run.lane.header.steps.find(s => s.id === step).owes ?? [];
  const check = checks.find(c => c.seq === end.seq && c.step === step);
  assert.ok(check, `no check after ${step} handoff`);
  assert.deepEqual(check.rows.map(r => r.owe), owes.map(item =>
    typeof item === 'string' ? item : Object.entries(item)[0].join(':')));
  for (const row of check.rows) {
    if (step === 'build' && row.owe === 'evidence:unit-red' && row.status === 'stale') {
      const stamp = { session: start.session, step, round: handoff.round, repo, unit: 'u' };
      const red = ctx.evidence(wi, { ...stamp, label: 'unit-red', expect: 'fail' }).one();
      const green = ctx.evidence(wi, { ...stamp, label: 'unit-green', expect: 'pass', exit: 0, head: handoff.heads[repo].head }).one();
      assert.ok(red.exit > 0 && red.head !== green.head);
      assert.deepEqual(red.argv, green.argv);
      const clone = run.lane.repos[0].dir;
      assert.equal(git(clone, 'rev-parse', `${green.head}^`), red.head);
      ctx.ledger(wi).decision({ seq: decisions[0].seq }).cites([red.id, green.id]);
    } else assert.equal(row.status, missing ? 'missing' : 'ok');
  }
  const decision = decisions[0];
  assert.ok(decision, `no decision after ${step}`);
  const head = handoff.heads[repo].head;
  if (label && !missing) {
    const proof = ctx.evidence(wi, { label, step, round: handoff.round, session: start.session, exit, head }).one();
    ctx.ledger(wi).decision({ seq: decision.seq }).cites([proof.id]);
    if (run.lane.header.lane !== 'develop' && run.lane.header.lane !== 't-tool') assert.equal(head, ctx.run(wi).head());
    return { handoff, decision, proof };
  }
  if (missing) assert.ok(!ctx.items[wi].evidence.some(e => e.session === start.session && e.label === label));
  return { handoff, decision };
}

export function next(decision, target, action = 'next') {
  assert.equal(decision.action, action);
  assert.equal(decision.target, target);
}

export function owner(ctx, seq, answer) {
  const { messages } = ctx.items.W1;
  const question = one(messages.filter(m => m.to === 'owner' && m.wi === 'W1' && m.seq >= seq), 'owner question');
  assert.ok(question.id);
  if (!answer) return;
  const reply = one(messages.filter(m => m.from === 'owner' && m.wi === 'W1' && m.replyTo === question.id), 'owner reply');
  assert.ok(reply.id && reply.seq >= seq && reply.body === answer);
  return reply;
}

export function landed(ctx, wi, starts) {
  const head = ctx.run(wi).head();
  ctx.git.branch('main').contains(head);
  const merges = git(ctx.repo, 'log', '--first-parent', '--merges', '--format=%P', 'main').split('\n');
  one(merges.filter(line => line.split(' ')[1] === head), `${wi}: expected one merge of ${head}`);
  for (const start of starts) {
    assert.equal(start.end.kind, 'tool.done');
    assert.ok(!start.end.cause, `${start.tool}: ${start.end.cause}`);
    const { result } = start.end;
    const expected = { sync: ['merged', 'ff'], publish: ['published'], merge: ['merged'] };
    assert.ok(expected[start.tool].includes(result.status), `${start.tool}: ${result.status}`);
    const outcome = one(result.repos, 'single project');
    assert.equal(outcome.status, result.status);
    if (start.tool === 'merge') {
      assert.equal(outcome.head, head);
      assert.equal(git(ctx.repo, 'rev-parse', `${outcome.commit}^2`), head);
    }
  }
}
