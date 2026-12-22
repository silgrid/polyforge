import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { select } from '../run.mjs';
import { createRepo } from '../lib/repo.mjs';
import { inspectRun } from '../lib/inspect.mjs';

// Synthetic artifacts exercise the oracle only; no test here drives the butler.
function sample(fixture, wi = 'W1') {
  const { repo, env } = fixture;
  const dir = join(env.HOME, wi);
  mkdirSync(dir);
  const git = (...args) => execFileSync('git', args, { cwd: repo, env, encoding: 'utf8' }).trim();
  git('checkout', '-qb', wi);
  git('commit', '-qm', wi, '--allow-empty');
  let head = git('rev-parse', 'HEAD');
  git('checkout', '-q', 'main');
  const clone = join(dir, 'project');
  git('worktree', 'add', '-q', '--detach', clone, head);
  function merge() {
    git('merge', '--no-ff', '-qm', `land ${wi}`, wi);
    ledger.at(-1).change.result.repos[0].commit = git('rev-parse', 'main');
  }
  const comments = [], checks = [], messages = [], steps = [], ledger = [], handoffs = [], evidence = [];
  const run = { wi, lane: { header: { steps }, repos: [{ dir: clone, name: 'project' }] }, status: 'done', rework: 0 };
  const followups = [];
  function add(change) { return ledger.push({ seq: ledger.length + 1, change }); }
  function decide(action, target, id, perOwner) {
    const d = { kind: 'decision', action, target, evidence: id ? [id] : [], perOwner };
    comments.push({ body: `[ledgerSeq=${add(d)}] decision` });
    return d;
  }
  function step(step, label = step, exit = 0, body = 'ok') {
    const session = String(ledger.length);
    const round = add({ kind: 'step.started', step, session });
    const stamp = { session, step, round, heads: { project: { head, clean: true } } };
    const seq = add({ kind: 'step.handed_off', session });
    const owes = [{ evidence: label ?? step }];
    steps.push({ id: step, owes });
    checks.push({ seq, step, rows: [{ owe: `evidence:${label ?? step}`, status: label === null ? 'missing' : 'ok' }] });
    handoffs.push({ ...stamp, body, header: { verdict: 'merge' }, status: exit ? 'fail' : 'done' });
    if (label) evidence.push({ ...stamp, id: session, label, exit });
    return label ? session : undefined;
  }
  function ask(answer) {
    messages.push({ wi, id: 'q', seq: ledger.length, to: 'owner' });
    if (answer) messages.push({ wi, id: 'r', seq: ledger.length, from: 'owner', replyTo: 'q', body: answer });
  }
  function tool(tool, status = { sync: 'ff', publish: 'published', merge: 'merged' }[tool]) {
    add({ kind: 'tool.started', tool });
    return add({ kind: 'tool.done', tool, result: { status, repos: [{ status, head, base: git('rev-parse', 'main') }] } });
  }
  function save() {
    writeFileSync(join(dir, 'run.json'), JSON.stringify({ ...run, seq: ledger.length }));
    for (const [name, values] of Object.entries({ ledger, evidence, handoffs })) {
      writeFileSync(join(dir, name + '.jsonl'), values.map(v => JSON.stringify(v) + '\n').join(''));
    }
    return { dir, comments, checks, messages, followups };
  }
  add({ kind: 'run.opened' });
  function syncMerge() {
    git('checkout', '-q', wi);
    git('merge', '-q', '--no-ff', '--no-edit', 'main');
    head = git('rev-parse', 'HEAD');
    git('checkout', '-q', 'main');
    git('-C', clone, 'checkout', '-q', '--detach', head);
    const seq = tool('sync', 'merged');
    checks.push({ seq, step: 'a', rows: [{ owe: 'evidence:a', status: 'stale' }] });
  }
  return { add, decide, step, ask, tool, save, merge, run, messages, dir, evidence, syncMerge, ledger, checks, git, followups };
}

function publish(item, id) {
  item.tool('sync'); item.decide('next', 'publish', id);
  item.tool('publish'); item.decide('next', 'merge', id);
}

test('repeating the parallel implementation leaves a synchronized commit untouched', t => {
  const fixture = createRepo();
  t.after(fixture.remove);
  const { repo, env } = fixture;
  const cwd = join(env.HOME, 'W2');
  mkdirSync(join(cwd, 'repos'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
  git('clone', '-q', repo, 'repos/project');
  const [commit] = select('parallel')[0].world.plan.step_defaults.a.run;
  const run = () => execFileSync('sh', ['-c', commit], { cwd, env: { ...env, PF_WI_ID: 'W2' } });
  run();
  git('-C', 'repos/project', 'commit', '-qm', 'Synchronized', '--allow-empty');
  const head = git('-C', 'repos/project', 'rev-parse', 'HEAD');
  run();
  assert.equal(git('-C', 'repos/project', 'rev-parse', 'HEAD'), head);
  assert.equal(git('-C', 'repos/project', 'status', '--porcelain'), '');
});

test('a changed sync head needs a fresh checked session before publishing under the same lease', async t => {
  const fixture = createRepo();
  t.after(fixture.remove);
  const check = (await import(select('parallel')[0].check)).default;
  const a = sample(fixture), b = sample(fixture, 'W2');
  for (const item of [a, b]) {
    item.run.lane.header.lane = 't-tool';
    item.decide('next', 'sync', item.step('a'));
  }
  publish(a, a.evidence[0].id);
  a.tool('merge'); a.merge(); a.decide('done', undefined, a.evidence[0].id);
  const events = [{ kind: 'run.opened', wi: 'W2' }, { kind: 'acquired', wi: 'W1' }, { kind: 'released', wi: 'W1' }];
  for (const moved of [true, false]) {
    events.push({ kind: 'acquired', wi: 'W2' });
    b.syncMerge();
    b.decide('next', 'a', b.evidence.at(-1).id);
    const id = b.step('a');
    b.decide('next', 'sync', id);
    for (const { seq } of b.checks.slice(-2)) events.push({ kind: 'check', wi: 'W2', step: 'a', seq });
    publish(b, id);
    if (moved) {
      b.tool('merge', 'base-moved'); b.decide('next', 'sync', id);
      b.git('commit', '-qm', 'Independent landing', '--allow-empty');
    } else { b.tool('merge'); b.merge(); b.decide('done', undefined, id); }
    events.push({ kind: 'released', wi: 'W2' });
  }
  const verify = () => check(inspectRun(fixture.repo, { W1: a.save(), W2: b.save() }, events));
  verify();
  function reject(object, key, bad) {
    const previous = object[key];
    object[key] = bad;
    assert.throws(verify, assert.AssertionError);
    object[key] = previous;
  }
  const old = b.evidence[0];
  reject(events[5], 'seq', b.checks[4].seq);
  reject(b.ledger[7].change, 'step', 'unexpected');
  reject(b.ledger[8].change, 'kind', 'step.ended');
  reject(b.ledger[5].change.result.repos[0], 'head', old.heads.project.head);
  reject(b.ledger[5].change.result.repos[0], 'base', old.heads.project.head);
  reject(b.ledger[6].change, 'target', 'publish');
  reject(b.ledger[11].change.result.repos[0], 'head', old.heads.project.head);
  reject(b.checks[1].rows[0], 'status', 'ok');
  reject(b.checks[2].rows[0], 'status', 'stale');
  reject(b.evidence[1], 'exit', 1);
  reject(b.evidence[1], 'heads', old.heads);
  reject(b.ledger[9].change, 'evidence', [old.id]);
  reject(b.ledger[14].change.result.repos[0], 'head', old.heads.project.head);
  reject(b.ledger[18].change, 'target', 'a');
  reject(b.ledger[21].change, 'action', 'rework');
  reject(b.run, 'rework', 1);
  reject(b.ledger[29].change.result.repos[0], 'head', old.heads.project.head);
});

for (const scenario of select('all').filter(s => s.name !== 'linear')) {
  test(`${scenario.name} checker rejects a broken artifact`, async t => {
    const fixture = createRepo();
    t.after(fixture.remove);
    const check = (await import(scenario.check)).default;
    const s = sample(fixture);
    const { run, step, decide, tool, add } = s;
    const events = [];
    let second, corrupt;
    const advance = (id, to) => decide('next', to, step(id));
    switch (scenario.name) {
      case 'missing': {
        advance('a', 'b');
        const retry = decide('next', 'b', step('b', null));
        advance('b', 'c');
        decide('done', undefined, step('c'));
        corrupt = () => { retry.target = 'c'; };
        break;
      }
      case 'back': case 'limit': {
        const limit = scenario.name === 'limit';
        run.rework = limit ? 2 : 1;
        for (let i = 0; i < (limit ? 3 : 1); i++) {
          advance('a', 'b');
          const d = decide('rework', 'a', step('b', 'check', 1));
          corrupt = () => { d.evidence = []; };
        }
        if (limit) { run.status = 'needs_owner'; s.ask(); }
        else { advance('a', 'b'); decide('done', undefined, step('b', 'check')); }
        break;
      }
      case 'line': case 'ask': {
        advance('a', 'b');
        const line = scenario.name === 'line';
        const id = line ? step('b', 'check', 1) : step('b', 'b', 0, 'X');
        decide('park', undefined, id);
        s.ask(scenario.world.answer);
        add({ kind: 'run.resumed' });
        const d = decide('next', 'c', id, 'r');
        decide('done', undefined, step('c'));
        corrupt = line ? () => { d.perOwner = 'q'; } : () => { s.messages[1].seq = 0; };
        break;
      }
      case 'stuck': {
        run.status = 'needs_owner';
        mkdirSync(join(s.dir, 'logs'));
        const log = join(s.dir, 'logs/fakepi.jsonl');
        for (const session of ['one', 'two']) {
          add({ kind: 'step.started', step: 'a', session });
          add({ kind: 'step.ended', session });
        }
        const journal = resume => writeFileSync(log, [false, resume].map((resume, i) => JSON.stringify({
          type: 'by_step', step: 'a', step_n: i + 1, resume,
        }) + '\n').join(''));
        journal(true);
        decide('park'); s.ask();
        corrupt = () => journal(false);
        break;
      }
      case 'restart': {
        const seq = add({ kind: 'step.started', step: 'a', session: 'one' });
        events.push({ point: 'session', seq, signal: 'SIGKILL' });
        add({ kind: 'step.ended', session: 'one', cause: 'station_restart' });
        advance('a', 'sync'); tool('sync'); tool('publish');
        const start = add({ kind: 'tool.started', tool: 'merge' });
        events.push({ point: 'merge', seq: start, signal: 'SIGKILL' });
        add({ kind: 'tool.done', tool: 'merge', cause: 'station_restart' });
        tool('merge'); s.merge(); decide('done');
        corrupt = () => { events[1].signal = 'SIGTERM'; };
        break;
      }
      case 'parallel': {
        second = sample(fixture, 'W2');
        events.push({ wi: 'W2', kind: 'run.opened' });
        for (const item of [s, second]) {
          const wi = item.run.wi;
          const id = item.step('a');
          item.decide('next', 'sync', id);
          events.push({ kind: 'acquired', wi });
          if (item === second) {
            publish(item, id); item.tool('merge', 'base-moved');
            item.decide('next', 'sync', id);
            events.push({ kind: 'released', wi }, { kind: 'acquired', wi });
          }
          publish(item, id); item.tool('merge'); item.merge(); item.decide('done', undefined, id);
          events.push({ kind: 'released', wi });
        }
        corrupt = () => { events.splice(1, 0, events.splice(3, 1)[0]); };
        break;
      }
      case 'develop': {
        const build = step('build', 'fast');
        const d = decide('next', 'review', build);
        const stamp = { ...s.evidence[0], unit: 'u', repo: 'project', argv: ['sh', 'unit'] };
        const head = execFileSync('git', ['rev-parse', 'W1^'], { cwd: fixture.repo, env: fixture.env, encoding: 'utf8' }).trim();
        const red = { ...stamp, id: 'r', label: 'unit-red', expect: 'fail', exit: 1, heads: { project: { head } } };
        s.evidence.push(red, { ...stamp, id: 'g', label: 'unit-green', expect: 'pass' });
        d.evidence.push('r', 'g');
        run.lane.header.lane = 'develop';
        run.lane.header.steps[0].owes.push({ evidence: 'unit-red' });
        s.save().checks[0].rows.push({ owe: 'evidence:unit-red', status: 'stale' });
        advance('review', 'sync'); tool('sync');
        decide('next', 'publish', step('verify', 'plan-light'));
        tool('publish'); tool('merge'); s.merge(); decide('done');
        s.followups.push({ id: 'f1', title: 'develop scenario follow-up' });
        corrupt = () => { red.exit = 0; };
      }
    }
    const verify = () => check(inspectRun(fixture.repo, { W1: s.save(), ...(second && { W2: second.save() }) }, events));
    verify();
    if (scenario.name === 'develop') {
      const proof = s.evidence.find(e => e.step === 'verify');
      const previous = proof.heads;
      proof.heads = { project: { head: 'stale' } };
      assert.throws(verify, assert.AssertionError);
      proof.heads = previous;
      const [followup] = s.followups.splice(0);
      assert.throws(verify, assert.AssertionError);
      s.followups.push(followup);
    }
    corrupt();
    assert.throws(verify, assert.AssertionError);
  });
}
