import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { parseHeader } from '@polyforge/workflow/host';
import { repoRoot } from '../helpers.ts';
import { pf, startBench } from './bench.ts';

test('show and validate read every factory header, text, and referenced brief', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const root = join(repoRoot, 'workflows');
  const names = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && !d.name.startsWith('_')).map(d => d.name).sort();
  assert.deepEqual(names, ['develop']);
  const dirs = names.map(n => join(root, n));
  for (const dir of dirs) {
    const r = await pf(b, ['--json', 'workflow', 'show', dir]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    const { header, files, pin } = JSON.parse(r.stdout);
    const md = readFileSync(join(dir, 'LANE.md'), 'utf8');
    assert.deepEqual(header, parseHeader(md));
    assert.equal(files['LANE.md'], md);
    assert.match(pin.hash, /^sha256:[0-9a-f]{64}$/);
    for (const { brief } of header.steps) if (brief) assert.equal(files[brief], readFileSync(join(brief.startsWith('_shared/') ? root : dir, brief), 'utf8'));
  }
  const result = await pf(b, ['--json', 'workflow', 'validate', ...dirs]);
  assert.deepEqual(result, { code: 0, stderr: '', stdout: JSON.stringify({ format: 1, lanes: names.map((name, i) => ({ name, dir: dirs[i], errors: [], ok: true })), ok: true }) + '\n' });
});

test('validate names a misspelled key and a done entry no step owes, for a directory and for a custom lane; show still reads it', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const dir = join(b.custom, 'typo');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), '---\nformat: 1\nlane: typo\nsummary: test\nmax_reworks: 1\ndone: [{evidence: green}]\nsteps: [{id: x, run: tool:sync, budgets: 1h, owes: ["file: a"]}]\n---\n');
  for (const args of [[dir], []]) {
    const r = await pf(b, ['--json', 'workflow', 'validate', ...args]);
    assert.equal(r.code, 1, r.stderr);
    const [lane] = JSON.parse(r.stdout).lanes;
    assert.deepEqual([lane.name, lane.ok, lane.errors.length], ['typo', false, 3]);
    for (const [i, want] of [/LANE\.md: .*max_reworks/, /LANE\.md: .*x 有不认识的键 budgets/, /LANE\.md: .*没有步骤会产出它：evidence:green/].entries()) assert.match(lane.errors[i], want);
  }
  const shown = await pf(b, ['workflow', 'show', dir]);
  assert.equal(shown.code, 0, shown.stderr);
});

test('validate inspects a pending-save draft without crashing on a missing formal directory', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const copyId = 'wf_0123456789abcdef';
  const draftDir = join(b.custom, '_drafts', copyId);
  mkdirSync(join(draftDir, 'scripts'), { recursive: true });
  mkdirSync(join(b.custom, '_versions'), { recursive: true });
  writeFileSync(join(draftDir, 'scripts', 'a.ts'), "export default () => ({ status: 'done', text: 'ok' });\n");
  writeFileSync(join(draftDir, 'LANE.md'), [
    '---',
    'format: 1',
    'lane: pending-one',
    'summary: pending draft',
    'steps:',
    '  - id: run',
    '    run: scripts/a.ts',
    '    budget: 1m',
    '    inputs: {x: "param:nope"}',
    '---',
    '正文',
  ].join('\n'));
  writeFileSync(join(b.custom, '_drafts', `${copyId}.json`), JSON.stringify({
    kind: 'new', baseHash: '', createdAt: new Date().toISOString(),
  }));
  writeFileSync(join(b.custom, '_versions', 'lanes.json'), JSON.stringify({
    format: 1,
    lanes: { 'pending-one': { id: copyId, source: { kind: 'workspace' }, versions: [] } },
  }));
  const goodDir = join(b.custom, 'good-one');
  mkdirSync(join(goodDir, 'scripts'), { recursive: true });
  writeFileSync(join(goodDir, 'scripts', 'ok.ts'), "export default () => ({ status: 'done', text: 'ok' });\n");
  writeFileSync(join(goodDir, 'LANE.md'), '---\nformat: 1\nlane: good-one\nsummary: ok\nsteps:\n  - {id: ok, run: scripts/ok.ts, budget: 1m}\n---\n正文\n');
  const r = await pf(b, ['--json', 'workflow', 'validate']);
  assert.equal(r.code, 1);
  const report = JSON.parse(r.stdout);
  const pending = report.lanes.find((l: { name: string }) => l.name === 'pending-one');
  assert.ok(pending);
  assert.equal(pending.ok, false);
  assert.match(pending.errors.join('\n'), /第 9 行.*nope/);
  assert.ok(report.lanes.some((l: { name: string; ok: boolean }) => l.name === 'good-one' && l.ok));
});

test('workflow list degrades one broken lane alongside valid lanes and reports daemon_reachable false when station is down', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const goodDir = join(b.root, 'good');
  const brokenDir = join(b.root, 'broken');
  mkdirSync(join(goodDir, 'steps'), { recursive: true });
  mkdirSync(brokenDir, { recursive: true });
  writeFileSync(join(goodDir, 'steps', 'work.md'), 'work\n');
  writeFileSync(join(goodDir, 'LANE.md'), '---\nformat: 1\nlane: good\nsummary: ok\nsteps:\n  - {id: work, run: session, brief: steps/work.md}\n---\n');
  writeFileSync(join(brokenDir, 'LANE.md'), '---\nformat: 1\nlane: broken\nsteps: [\n---\n');

  const listed = await pf(b, ['workflows']);
  assert.equal(listed.code, 0, listed.stderr);
  assert.equal(listed.stderr, '');
  const doc = JSON.parse(listed.stdout);
  assert.equal(doc.format, 1);
  assert.equal(doc.custom_dir, b.custom);
  const good = doc.lanes.find((l: { name: string }) => l.name === 'good');
  const broken = doc.lanes.find((l: { name: string }) => l.name === 'broken');
  assert.deepEqual(good.errors, []);
  assert.equal(good.header.lane, 'good');
  assert.equal(broken.header, null);
  assert.equal(broken.errors.length, 1);
  assert.match(broken.errors[0], /broken\/LANE\.md:/);

  const down = await pf(b, ['workflows'], { env: { PF_DAEMON_SOCKET: join(b.dir, 'none.sock') } });
  assert.equal(down.code, 0, down.stderr);
  const downDoc = JSON.parse(down.stdout);
  assert.deepEqual([downDoc.format, downDoc.lanes, downDoc.daemon_reachable], [1, [], false]);
  assert.match(downDoc.reason, /daemon is not reachable/);
});

test('workflow validate refuses missing lanes, _shared, _drafts, and invalid header contracts', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const notes = join(b.custom, 'notes');
  mkdirSync(join(notes, 'steps'), { recursive: true });
  writeFileSync(join(notes, 'steps', 'work.md'), 'ok\n');
  writeFileSync(join(notes, 'LANE.md'), '---\nformat: 1\nlane: notes\nsummary: ok\nsteps:\n  - {id: work, run: session, brief: steps/work.md}\n---\n');
  for (const reserved of ['_shared', '_drafts']) mkdirSync(join(b.custom, reserved), { recursive: true });

  const missingPath = join(b.custom, 'noets');
  const missing = await pf(b, ['--json', 'workflows', 'validate', missingPath]);
  assert.equal(missing.code, 1);
  assert.equal(missing.stderr, 'pf: workflow validate: lanes with contract errors — see the report above\n');
  assert.match(JSON.parse(missing.stdout).lanes[0].errors[0], /noets\/LANE\.md: ENOENT/);

  for (const reserved of ['_shared', '_drafts']) {
    const r = await pf(b, ['--json', 'workflows', 'validate', join(b.custom, reserved)]);
    assert.equal(r.code, 1, reserved);
    assert.match(JSON.parse(r.stdout).lanes[0].errors[0], /LANE\.md 格式错误：lane/, reserved);
  }

  const mixed = await pf(b, ['workflows', 'validate', notes, missingPath]);
  assert.equal(mixed.code, 1);
  assert.equal(mixed.stderr, 'pf: workflow validate: lanes with contract errors — see the report above\n');
  assert.match(mixed.stdout, new RegExp(`^ok    notes  ${notes.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\nfail  noets  `));

  const badHeaders: readonly [string, string, RegExp][] = [
    ['duplicate', '---\nformat: 1\nlane: duplicate\nsummary: x\nsteps:\n  - {id: build, run: tool:sync}\n  - {id: build, run: tool:sync}\n---\n', /steps\.id build/],
    ['reserved', '---\nformat: 1\nlane: reserved\nsummary: x\nsteps:\n  - {id: session, run: tool:sync}\n---\n', /steps\.id session is reserved/],
    ['bad-back', '---\nformat: 1\nlane: bad-back\nsummary: x\nsteps:\n  - {id: review, run: tool:sync, back: [nope]}\n---\n', /review\.back/],
    ['parent-path', '---\nformat: 1\nlane: parent-path\nsummary: x\nsteps:\n  - {id: build, run: session, brief: ../outside.md}\n---\n', /文件路径 \.\.\/outside\.md/],
    ['zero-budget', '---\nformat: 1\nlane: zero-budget\nsummary: x\nsteps:\n  - {id: build, run: tool:sync, budget: 0s}\n---\n', /build\.budget/],
  ];
  for (const [name, md, want] of badHeaders) {
    const dir = join(b.dir, name);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'LANE.md'), md);
    const r = await pf(b, ['--json', 'workflows', 'validate', `./${name}`], { cwd: b.dir });
    assert.equal(r.code, 1, name);
    assert.match(JSON.parse(r.stdout).lanes[0].errors[0], want, name);
  }
});

test('workflow show reports unreadable, missing-frontmatter, bad-YAML, and non-directory paths, and unknown subcommands list all eight', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const missing = join(b.custom, 'missing');
  const empty = join(b.custom, 'empty');
  const noyaml = join(b.custom, 'noyaml');
  for (const dir of [missing, empty, noyaml]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(empty, 'LANE.md'), '');
  writeFileSync(join(noyaml, 'LANE.md'), '---\nformat: 1\nlane: noyaml\nsteps: [\n---\n');

  const rMissing = await pf(b, ['--json', 'workflows', 'show', missing]);
  assert.equal(rMissing.code, 1);
  assert.match(rMissing.stderr, /ENOENT.*missing\/LANE\.md/);

  const rEmpty = await pf(b, ['--json', 'workflows', 'show', empty]);
  assert.deepEqual([rEmpty.code, rEmpty.stdout, rEmpty.stderr], [1, '', 'pf: LANE.md 需要 --- 包围的 YAML 头\n']);

  const rBadYaml = await pf(b, ['--json', 'workflows', 'show', noyaml]);
  assert.equal(rBadYaml.code, 1);
  assert.match(rBadYaml.stderr, /steps: \[/);

  const nowhere = join(b.dir, 'nowhere');
  assert.deepEqual(await pf(b, ['workflows', 'show', nowhere]), {
    code: 1, stdout: '', stderr: `pf: workflow show: ${nowhere} is not a lane directory\n`,
  });

  assert.deepEqual(await pf(b, ['workflows', 'bogus']), {
    code: 1,
    stdout: '',
    stderr: 'pf: workflow: unexpected arguments bogus; the subcommands are `start`, `status`, `stop`, `continue`, `list`, `validate`, `trial` or `show`\n',
  });
});
