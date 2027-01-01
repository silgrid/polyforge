import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { TICKET_LANE_FIELDS, type LaneFields } from '@polyforge/contract';
import { authoringErrors, parseHeader, validateHeader, workflow } from '../index.ts';

const text = `---
format: 1
lane: sample
summary: 示例
steps:
  - id: prepare
    run: session
    brief: steps/a.md
    budget: 1h5m
    owes: [{file: notes.md}, evidence:green, {handoff: verdict}]
  - id: align
    run: tool:sync
    brief: steps/a.md
    back: [prepare]
---
正文不做判定。
`;

test('header checks format and references, not the path chosen by the author', () => {
  const validate = (md: string) => validateHeader(md, ['steps/a.md'], 'sample');
  assert.equal(validate(text).steps[1].brief, 'steps/a.md');
  assert.throws(() => validate(text.replace('align', 'session')), /reserved/);
  assert.throws(() => validate(text.replace('align', 'butler')), /reserved/);
  assert.doesNotThrow(() => validate(text.replace('align', 'sessions')));
  assert.doesNotThrow(() => validate(text.replace('[prepare]', '[align]')));
  assert.doesNotThrow(() => validate(text.replace('sync\n    brief: steps/a.md', 'sync')));
  for (const good of [
    '{ok: {in: [yes, no], pass: [yes]}}',
    '{ok: {in: [yes, no]}}',
    '{ok: {pass: [yes]}}',
  ]) assert.ok(validate(text.replace('owes:', `fields: ${good}\n    owes:`)).steps[0].fields?.ok, good);
  for (const bad of [
    '[]',
    '{ok: {}}',
    '{ok: {in: []}}',
    '{ok: {in: [yes], pass: [no]}}',
    '{ok: {other: [yes]}}',
    '{"bad key": {in: [yes]}}',
  ]) assert.throws(() => validate(text.replace('owes:', `fields: ${bad}\n    owes:`)), Error, bad);
  for (const [key, bad] of [
    ['---', ''], ['format: 1', 'format: 2'], ['sample', 'other'], ['summary: 示例', ''],
    ['steps:', 'steps: ['], ['align', 'prepare'], ['align', 'A'], ['tool:sync', 'tool:unknown'],
    ['[prepare]', '[missing]'], ['brief: steps/a.md', ''], ['steps/a.md', 'steps/z.md'],
    ['1h5m', '0s'], ['1h5m', '1day'], ['evidence:green', 'note:abc'], ['file: notes.md', 'file: x, evidence: y'],
    ['steps:', 'exclusive: 1\nsteps:'],
    ['steps:', 'done: {file: notes.md}\nsteps:'], ['steps:', 'done: [note:abc]\nsteps:'],
  ] as const) assert.throws(() => validate(text.replace(key, bad)), Error, bad);
});

test('business header and step fields are rejected unless registered via fields', () => {
  const ticketMd = text
    .replace('steps:', 'acceptance: required\nbranch: work/{seq}\nfits: {conf_paths: docs}\nsteps:')
    .replace('budget: 1h5m', 'budget: 1h5m\n    metric: review\n    hub: {verbs: [file]}');
  const bare = parseHeader(ticketMd, 'sample');
  const bareErrors = authoringErrors(bare).join('\n');
  for (const key of ['acceptance', 'branch', 'fits', 'metric', 'hub']) {
    assert.match(bareErrors, new RegExp(key), `unregistered ${key} should be rejected`);
  }
  const ticket = validateHeader(ticketMd, ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS);
  assert.deepEqual(authoringErrors(ticket, TICKET_LANE_FIELDS), []);
  for (const metric of ['review', 'fixup', 'verification']) {
    assert.equal(validateHeader(text.replace('run: session', `run: session\n    metric: ${metric}`), ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS).steps[0].metric, metric);
  }
  for (const bad of ['verify', 'schema', '']) {
    assert.throws(() => validateHeader(text.replace('run: session', `run: session\n    metric: ${bad}`), ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS), Error, bad);
  }
  const reviewWithSubset = text.replace('owes:', 'metric: review\n    fields: {verdict: {in: [merge, redo], pass: [merge]}}\n    owes:');
  assert.ok(validateHeader(reviewWithSubset, ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS).steps[0].fields?.verdict);
  for (const bad of ['{verdict: {in: [ship, hold], pass: [ship]}}', '{verdict: {pass: [ship]}}']) {
    assert.throws(
      () => validateHeader(text.replace('owes:', `metric: review\n    fields: ${bad}\n    owes:`), ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS),
      Error,
      bad,
    );
  }
  for (const [key, bad] of [['steps:', 'branch: 0\nsteps:'], ['steps:', 'fits: {}\nsteps:'], ['steps:', 'acceptance: maybe\nsteps:']] as const) {
    assert.throws(() => validateHeader(text.replace(key, bad), ['steps/a.md'], 'sample', parseHeader, TICKET_LANE_FIELDS), Error, bad);
  }
  const customFields: LaneFields = {
    header: { schedule: value => typeof value === 'string' && value.length > 0 ? undefined : 'schedule' },
    step: { notify: { check: value => typeof value === 'boolean', forbidOnScript: true } },
  };
  const customMd = text.replace('steps:', 'schedule: weekly\nsteps:').replace('budget: 1h5m', 'budget: 1h5m\n    notify: true');
  const custom = validateHeader(customMd, ['steps/a.md'], 'sample', parseHeader, customFields);
  assert.deepEqual(authoringErrors(custom, customFields), []);
  assert.throws(() => parseHeader(text.replace('steps:', 'schedule: 1\nsteps:'), 'sample', customFields), /schedule/);
  assert.throws(() => parseHeader(text.replace('budget: 1h5m', 'budget: 1h5m\n    notify: yes'), 'sample', customFields), /prepare\.notify/);
});

test('claim freezes the exact lane and optional conflict brief; pinned reclaims ignore newer overrides', async t => {
  const root = await mkdtemp(join(tmpdir(), 'lane-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const factory = join(root, 'factory');
  const dir = join(factory, 'sample');
  await mkdir(join(dir, 'steps'), { recursive: true });
  await writeFile(join(dir, 'LANE.md'), text);
  await writeFile(join(dir, 'steps/a.md'), 'run');
  const { lanes } = workflow({ factory, custom: join(root, 'custom') });
  const dest = join(root, 'snapshot');
  const { header, pin } = await lanes.snapshot('sample', dest);
  assert.deepEqual(header.steps[0].owes, [{file: 'notes.md'}, 'evidence:green', {handoff: 'verdict'}]);
  assert.equal(header.steps[1].brief, 'steps/a.md');
  assert.deepEqual(pin, { source: 'factory', name: 'sample', version: 1, hash: pin.hash });
  assert.match(pin.hash, /^sha256:[0-9a-f]{64}$/);
  const local = join(root, 'custom/sample');
  await mkdir(join(local, 'steps'), { recursive: true });
  await writeFile(join(local, 'LANE.md'), text);
  await writeFile(join(local, 'steps/a.md'), 'edit');
  assert.deepEqual((await lanes.snapshot('sample', join(root, 'resume'), pin)).pin, pin);
  const own = await lanes.snapshot('sample', join(root, 'own'));
  assert.equal(own.pin.source, 'workspace');
  await assert.rejects(lanes.read('sample', { ...pin, version: 0 }), /version/);
  await assert.rejects(lanes.read('sample', { ...own.pin, version: 1 }), /version/);
  await assert.rejects(lanes.read('sample', { ...pin, source: 'installed' as 'factory' }), /source/);
  await writeFile(join(local, 'steps/a.md'), 'later');
  assert.equal((await lanes.read('sample', own.pin)).files['steps/a.md'], 'edit');
  await assert.rejects(lanes.read('sample', { ...own.pin, hash: 'sha256:' + '1'.repeat(64) }), /hash/);
  assert.deepEqual((await lanes.frozen(join(root, 'own'), own.pin)).pin, own.pin);
  await writeFile(join(root, 'own/steps/a.md'), 'broken');
  await assert.rejects(lanes.frozen(join(root, 'own'), own.pin), /hash/);
  assert.equal(await readFile(join(dest, 'LANE.md'), 'utf8'), text);
  assert.equal(await readFile(join(dest, header.steps[1].brief!), 'utf8'), 'run');
});

test('shipped lanes declare the summary metric on their review and verification steps', async () => {
  const root = new URL('../../../workflows/', import.meta.url);
  const expected = {
    develop: { review: 'review', verify: 'verification' },
    epic: { review: 'review', verify: 'verification' },
    integrate: { review: 'review' },
    release: { verify: 'verification' },
  } as const;
  for (const [lane, metrics] of Object.entries(expected)) {
    const header = parseHeader(await readFile(new URL(`${lane}/LANE.md`, root), 'utf8'), lane);
    const declared = Object.fromEntries(header.steps.flatMap(step => step.metric ? [[step.id, step.metric]] : []));
    assert.deepEqual(declared, metrics, lane);
  }
  const developText = await readFile(new URL('develop/LANE.md', root), 'utf8');
  assert.deepEqual(parseHeader(developText, 'develop').steps.map(s => s.id), ['build', 'review', 'sync', 'verify', 'publish', 'merge']);
  assert.ok(developText.includes('review --resume'));
});

test('shipped lanes name what a finished run must have, and a step owes each of them', async () => {
  const root = new URL('../../../workflows/', import.meta.url);
  const expected = {
    develop: [{ handoff: 'verdict' }, { file: 'artifacts/verify/report.md' }, { evidence: 'plan-light' }],
    epic: [{ evidence: 'plan-full' }],
    integrate: [{ file: 'artifacts/integrate/gate-decision.json' }],
    release: [{ evidence: 'release' }, { evidence: 'release-verify' }],
  };
  for (const [lane, done] of Object.entries(expected)) {
    const header = parseHeader(await readFile(new URL(`${lane}/LANE.md`, root), 'utf8'), lane, TICKET_LANE_FIELDS);
    assert.deepEqual(header.done, done, lane);
    assert.deepEqual(authoringErrors(header, TICKET_LANE_FIELDS), [], lane);
  }
});

test("the checklist's long command outlives the call that starts it", async t => {
  const header = await readFile(new URL('../../../workflows/_shared/step-header.md', import.meta.url), 'utf8');
  const lines = header.split('\n').map(line => line.trim());
  const start = lines.find(line => line.startsWith('bash -mc '));
  const wait = lines.find(line => line.startsWith('for i in $(seq 180);'));
  assert.ok(start, 'the checklist has a start command');
  assert.ok(wait, 'the checklist has a wait command');
  const marker = 'long-check-finished';
  const dirs: string[] = [];
  t.after(async () => {
    for (const dir of dirs) {
      const pid = Number((await readFile(join(dir, 'long.pid'), 'utf8').catch(() => '')).trim());
      if (pid) {
        try { process.kill(-pid, 'SIGKILL'); } catch {}
        try { process.kill(pid, 'SIGKILL'); } catch {}
      }
      await rm(dir, { recursive: true, force: true });
    }
  });
  for (const shell of ['bash', 'sh']) {
    const tmp = await mkdtemp(join(tmpdir(), `step-header-${shell}-`));
    dirs.push(tmp);
    await writeFile(join(tmp, 'long.sh'), `echo $$ > "$TMPDIR/long.pid"
    i=0
    while [ ! -f "$TMPDIR/go" ] && [ "$i" -lt 600 ]; do i=$((i + 1)); sleep 0.1; done
    [ -f "$TMPDIR/go" ] || exit 4
    echo '${marker}'
    exit 3
    `.replace(/^    /gm, ''));
    const env = { ...process.env, TMPDIR: tmp };
    const before = Date.now();
    const started: SpawnSyncReturns<string> = spawnSync(shell, ['-c', start!], { env, encoding: 'utf8', timeout: 5_000 });
    const elapsed = Date.now() - before;
    assert.equal(started.error, undefined, `${shell}: the start call returned: ${started.error?.message ?? ''}`);
    assert.equal(started.status, 0, `${shell}: the start call succeeded\n${started.stderr}`);
    assert.ok(elapsed < 5_000, `${shell}: the start call returned promptly (${elapsed} ms)`);
    const early = await readFile(join(tmp, 'long.out'), 'utf8').catch(() => '');
    assert.ok(!early.includes('退出码'), `${shell}: the job is still waiting when the start call returns:\n${early}`);
    await writeFile(join(tmp, 'go'), 'go\n');
    const waited: SpawnSyncReturns<string> = spawnSync(shell, ['-c', wait!], { env, encoding: 'utf8', timeout: 30_000 });
    assert.equal(waited.error, undefined, `${shell}: the wait call returned: ${waited.error?.message ?? ''}`);
    assert.equal(waited.status, 0, `${shell}: the wait call succeeded\n${waited.stderr}`);
    assert.ok(waited.stdout.includes(marker), `${shell}: the wait call reads what the job printed:\n${waited.stdout}`);
    assert.ok(waited.stdout.includes('退出码 3'), `${shell}: the wait call reads the exit code:\n${waited.stdout}`);
  }
});
