import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fakeStation, takeRequests } from '../helpers.ts';
import { pf, startBench } from './bench.ts';

const lane = (dir: string, name: string, summary: string, steps: unknown[]) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'LANE.md'), `---\nformat: 1\nlane: ${name}\nsummary: ${summary}\nsteps: ${JSON.stringify(steps)}\n---\n`);
  writeFileSync(join(dir, 'brief.md'), 'ok');
};

test('list, show and validate answer the host\'s one lane set in every directory; a workspace\'s old lane directory is not read', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const [ws, plain] = [join(b.dir, 'project'), join(b.dir, 'plain')];
  mkdirSync(plain);
  lane(join(b.root, 'shipped'), 'shipped', 'built-in', [{ id: 'other', run: 'tool:sync' }]);
  lane(join(b.custom, 'demo'), 'demo', 'custom', [{ id: 'a', run: 'session', brief: 'brief.md', access: { network: 'open' } }, { id: 'b', run: 'tool:sync' }]);
  lane(join(ws, '.polyforge', 'workflows', 'old'), 'old', 'left behind', [{ id: 'x', run: 'tool:sync' }]);
  const cfg = join(b.dir, 'host.toml');
  writeFileSync(cfg, `[hub.default]\nserver = "http://hub.invalid:1"\n[workspace."${ws}"]\nname = "Demo"\n[workspace."${ws}".project.demo]\nhub = "default"\n`, { mode: 0o600 });
  const everywhere = async (...args: string[]) => {
    const [mapped, unmapped] = [await pf(b, ['--config', cfg, ...args], { cwd: ws }), await pf(b, ['--config', cfg, ...args], { cwd: plain })];
    assert.deepEqual(mapped, unmapped);
    return mapped;
  };
  const show = await everywhere('workflow', 'show', 'demo');
  assert.equal(show.code, 0, show.stderr);
  const { header, pin } = JSON.parse(show.stdout);
  assert.equal(pin.source, 'workspace');
  assert.deepEqual(header.steps[0].access, { network: 'open' });
  assert.ok(!('access' in header.steps[1]));
  const listed = JSON.parse((await everywhere('workflow', 'list')).stdout);
  assert.deepEqual(Object.keys(listed), ['format', 'custom_dir', 'lanes']);
  assert.equal(listed.custom_dir, b.custom);
  assert.deepEqual(listed.lanes.map((l: { name: string; source: string; dir: string }) => [l.name, l.source, l.dir]),
    [['demo', 'workspace', join(b.custom, 'demo')], ['shipped', 'factory', join(b.root, 'shipped')]]);
  assert.deepEqual(listed.lanes[0].header, header);
  const checked = await everywhere('--json', 'workflow', 'validate');
  assert.equal(checked.code, 0, checked.stderr);
  assert.deepEqual(JSON.parse(checked.stdout).lanes.map((l: { name: string }) => l.name), ['demo', 'shipped']);
  const missing = await everywhere('workflow', 'show', 'old');
  assert.deepEqual([missing.code, missing.stderr], [1, 'pf: lane old is not on this host\n']);
  for (const args of [['validate', '--workspace', ws], ['list', '--cwd', ws], ['show', 'demo', '--cwd', ws]]) {
    const refused = await pf(b, ['workflow', ...args]);
    assert.deepEqual([refused.code, refused.stdout, refused.stderr], [1, '', `pf: workflow: ${args.at(-2)}: pf workflow ${args[0]} takes no flags (see \`pf help workflow\`)\n`]);
  }
});

test('a custom lane with the name of a built-in one is the one shown, and validate emits no same-name note', async t => {
  const b = await startBench();
  t.after(() => b.close());
  lane(join(b.root, 'demo'), 'demo', 'built-in', [{ id: 'x', run: 'tool:sync' }]);
  lane(join(b.custom, 'demo'), 'demo', 'custom', [{ id: 'x', run: 'tool:sync' }]);
  assert.equal(JSON.parse((await pf(b, ['workflow', 'show', 'demo'])).stdout).header.summary, 'custom');
  const json = await pf(b, ['--json', 'workflow', 'validate']);
  assert.equal(json.code, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).lanes, [{ name: 'demo', dir: join(b.custom, 'demo'), errors: [], ok: true }]);
  assert.equal((await pf(b, ['workflow', 'validate'])).stdout, `ok    demo  ${join(b.custom, 'demo')}\n`);
});

test('validate reads an edit copy by its LANE.md header name and resolves _shared from the custom lanes directory', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const draft = join(b.custom, '_drafts', 'wf_0123456789abcdef');
  mkdirSync(join(draft, 'steps'), { recursive: true }); mkdirSync(join(b.custom, '_shared', 'steps'), { recursive: true });
  writeFileSync(join(b.custom, '_shared', 'steps', 'sync.md'), 'shared brief');
  writeFileSync(join(draft, 'steps', 'work.md'), 'draft brief');
  writeFileSync(join(draft, 'LANE.md'), '---\nformat: 1\nlane: draft-lane\nsummary: draft\nsteps:\n  - {id: work, run: session, brief: steps/work.md}\n  - {id: sync, run: tool:sync, brief: _shared/steps/sync.md}\n---\ndraft body\n');
  const checked = await pf(b, ['--json', 'workflow', 'validate', draft]);
  const report = JSON.parse(checked.stdout);
  assert.deepEqual([checked.code, report.ok, report.lanes[0].name, report.lanes[0].errors], [0, true, 'draft-lane', []]);
  writeFileSync(join(draft, 'LANE.md'), '---\nformat: 1\nlane: draft-lane\nsummary: broken\nsteps: []\n---\n');
  const broken = await pf(b, ['--json', 'workflow', 'validate', draft]);
  assert.deepEqual([broken.code, JSON.parse(broken.stdout).lanes[0].ok], [1, false]);
});

test('broken custom lane shadows built-in lane without falling back until the custom directory is removed', async t => {
  const b = await startBench();
  t.after(() => b.close());
  lane(join(b.root, 'good'), 'good', 'built-in good', [{ id: 'x', run: 'tool:sync' }]);
  lane(join(b.custom, 'notes'), 'notes', 'custom notes', [{ id: 'x', run: 'tool:sync' }]);
  const brokenGood = join(b.custom, 'good');
  mkdirSync(brokenGood, { recursive: true });
  writeFileSync(join(brokenGood, 'LANE.md'), '---\nformat: 1\nlane: wrong-name\nsummary: broken shadow\nsteps:\n  - {id: x, run: tool:sync}\n---\n');

  const shadowed = await pf(b, ['workflows', 'validate']);
  assert.deepEqual(shadowed, {
    code: 1,
    stdout: `fail  good  ${brokenGood} (1 contract error(s))\n      ${join(brokenGood, 'LANE.md')}: LANE.md 格式错误：lane 应为 good\nok    notes  ${join(b.custom, 'notes')}\n`,
    stderr: 'pf: workflow validate: lanes with contract errors — see the report above\n',
  });

  rmSync(brokenGood, { recursive: true, force: true });
  const recovered = await pf(b, ['workflows', 'validate']);
  assert.deepEqual(recovered, {
    code: 0,
    stdout: `ok    good  ${join(b.root, 'good')}\nok    notes  ${join(b.custom, 'notes')}\n`,
    stderr: '',
  });
});

test('validate enforces directory name matching LANE.md lane on non-draft directories and reports missing sibling _shared brief with zero daemon calls', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const counter = await fakeStation(() => ({ status: 500, body: '{}' }));
  t.after(() => counter.close());
  const zeroEnv = { PF_DAEMON_SOCKET: counter.socket };

  const mismatched = join(b.custom, 'feature-full');
  mkdirSync(join(mismatched, 'steps'), { recursive: true });
  writeFileSync(join(mismatched, 'steps', 'draft.md'), 'draft\n');
  writeFileSync(join(mismatched, 'LANE.md'), '---\nformat: 1\nlane: notes\nsummary: mismatch\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md}\n---\n');

  const rMismatch = await pf(b, ['--json', 'workflows', 'validate', mismatched], { env: zeroEnv });
  assert.equal(rMismatch.code, 1);
  assert.equal(rMismatch.stderr, 'pf: workflow validate: lanes with contract errors — see the report above\n');
  const mDoc = JSON.parse(rMismatch.stdout);
  assert.equal(mDoc.ok, false);
  assert.deepEqual(mDoc.lanes[0].name, 'feature-full');
  assert.equal(mDoc.lanes[0].errors[0], `${join(mismatched, 'LANE.md')}: LANE.md 格式错误：lane 应为 feature-full`);

  const isolated = join(b.dir, 'isolated', 'notes');
  mkdirSync(isolated, { recursive: true });
  writeFileSync(join(isolated, 'LANE.md'), '---\nformat: 1\nlane: notes\nsummary: shared ref\nsteps:\n  - {id: draft, run: session, brief: _shared/principles.md}\n---\n');

  const rMissingShared = await pf(b, ['workflows', 'validate', isolated], { env: zeroEnv });
  assert.equal(rMissingShared.code, 1);
  assert.equal(rMissingShared.stderr, 'pf: workflow validate: lanes with contract errors — see the report above\n');
  assert.equal(
    rMissingShared.stdout,
    `fail  notes  ${isolated} (1 contract error(s))\n      ${join(isolated, 'LANE.md')}: ENOENT: no such file or directory, open '${join(b.dir, 'isolated', '_shared', 'principles.md')}'\n`,
  );

  mkdirSync(join(b.dir, 'isolated', '_shared'), { recursive: true });
  writeFileSync(join(b.dir, 'isolated', '_shared', 'principles.md'), 'shared\n');
  const rOk = await pf(b, ['--json', 'workflows', 'validate', isolated], { env: zeroEnv });
  assert.deepEqual(rOk, {
    code: 0,
    stdout: JSON.stringify({ format: 1, lanes: [{ name: 'notes', dir: isolated, errors: [], ok: true }], ok: true }) + '\n',
    stderr: '',
  });
  assert.deepEqual(takeRequests(counter), []);
});

test('workflow show verifies independent files, header, and hash across built-in, user, explicit, and relative paths with zero daemon calls on path reads', async t => {
  const b = await startBench();
  t.after(() => b.close());
  const counter = await fakeStation(() => ({ status: 500, body: '{}' }));
  t.after(() => counter.close());
  const zeroEnv = { PF_DAEMON_SOCKET: counter.socket };

  lane(join(b.root, 'feature-full'), 'feature-full', 'built-in full', [{ id: 'grill', run: 'session', brief: 'brief.md' }]);
  const builtinShow = await pf(b, ['--json', 'workflows', 'show', 'feature-full']);
  assert.equal(builtinShow.code, 0, builtinShow.stderr);
  assert.deepEqual(JSON.parse(builtinShow.stdout), {
    files: {
      'LANE.md': '---\nformat: 1\nlane: feature-full\nsummary: built-in full\nsteps: [{"id":"grill","run":"session","brief":"brief.md"}]\n---\n',
      'brief.md': 'ok',
    },
    header: {
      format: 1, lane: 'feature-full', summary: 'built-in full',
      steps: [{ id: 'grill', run: 'session', brief: 'brief.md' }],
    },
    pin: {
      name: 'feature-full', source: 'factory', version: 1,
      hash: 'sha256:2bde5409502b9db8fc0559a17ac078074bc1c8d28b7cf4d3f1ed9dc1da2a59f3',
    },
  });

  const notesMd = '---\nformat: 1\nlane: notes\nsummary: Draft note\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md, budget: 20m}\n---\n# notes\n';
  const draftMd = 'Run draft.\n';
  const expectedFiles = { 'LANE.md': notesMd, 'steps/draft.md': draftMd };
  const expectedHeader = {
    format: 1, lane: 'notes', summary: 'Draft note',
    steps: [{ id: 'draft', run: 'session', brief: 'steps/draft.md', budget: '20m' }],
  };
  const expectedHash = 'sha256:753554ac19ed5bda91154f5bfc484e521a96fbd62e918ab79c7d24acf8f568c5';

  const notesDir = join(b.custom, 'notes');
  for (const d of [
    join(notesDir, 'steps', 'deep'),
    join(notesDir, 'scripts', 'lib'),
    join(notesDir, 'skills', 'a'),
    join(notesDir, 'tests', 'a'),
    join(notesDir, 'fragments', 'a'),
  ]) mkdirSync(d, { recursive: true });
  writeFileSync(join(notesDir, 'LANE.md'), notesMd);
  writeFileSync(join(notesDir, 'steps', 'draft.md'), draftMd);
  writeFileSync(join(notesDir, 'README.md'), 'ignored readme\n');
  writeFileSync(join(notesDir, 'scripts', 'lint.py'), 'print("ignored")\n');
  writeFileSync(join(notesDir, 'scripts', 'lib', 'helper.py'), 'print("deep")\n');
  writeFileSync(join(notesDir, 'skills', 'lint.md'), 'ignored skill\n');
  writeFileSync(join(notesDir, 'skills', 'a', 'skill.md'), 'deep skill\n');
  writeFileSync(join(notesDir, 'tests', 'green.yaml'), 'ignored test\n');
  writeFileSync(join(notesDir, 'tests', 'a', 'case.yaml'), 'deep test\n');
  writeFileSync(join(notesDir, 'fragments', 'a', 'part.md'), 'deep fragment\n');
  writeFileSync(join(notesDir, 'steps', 'deep', 'extra.md'), 'ignored deep\n');

  const expectedUser = {
    files: expectedFiles,
    header: expectedHeader,
    pin: { name: 'notes', source: 'workspace', version: 0, hash: expectedHash },
  };
  const userJson = await pf(b, ['--json', 'workflows', 'show', 'notes']);
  const userPlain = await pf(b, ['workflows', 'show', 'notes']);
  assert.equal(userJson.code, 0, userJson.stderr);
  assert.deepEqual(userPlain, userJson);
  assert.deepEqual(JSON.parse(userJson.stdout), expectedUser);

  const expectedDir = {
    files: expectedFiles,
    header: expectedHeader,
    pin: { name: 'notes', source: 'factory', version: 1, hash: expectedHash },
  };
  const sibling = join(b.custom, 'other');
  mkdirSync(sibling, { recursive: true });
  const absShow = await pf(b, ['--json', 'workflows', 'show', notesDir], { env: zeroEnv });
  const relShow = await pf(b, ['workflows', 'show', '../notes'], { env: zeroEnv, cwd: sibling });
  assert.equal(absShow.code, 0, absShow.stderr);
  assert.deepEqual(relShow, absShow);
  assert.deepEqual(JSON.parse(absShow.stdout), expectedDir);

  const brokenDir = join(b.custom, 'broken');
  mkdirSync(join(brokenDir, 'steps'), { recursive: true });
  writeFileSync(join(brokenDir, 'steps', 'draft.md'), 'Run draft.\n');
  writeFileSync(join(brokenDir, 'LANE.md'), '---\nformat: 1\nlane: broken\nsummary: bad budget\nsteps:\n  - {id: draft, run: session, brief: steps/draft.md, budget: invalid}\n---\n');
  assert.deepEqual(await pf(b, ['--json', 'workflows', 'show', brokenDir], { env: zeroEnv }), {
    code: 1, stdout: '', stderr: 'pf: LANE.md 格式错误：draft.budget\n',
  });

  assert.deepEqual(await pf(b, ['workflows', 'show'], { env: zeroEnv }), {
    code: 1, stdout: '', stderr: 'pf: workflow show: name one lane (a lane name or a lane directory), got 0 argument(s)\n',
  });
  assert.deepEqual(await pf(b, ['workflows', 'show', 'notes', 'feature-full'], { env: zeroEnv }), {
    code: 1, stdout: '', stderr: 'pf: workflow show: name one lane (a lane name or a lane directory), got 2 argument(s)\n',
  });
  assert.deepEqual(await pf(b, ['workflows', 'show', 'feature-full', '--workspace', b.dir], { env: zeroEnv }), {
    code: 1, stdout: '', stderr: 'pf: workflow: --workspace: pf workflow show takes no flags (see `pf help workflow`)\n',
  });
  assert.deepEqual(takeRequests(counter), []);
});
