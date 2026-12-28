import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Guard, Slots } from '../../src/guard/index.ts';
import { runTools } from '../../src/tools/index.ts';
import { dropRepos } from '../../src/station/completion.ts';

const wi = 'wi_sample';
function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', ...args],
    { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
}
function commit(dir: string, name: string) {
  writeFileSync(join(dir, name), name);
  git(dir, 'add', name);
  git(dir, 'commit', '-qm', name);
  return git(dir, 'rev-parse', 'HEAD');
}
function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'capsule-'));
  const remoteBase = join(base, 'hub');
  const remote = join(remoteBase, wi + '.git');
  const source = join(base, 'source');
  git(base, 'init', '-q', '--bare', '-b', 'main', remote);
  git(remote, 'config', 'receive.shallowUpdate', 'true');
  git(base, 'init', '-q', '-b', 'main', source);
  const baseline = commit(source, 'base');
  const guards: Guard[] = [];
  t.after(async () => {
    for (const guard of guards) await guard.close();
    rmSync(base, { recursive: true, force: true });
  });
  function station(name: string) {
    const root = join(base, name, 'capsules');
    const dir = join(root, wi);
    const repo = join(dir, 'repos', 'demo');
    const events: string[] = [];
    const log: string[] = [];
    const progress: string[] = [];
    const guard = new Guard({ root, hub: 'local', slots: new Slots({ job: 1, task: 1, heavy: 1 }), stepTimeoutMs: 60000,
      capsule: { remoteBase, sessionID: () => 'fixture-session', log: line => log.push(line), history: id => [{ text: `turn of ${id}` }] },
      bus: { publish(_, kind) { events.push(kind); } }, async stop() {},
      pendingwrites: { async enqueue() {} } });
    guards.push(guard);
    const lane = 'example';
    const pin = { source: 'workspace' as const, name: lane, version: 0, hash: 'a'.repeat(64) };
    const header = { format: 1 as const, summary: lane, lane, steps: [{ id: 'code', run: 'session' as const, brief: 'work.md' }] };
    const tools = runTools({ root, hub: 'local', guard, mailbox: { for: () => ({ async send() {} }) } as never,
      async claim() {
        mkdirSync(join(dir, 'lane'), { recursive: true });
        writeFileSync(join(dir, 'lane/work.md'), 'brief');
        return { project: 'p', lane, pin, goal: `goal ${name}`, content: `content ${name}`,
          settings: { models: [name] }, repos: [{ source, name: 'demo', target: 'main' }] };
      },
      async snapshot() { return { header, pin, files: {} }; }, async pin(_, value) { assert.deepEqual(value, pin); },
      progress(run) { progress.push(run.status); } });
    const start = () => tools.call({ kind: 'user' }, '/run/start', { wi });
    return { guard, tools, dir, repo, events, log, progress, start };
  }
  return { remote, baseline, source, station };
}

test('claim publishes a separate capsule chain and seals the final state with step evidence', async t => {
  const { remote, baseline, station } = fixture(t);
  const a = station('a');
  await a.start();
  assert.ok(a.events.includes('published'), a.log.join('\n'));
  assert.equal(JSON.parse(git(remote, 'show', 'main:capsule.json')).repos.demo, baseline);
  assert.equal(git(remote, 'ls-tree', '--name-only', 'main', 'repos'), '');
  assert.equal(git(remote, 'show', 'main:lane/work.md'), 'brief');
  assert.match(readFileSync(join(a.dir, '.git'), 'utf8'), /gitdir: .*git[/\\]wi_sample.git/);
  await a.guard.apply(wi, { kind: 'step.started', step: 'code', session: 'step-a' });
  writeFileSync(join(a.dir, 'artifacts/evidence'), 'passed');
  await a.guard.handoff(wi, 'step-a', async () => writeFileSync(join(a.dir, 'handoffs.jsonl'), '{"status":"done"}\n'));
  await a.guard.apply(wi, { kind: 'decision', action: 'done', why: 'verified' }, a.guard.get(wi));
  assert.equal(git(remote, 'show', 'main:run.json'), JSON.stringify(a.guard.get(wi)));
  assert.equal(git(remote, 'show', 'main:artifacts/evidence'), 'passed');
  assert.match(git(remote, 'show', 'main:session/step-a.jsonl'), /turn of step-a/);
  assert.equal(git(remote, 'rev-list', '--count', 'main'), '4');
  assert.equal(a.progress.at(-1), 'done');
});

test('a second station replays the ledger with frozen settings, task HEAD, dirty work and local paths', async t => {
  const { station, remote, source, baseline } = fixture(t);
  const a = station('a');
  await a.start();
  await a.guard.apply(wi, { kind: 'step.started', step: 'code', session: 'step-a' });
  const head = commit(a.repo, 'work.txt');
  writeFileSync(join(a.repo, 'draft'), 'uncommitted');
  writeFileSync(join(a.dir, 'artifacts/result'), 'first station');
  await a.tools.ended('step-a');
  await a.guard.apply(wi, { kind: 'step.started', step: 'code', session: 'review' });
  const seq = a.guard.get(wi).seq;
  await a.guard.close();
  commit(source, 'upstream');
  const b = station('b');
  const run = await b.start();
  assert.equal(run.seq, seq + 1);
  assert.equal(run.awaiting, 'butler');
  assert.equal(run.step, 'code');
  assert.deepEqual(run.settings.models, ['a']);
  assert.deepEqual(JSON.parse(readFileSync(join(b.dir, 'claim.json'), 'utf8')).settings.models, ['a']);
  assert.equal(run.lane.repos[0]?.dir, b.repo);
  assert.equal(run.lane.repos[0]?.base, baseline);
  assert.equal(git(b.repo, 'rev-parse', 'HEAD'), head);
  assert.equal(git(remote, 'rev-parse', 'refs/pf-task/demo'), head);
  assert.equal(readFileSync(join(b.repo, 'work.txt'), 'utf8'), 'work.txt');
  assert.equal(readFileSync(join(b.repo, 'draft'), 'utf8'), 'uncommitted');
  assert.equal(git(b.repo, 'status', '--porcelain'), '?? draft');
  assert.equal(readFileSync(join(b.dir, 'artifacts/result'), 'utf8'), 'first station');
  assert.deepEqual(await b.start(), run);
  await b.guard.close();
  const restarted = station('b');
  await restarted.guard.recover();
  assert.deepEqual(restarted.guard.get(wi), run);
});

test('local gitlink refusals back off across run changes and cleanup restores normal retries', async t => {
  const { remote, station } = fixture(t);
  const a = station('a');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await a.start();
  const head = git(remote, 'rev-parse', 'main');
  const nested = join(a.dir, 'nested');
  git(a.dir, 'init', '-q', nested);
  commit(nested, 'inner');
  const update = () => a.guard.settings(wi, run => ({ settings: run.settings, result: undefined }));
  await update();
  const refused = 'push_poisoned_local';
  assert.equal(a.events.at(-1), refused);
  assert.match(a.log.at(-1)!, /push_poisoned_local: .*LOCAL_GITLINK_DETECTED.*nested/);

  async function advance(ms: number) {
    t.mock.timers.tick(ms);
    const { lane, settings } = a.guard.get(wi);
    await a.guard.open(wi, lane, settings); // Drain the ticket queue after the timer fires.
  }
  async function retry(ms: number, expected: string) {
    const before = a.events.length;
    await advance(ms - 1);
    assert.equal(a.events.length, before);
    await advance(1);
    assert.deepEqual(a.events.slice(before), [expected]);
  }
  await retry(10_000, refused);
  await update();
  assert.equal(a.events.at(-1), refused);
  for (const ms of [40_000, 80_000, 160_000, 300_000]) await retry(ms, refused);
  assert.equal(git(a.dir, 'rev-parse', 'HEAD'), head);
  assert.equal(git(remote, 'rev-parse', 'main'), head);
  rmSync(join(nested, '.git'), { recursive: true });
  await retry(300_000, 'published');
  assert.equal(git(remote, 'show', 'main:nested/inner'), 'inner');
  assert.equal(git(remote, 'show', 'main:run.json'), JSON.stringify(a.guard.get(wi)));
  renameSync(remote, remote + '.away');
  await retry(5000, 'push_failed');
  renameSync(remote + '.away', remote);
  await retry(5000, 'published');
});

test('a broken transport keeps one local run and catches up before terminal progress', async t => {
  const { remote, station } = fixture(t);
  const a = station('a');
  await a.start();
  renameSync(remote, remote + '.away');
  await a.guard.apply(wi, { kind: 'step.started', step: 'code', session: 'step-a' });
  assert.equal(a.guard.get(wi).session, 'step-a');
  await a.tools.ended('step-a');
  const failed = a.events.filter(kind => kind === 'push_failed');
  assert.equal(failed.length, 2);
  const local = git(a.dir, 'rev-parse', 'HEAD');
  await a.guard.apply(wi, { kind: 'decision', action: 'done', why: 'finished' }, a.guard.get(wi));
  assert.ok(!a.progress.includes('done'));
  await a.guard.close();
  renameSync(remote + '.away', remote);
  const next = station('a');
  await next.guard.recover();
  assert.equal(next.progress.at(-1), 'done');
  assert.equal(git(remote, 'rev-parse', 'main^'), local);
  assert.equal(JSON.parse(git(remote, 'show', 'main:run.json')).status, 'done');
});

test('a parked capsule is resumed by the next claim without rerunning the completed handoff', async t => {
  const { station } = fixture(t);
  const a = station('a');
  await a.start();
  await a.guard.apply(wi, { kind: 'step.started', step: 'code', session: 'step-a' });
  await a.guard.handoff(wi, 'step-a', async () => writeFileSync(join(a.dir, 'handoffs.jsonl'), '{"status":"done"}\n'));
  await a.tools.pause(wi);
  await a.guard.close();
  const b = station('b');
  const run = await b.start();
  assert.equal(run.status, 'active');
  assert.equal(run.awaiting, 'butler');
  assert.deepEqual(b.guard.ledger(wi).map(e => e.change.kind),
    ['run.opened', 'step.started', 'step.handed_off', 'decision', 'run.resumed']);
  assert.equal(readFileSync(join(b.dir, 'handoffs.jsonl'), 'utf8'), '{"status":"done"}\n');
});

test('a new holder of a replanned ticket uses the fresh claim, not the archived settings', async t => {
  const { station } = fixture(t);
  const a = station('a');
  const initial = await a.start();
  const firstHead = commit(a.repo, 'keep.txt');
  const parked = await a.tools.call({ kind: 'user' }, '/run/decide', {
    wi, action: 'park', why: 'replan: new goal', question: 'Replan?', expect: initial,
  });
  await a.guard.close();
  const b = station('b');
  const run = await b.start();
  assert.equal(run.status, 'active');
  assert.equal(run.step, 'code');
  assert.equal(run.seq, parked.ledgerSeq + 1);
  assert.deepEqual(run.settings.models, ['b']);
  assert.equal(readFileSync(join(b.dir, 'work-item.goal'), 'utf8'), 'goal b');
  assert.equal(readFileSync(join(b.dir, 'work-item.md'), 'utf8'), 'content b');
  assert.equal(git(b.repo, 'rev-parse', 'HEAD'), firstHead);
  assert.deepEqual(b.guard.ledger(wi).map(e => e.change.kind), ['run.opened', 'decision', 'run.resumed']);
});

test('claim retries a failed clone without opening a new ledger', async t => {
  const { remote, station } = fixture(t);
  const a = station('a');
  renameSync(remote, remote + '.away');
  await assert.rejects(a.start());
  assert.equal(existsSync(join(a.dir, 'ledger.jsonl')), false);
  renameSync(remote + '.away', remote);
  await a.start();
  assert.equal(a.guard.get(wi).seq, 1);
});

test('a start clears a half clone, but never the repositories of a run that was opened', async t => {
  const { station } = fixture(t);
  const a = station('a');
  const repos = dirname(a.repo);
  for (const half of [a.repo, join(repos, '.r-cut')]) mkdirSync(join(half, '.git'), { recursive: true });
  await a.start();
  assert.deepEqual(readdirSync(repos), [basename(a.repo)]);
  const work = join(a.repo, 'work');
  writeFileSync(work, 'unpublished');
  // Only the ledger says so: neither the frozen claim nor a recovered guard is there to stop this start.
  rmSync(join(a.dir, 'claim.json'));
  await station('a').start().catch(() => {});
  assert.equal(readFileSync(work, 'utf8'), 'unpublished');
});

test('a start finishes the removal a stop cut off', async t => {
  const { remote, station } = fixture(t);
  const a = station('a');
  await a.start();
  await a.guard.apply(wi, { kind: 'decision', action: 'done', why: 'finished' }, a.guard.get(wi));
  await a.guard.close();
  const repos = dirname(a.repo);
  renameSync(a.repo, join(repos, '.demo.removed'));
  mkdirSync(join(repos, '.other.removed/src'), { recursive: true });
  writeFileSync(join(repos, '.other.removed/src/file'), 'half deleted');
  writeFileSync(join(a.dir, 'artifacts/late'), 'x');
  const next = station('a');
  let dropped: Promise<void> | undefined;
  next.guard.onProgress(run => { if (run.status === 'done') dropped = dropRepos(a.dir, line => next.log.push(line)); });
  await next.guard.recover();
  assert.equal(git(remote, 'show', 'main:artifacts/late'), 'x', next.log.join('\n'));
  assert.doesNotMatch(git(remote, 'ls-tree', '-r', '--name-only', 'main'), /repos|removed/);
  await dropped;
  assert.equal(existsSync(repos), false);
  assert.deepEqual(next.log.filter(line => /repos/.test(line)), []);
});
