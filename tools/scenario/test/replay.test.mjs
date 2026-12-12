import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { batch, select } from '../run.mjs';
import { createRepo } from '../lib/repo.mjs';
import { inspectRun } from '../lib/inspect.mjs';

const read = file => readFileSync(file, 'utf8');
const scratch = t => {
  const dir = mkdtempSync(join(tmpdir(), 'replay-'));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  return dir;
};

test('each mechanism has a check and uses a small lane with readable briefs', async () => {
  const lanes = new Set();
  const scenarios = select('all');
  assert.equal(scenarios.length, 10);
  for (const { name, world, check } of scenarios) {
    assert.equal(typeof (await import(check)).default, 'function');
    if (world.lane === 'develop') continue;
    const lane = join(import.meta.dirname, '../lanes', world.lane);
    lanes.add(world.lane);
    const [, yaml, body] = read(join(lane, 'LANE.md')).split(/^---$/m);
    const header = parse(yaml);
    assert.equal(header.lane, world.lane);
    assert.equal(header.format, 1);
    assert.equal(body.match(/^## /gm).length, 6);
    assert.ok(header.steps.length >= 2 && header.steps.length <= 4);
    for (const step of header.steps.filter(s => s.run === 'session')) {
      assert.ok(read(join(lane, step.brief)).trim());
      assert.ok(world.plan.by_step?.[step.id] || world.plan.step_defaults?.[step.id], name);
    }
  }
  assert.equal(lanes.size, 5);
  assert.throws(() => select('absent'));
});

test('failed rounds survive retries and strict scenarios cannot drop a failure', async t => {
  const dir = scratch(t);
  const failFirst = async (_, n) => { if (n === 1) throw Error('miss'); };
  assert.equal(await batch(select('all'), 3, dir, failFirst), 1);
  const results = readdirSync(dir).map(path => JSON.parse(read(join(dir, path, 'result.json'))));
  assert.equal(results.length, 30);
  assert.equal(results.filter(x => x.exit === 1 && x.error.includes('miss')).length, 10);
  assert.equal(await batch(select('linear'), 3, scratch(t), failFirst), 0);
  for (const name of ['limit', 'ask', 'line', 'restart']) {
    assert.equal(await batch(select(name), 3, scratch(t), failFirst), 1);
  }
});

test('snapshot projection rejects stale heads, crossed references and missing checks', async t => {
  const fixture = createRepo();
  t.after(fixture.remove);
  const { repo, env } = fixture;
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, env, encoding: 'utf8' }).trim();
  const dir = scratch(t);
  const heads = { project: { head, clean: true } };
  const steps = ['a', 'b', 'c'];
  const header = { lane: 't-linear', steps: steps.map(id => ({ id, run: 'session', owes: [{ evidence: id }] })) };
  const ledger = [{ seq: 1, change: { kind: 'run.opened', lane: { header } } }];
  const comments = [], checks = [], handoffs = [], evidence = [];
  function add(change) { return ledger.push({ seq: ledger.length + 1, change }); }
  for (const [i, step] of steps.entries()) {
    const session = `s-${step}`;
    const stamp = { step, session, heads, round: i * 2 + 1 };
    add({ kind: 'step.started', step, session });
    const seq = add({ kind: 'step.handed_off', session });
    handoffs.push({ ...stamp, body: step, status: 'done' });
    evidence.push({ ...stamp, id: step, label: step, exit: 0 });
    checks.push({ seq, step, rows: [{ owe: `evidence:${step}`, status: 'ok' }] });
    const decision = { kind: 'decision', action: i < 2 ? 'next' : 'done', target: steps[i + 1], why: step, evidence: [step] };
    comments.push({ body: `[ledgerSeq=${add(decision)}] decision` });
  }
  const [scenario] = select('linear');
  const check = (await import(scenario.check)).default;
  const run = { wi: 'W1', status: 'done', lane: { header, repos: [{ name: 'project', dir: repo }] }, seq: ledger.length };
  function verify() {
    writeFileSync(join(dir, 'run.json'), JSON.stringify(run));
    for (const [file, rows] of Object.entries({ ledger, evidence, handoffs })) {
      writeFileSync(join(dir, file + '.jsonl'), rows.map(x => JSON.stringify(x) + '\n').join(''));
    }
    check(inspectRun(repo, { W1: { dir, comments, checks } }));
  }
  verify();
  function rejects(object, key, bad) {
    const old = object[key];
    object[key] = bad;
    assert.throws(verify, assert.AssertionError);
    object[key] = old;
  }
  rejects(ledger[3].change, 'evidence', ['c']);
  rejects(evidence[1], 'heads', { project: { head: 'old', clean: true } });
  rejects(checks[0], 'seq', 5);
  rejects(checks[0], 'rows', []);
  rejects(checks[0].rows[0], 'status', 'stale');
  rejects(handoffs[1], 'session', 'other');
  rejects(comments[2], 'body', comments[0].body);
  rejects(run, 'status', 'active');
});
